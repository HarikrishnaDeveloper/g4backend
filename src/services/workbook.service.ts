import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import type { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";
import {
  LETTERS,
  type PaperQuestionInput,
  paperQuestionSchema,
  type PracticeInput,
  practiceSchema,
} from "./question-schema.js";

// Reads the question-bank workbook, and any file with the same columns.

type Row = { line: number; cells: Record<string, string | null> };
export type Tables = { practice?: Row[]; papers?: Row[] };

export const FACT_CHECK_DEFAULT = "To verify against textbook";
export const USAGE_DEFAULT = "Yes, after teacher approval";

function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  // Excel turns a typed date into a date value; the app shows "12.07.2025".
  if (value instanceof Date) {
    const [year, month, day] = value.toISOString().slice(0, 10).split("-");
    return `${day}.${month}.${year}`;
  }
  if (typeof value === "object") {
    if ("richText" in value) {
      return (value as { richText: { text: string }[] }).richText.map((t) => t.text).join("").trim() || null;
    }
    if ("result" in value) return cellText(value.result);
    if ("text" in value) return cellText(value.text);
    return null;
  }
  return String(value).trim() || null;
}

/** ExcelJS needs these before any sheet: it fails without the first, and misreads text and dates without the rest. */
const PARTS_FIRST = ["xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml", "xl/styles.xml"];

/**
 * Rewrites a workbook so ExcelJS's streaming reader gets it right: parts in the
 * order above, and letters outside ASCII as XML codes (&#2965;). It decodes a
 * file in chunks, and would break a Tamil letter that falls across two of them.
 */
async function prepare(file: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(file);
  const out = new JSZip();
  const sheets = Object.keys(zip.files).filter((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name));
  for (const name of [...PARTS_FIRST, ...sheets]) {
    const xml = await zip.file(name)?.async("string");
    if (xml === undefined) continue;
    out.file(name, xml.replace(/[^\x00-\x7F]/gu, (c) => `&#${c.codePointAt(0)};`), { createFolders: false });
  }
  return out.generateAsync({ type: "nodebuffer" });
}

/** Finds the two question tables by their headers, so sheet order does not matter. */
export async function readTables(file: Buffer): Promise<Tables> {
  // Streaming: the normal reader fails on the workbook's drawings.
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([await prepare(file)]), {
    sharedStrings: "cache",
    worksheets: "emit",
    styles: "cache", // needed to tell dates from numbers
    hyperlinks: "ignore",
  });
  const tables: Tables = {};
  for await (const sheet of reader) {
    let header: (string | null)[] | undefined;
    const rows: Row[] = [];
    for await (const row of sheet) {
      const values = Array.from((row.values as unknown[]).slice(1), cellText);
      if (!header) {
        header = values;
        continue;
      }
      if (values.every((v) => v === null)) continue;
      rows.push({
        line: row.number,
        cells: Object.fromEntries(header.map((h, i) => [h ?? `column${i}`, values[i] ?? null])),
      });
    }
    if (header?.[0] !== "Question ID") continue;
    if (header.includes("Topic code")) tables.practice = rows;
    else if (header.includes("Accepted options")) tables.papers = rows;
  }
  return tables;
}

/** The figures sheet lists question IDs in the same order as its pictures. */
export async function readFigures(file: Buffer): Promise<Map<string, string>> {
  const zip = await JSZip.loadAsync(file);
  const figures = new Map<string, string>();
  for (const name of Object.keys(zip.files)) {
    const match = /^xl\/worksheets\/_rels\/(sheet\d+)\.xml\.rels$/.exec(name);
    if (!match) continue;
    const drawing = /drawings\/(drawing\d+)\.xml/.exec(await zip.file(name)!.async("string"))?.[1];
    if (!drawing) continue;
    const sheet = await zip.file(`xl/worksheets/${match[1]}.xml`)!.async("string");
    const shared = (await zip.file("xl/sharedStrings.xml")?.async("string")) ?? "";
    const ids = [...new Set((sheet.match(/PYQ-\d{4}-[A-Z]{2}-\d+/g) ?? shared.match(/PYQ-\d{4}-[A-Z]{2}-\d+/g)) ?? [])];
    const rels = (await zip.file(`xl/drawings/_rels/${drawing}.xml.rels`)?.async("string")) ?? "";
    const targets = new Map(
      [...rels.matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => [
        /\bId="([^"]+)"/.exec(tag)?.[1],
        /\bTarget="[^"]*(media\/[^"]+)"/.exec(tag)?.[1],
      ]),
    );
    const xml = await zip.file(`xl/drawings/${drawing}.xml`)!.async("string");
    const images = [...xml.matchAll(/r:embed="([^"]+)"/g)].map((m) => targets.get(m[1]));
    if (ids.length !== images.length) {
      throw new Error(`The figures sheet has ${ids.length} question IDs but ${images.length} pictures`);
    }
    for (const [i, id] of ids.entries()) {
      figures.set(id, `data:image/png;base64,${await zip.file(`xl/${images[i]}`)!.async("base64")}`);
    }
  }
  return figures;
}

export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** "I. Grammar / இலக்கணம்" -> English and Tamil names, without the numeral. */
function splitUnit(unit: string) {
  const [en, ta] = unit.replace(/^[IVX]+\.\s*/, "").split(" / ");
  return { nameEn: en!.trim(), nameTa: (ta ?? en!).trim() };
}

const optionCells = (row: Row, language: "Tamil" | "English") =>
  LETTERS.map((l) => row.cells[`${language} option ${l}`] ?? "");

/** Turns schema errors into lines an admin can find in Excel. */
function explain(row: Row, error: z.ZodError, columns: Record<string, string>): string[] {
  const id = row.cells["Question ID"];
  return error.issues.map((issue) => {
    const [field, index] = issue.path;
    let column = columns[String(field)] ?? String(field);
    if (typeof index === "number" && column.endsWith("option")) column += ` ${LETTERS[index]}`;
    return `Row ${row.line}${id ? ` (${id})` : ""}: "${column}" ${issue.message}`;
  });
}

const ID = /^[\w-]{1,60}$/;

/** Reports IDs that are malformed or used twice in one sheet. */
function checkId(row: Row, seen: Set<string>, problems: string[]): string | null {
  const id = row.cells["Question ID"] ?? null;
  if (!id) return null;
  if (!ID.test(id)) problems.push(`Row ${row.line}: "Question ID" may only have letters, numbers, - and _`);
  else if (seen.has(id)) problems.push(`Row ${row.line} (${id}): this question ID is in the file twice`);
  seen.add(id);
  return id;
}

export type PracticeFile = {
  categories: Prisma.CategoryCreateManyInput[];
  topics: Omit<Prisma.TopicCreateManyInput, "stageCount">[];
  /** A null ID is a new question. */
  questions: (PracticeInput & { id: string | null; line: number })[];
  ignored: number;
  problems: string[];
};

const NUMERALS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
export const SUBJECTS = ["General Tamil", "General Studies", "Aptitude & Reasoning"] as const;
const DIFFICULTY: Record<string, string> = { easy: "EASY", medium: "MEDIUM", hard: "HARD" };

const PRACTICE_COLUMNS = {
  topicId: "Topic code",
  textTa: "Tamil question",
  textEn: "English question",
  optionsTa: "Tamil option",
  optionsEn: "English option",
  answer: "Correct answer",
  explanationTa: "Tamil explanation",
  explanationEn: "English explanation",
  difficulty: "Difficulty level",
  type: "Question type",
  reference: "Page/question number",
  factCheck: "Fact-check status",
};

/** With a category, rows for other categories are left out and counted. */
export function parsePractice(rows: Row[], onlyCategory?: string): PracticeFile {
  const categories = new Map<string, Prisma.CategoryCreateManyInput>();
  const topics = new Map<string, PracticeFile["topics"][number]>();
  const questions: PracticeFile["questions"] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  let ignored = 0;

  for (const row of rows) {
    const { cells } = row;
    const [subject, unit, code, main] = ["Subject", "Unit", "Topic code", "Main topic"].map((c) => cells[c]);
    if (!subject || !unit || !code || !main) {
      problems.push(`Row ${row.line}: "Subject", "Unit", "Topic code" and "Main topic" are all needed`);
      continue;
    }
    const names = splitUnit(unit);
    const categoryId = slug(names.nameEn);
    if (!categoryId) {
      problems.push(`Row ${row.line}: "Unit" must start with an English name, like "Grammar / இலக்கணம்"`);
      continue;
    }
    if (onlyCategory && categoryId !== onlyCategory) {
      ignored++;
      continue;
    }
    // Syllabus order: by subject, then by the unit's Roman numeral, if it has one.
    const numeral = NUMERALS.indexOf(unit.split(".")[0]!);
    const subjectRank = (SUBJECTS as readonly string[]).indexOf(subject);
    if (subjectRank < 0) problems.push(`Row ${row.line}: "Subject" must be one of ${SUBJECTS.join(", ")}`);
    const order = (subjectRank + 1) * 100 + (numeral < 0 ? 99 : numeral);
    // The last row decides, as it always has for the full workbook.
    categories.set(categoryId, { id: categoryId, subject, ...names, ...categories.get(categoryId), order });

    const topic = topics.get(code);
    if (!topic) {
      const [ta, en] = main.split(" / ");
      const number = Number(code.split("-")[1]);
      topics.set(code, {
        id: code,
        categoryId,
        nameTa: ta!.trim(),
        nameEn: (en ?? ta!).trim(),
        order: Number.isInteger(number) ? number : 999,
      });
    } else if (topic.categoryId !== categoryId) {
      problems.push(`Row ${row.line}: topic ${code} is used in two different units`);
    }

    const id = checkId(row, seen, problems);
    const reference = cells["Page/question number"];
    const parsed = practiceSchema.safeParse({
      topicId: code,
      textTa: cells["Tamil question"] ?? "",
      textEn: cells["English question"] ?? "",
      optionsTa: optionCells(row, "Tamil"),
      optionsEn: optionCells(row, "English"),
      answer: cells["Correct answer"]?.toUpperCase(),
      explanationTa: cells["Tamil explanation"] ?? "",
      explanationEn: cells["English explanation"] ?? "",
      difficulty: DIFFICULTY[cells["Difficulty level"]?.toLowerCase() ?? ""],
      type: cells["Question type"] ?? "Direct",
      reference: reference === "Not yet checked" ? null : reference,
      factCheck: cells["Fact-check status"] ?? FACT_CHECK_DEFAULT,
    });
    if (parsed.success) questions.push({ ...parsed.data, id, line: row.line });
    else problems.push(...explain(row, parsed.error, PRACTICE_COLUMNS));
  }
  return { categories: [...categories.values()], topics: [...topics.values()], questions, ignored, problems };
}

export type PapersFile = {
  papers: Prisma.PaperCreateManyInput[];
  questions: (PaperQuestionInput & { id: string | null; line: number })[];
  ignored: number;
  problems: string[];
};

const PAPER_COLUMNS = {
  paperId: "Paper",
  number: "Question number",
  topic: "Topic",
  textTa: "Tamil question",
  textEn: "English question",
  optionsTa: "Tamil option",
  optionsEn: "English option",
  accepted: "Accepted options",
  note: "Answer note",
  usage: "Use in app",
  type: "Question type",
  figure: "Picture",
};

/** With a paper, rows for other papers are left out and counted. */
export function parsePapers(rows: Row[], figures: Map<string, string>, onlyPaper?: string): PapersFile {
  const papers = new Map<string, Prisma.PaperCreateManyInput>();
  const questions: PapersFile["questions"] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  let ignored = 0;

  for (const row of rows) {
    const { cells } = row;
    const year = Number(cells["Exam year"]);
    const subject = cells["Paper"];
    const examDate = cells["Exam date"];
    if (!Number.isInteger(year) || year < 1990 || year > 2100 || !subject || !slug(subject) || !examDate) {
      problems.push(`Row ${row.line}: "Exam year" (like 2025), "Paper" (in English) and "Exam date" are all needed`);
      continue;
    }
    const paperId = `${year}-${slug(subject)}`;
    if (onlyPaper && paperId !== onlyPaper) {
      ignored++;
      continue;
    }
    if (!papers.has(paperId)) {
      const finalKey = !!cells["Answer check"]?.startsWith("TNPSC final key");
      papers.set(paperId, { id: paperId, year, subject, examDate, finalKey });
    }

    const id = checkId(row, seen, problems);
    // A language without all four options is left out, as TNPSC papers often have only one.
    const optionsTa = optionCells(row, "Tamil");
    const optionsEn = optionCells(row, "English");
    const hasTa = optionsTa.every(Boolean);
    const hasEn = optionsEn.every(Boolean);
    const parsed = paperQuestionSchema.safeParse({
      paperId,
      number: cells["Question number"] ?? undefined,
      topic: cells["Topic"] ?? "",
      textTa: hasTa ? cells["Tamil question"] : null,
      textEn: hasEn ? cells["English question"] : null,
      optionsTa: hasTa ? optionsTa : [],
      optionsEn: hasEn ? optionsEn : [],
      accepted: (cells["Accepted options"] ?? "").toUpperCase().split(/\s*,\s*/).filter(Boolean),
      note: cells["Answer note"],
      usage: cells["Use in app"] ?? USAGE_DEFAULT,
      type: cells["Question type"] ?? "Direct",
      figure: (id && figures.get(id)) || null,
    });
    if (parsed.success) questions.push({ ...parsed.data, id, line: row.line });
    else problems.push(...explain(row, parsed.error, PAPER_COLUMNS));
  }
  return { papers: [...papers.values()], questions, ignored, problems };
}

const PRACTICE_HEADERS = [
  "Question ID", "Subject", "Unit", "Topic code", "Main topic", "Tamil question", "English question",
  ...LETTERS.map((l) => `Tamil option ${l}`), ...LETTERS.map((l) => `English option ${l}`),
  "Correct answer", "Tamil explanation", "English explanation", "Difficulty level", "Question type",
  "Page/question number", "Fact-check status",
];
const PAPER_HEADERS = [
  "Question ID", "Exam year", "Exam date", "Paper", "Question number", "Topic", "Tamil question", "English question",
  ...LETTERS.map((l) => `Tamil option ${l}`), ...LETTERS.map((l) => `English option ${l}`),
  "Accepted options", "Answer note", "Use in app", "Question type", "Answer check",
];

const COMMON_HELP = [
  ["Question ID", "Leave empty for a new question. Do not change it on an existing one."],
  ["Question type", "Direct, Match, Statements, Assertion and reason, … Empty means Direct."],
];
const PRACTICE_HELP = [
  ...COMMON_HELP,
  ["Subject", SUBJECTS.join(", ")],
  ["Unit", "The category, English then Tamil: Grammar / இலக்கணம். A new name makes a new category."],
  ["Topic code", "Like GRA-01. A new code makes a new topic."],
  ["Main topic", "The topic's name, Tamil then English: எழுத்து / Letters and sounds"],
  ["Questions, options, explanations", "Needed in both Tamil and English."],
  ["Correct answer", "A, B, C or D"],
  ["Difficulty level", "Easy, Medium or Hard"],
  ["Fact-check status", `Empty means "${FACT_CHECK_DEFAULT}".`],
];
const PAPER_HELP = [
  ...COMMON_HELP,
  ["Exam year, Paper", "Together they name the paper, like 2025 and General Studies. A new pair makes a new paper."],
  ["Exam date", "Like 12.07.2025"],
  ["Questions, options", "Tamil, English or both. Each language needs the question and all four options."],
  ["Accepted options", "A, B, C or D. If TNPSC accepts more than one: A, C"],
  ["Answer check", "TNPSC final key, or TNPSC first key"],
  ["Pictures", "Not included in this file. Pictures already in the app are kept; add new ones in the admin panel."],
];

const TITLE_CASE = { EASY: "Easy", MEDIUM: "Medium", HARD: "Hard" } as const;

type PracticeExport = Prisma.PracticeQuestionGetPayload<{ include: { topic: { include: { category: true } } } }>;
type PaperExport = Prisma.PaperQuestionGetPayload<{ include: { paper: true } }>;

/** An Excel file the importer accepts back. With no rows it is a blank template. */
export async function writeWorkbook(data: { practice: PracticeExport[] } | { papers: PaperExport[] }): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const isPractice = "practice" in data;
  const headers = isPractice ? PRACTICE_HEADERS : PAPER_HEADERS;
  const sheet = book.addWorksheet("Questions", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = headers.map((header) => ({
    header,
    width: /question$|explanation/.test(header) ? 50 : /option/.test(header) ? 24 : 18,
  }));
  const pad = (o: string[]) => LETTERS.map((_, i) => o[i] ?? null);
  if (isPractice) {
    for (const q of data.practice) {
      const { category } = q.topic;
      sheet.addRow([
        q.id, category.subject, `${category.nameEn} / ${category.nameTa}`, q.topicId, `${q.topic.nameTa} / ${q.topic.nameEn}`,
        q.textTa, q.textEn, ...pad(q.optionsTa), ...pad(q.optionsEn), q.answer, q.explanationTa, q.explanationEn,
        TITLE_CASE[q.difficulty], q.type, q.reference, q.factCheck,
      ]);
    }
  } else {
    for (const q of data.papers) {
      sheet.addRow([
        q.id, q.paper.year, q.paper.examDate, q.paper.subject, q.number, q.topic, q.textTa, q.textEn,
        ...pad(q.optionsTa), ...pad(q.optionsEn), q.accepted.join(", "), q.note, q.usage, q.type,
        q.paper.finalKey ? "TNPSC final key" : "TNPSC first key",
      ]);
    }
  }
  sheet.eachRow((row) => {
    row.alignment = { vertical: "top", wrapText: true };
  });
  sheet.getRow(1).font = { bold: true };

  const help = book.addWorksheet("How to fill this in");
  help.columns = [{ header: "Column", width: 34 }, { header: "What to write", width: 100 }];
  help.addRows(isPractice ? PRACTICE_HELP : PAPER_HELP);
  help.getRow(1).font = { bold: true };
  return Buffer.from(await book.xlsx.writeBuffer());
}

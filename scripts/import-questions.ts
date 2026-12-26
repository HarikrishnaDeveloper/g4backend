/**
 * Loads the question-bank workbook into PostgreSQL, replacing what was there.
 *
 *   npm run import:questions -- "C:/path/to/workbook.xlsx" [--verified-only]
 *
 * --verified-only skips practice questions still marked "To verify against textbook".
 */
import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { z } from "zod";
import { prisma } from "../src/lib/prisma.js";
import type { Prisma } from "../src/generated/prisma/client.js";

const STAGE_SIZE = 10;
const LETTERS = ["A", "B", "C", "D"] as const;
const DIFFICULTY = { Easy: "EASY", Medium: "MEDIUM", Hard: "HARD" } as const;
const DIFFICULTY_RANK = { EASY: 0, MEDIUM: 1, HARD: 2 } as const;

type Row = Record<string, string | null>;
const letter = z.enum(LETTERS);

function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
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

/** Finds the two question tables by their headers, so sheet order does not matter. */
async function readTables(path: string) {
  // Streaming: the normal reader fails on this workbook's drawings.
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(path, {
    sharedStrings: "cache",
    worksheets: "emit",
    styles: "ignore",
    hyperlinks: "ignore",
  });
  let practice: Row[] | undefined;
  let papers: Row[] | undefined;
  for await (const sheet of reader) {
    let header: (string | null)[] | undefined;
    const rows: Row[] = [];
    for await (const row of sheet) {
      const cells = Array.from((row.values as unknown[]).slice(1), cellText);
      if (!header) {
        header = cells;
        continue;
      }
      if (cells[0]) rows.push(Object.fromEntries(header.map((h, i) => [h ?? `column${i}`, cells[i] ?? null])));
    }
    if (header?.[0] !== "Question ID") continue;
    if (header.includes("Topic code")) practice = rows;
    else if (header.includes("Accepted options")) papers = rows;
  }
  if (!practice || !papers) throw new Error("Could not find both question sheets in the workbook");
  return { practice, papers };
}

/** The figures sheet lists question IDs in the same order as its pictures. */
async function readFigures(path: string): Promise<Map<string, string>> {
  const zip = await JSZip.loadAsync(await readFile(path));
  const figures = new Map<string, string>();
  for (const name of Object.keys(zip.files)) {
    const match = /^xl\/worksheets\/_rels\/(sheet\d+)\.xml\.rels$/.exec(name);
    if (!match) continue;
    const drawing = /drawings\/(drawing\d+)\.xml/.exec(await zip.file(name)!.async("string"))?.[1];
    if (!drawing) continue;
    const sheet = await zip.file(`xl/worksheets/${match[1]}.xml`)!.async("string");
    const shared = (await zip.file("xl/sharedStrings.xml")?.async("string")) ?? "";
    const ids = [...new Set((sheet.match(/PYQ-\d{4}-[A-Z]{2}-\d+/g) ?? shared.match(/PYQ-\d{4}-[A-Z]{2}-\d+/g)) ?? [])];
    const rels = await zip.file(`xl/drawings/_rels/${drawing}.xml.rels`)!.async("string");
    const targets = new Map(
      [...rels.matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => [
        /\bId="([^"]+)"/.exec(tag)![1]!,
        /\bTarget="[^"]*(media\/[^"]+)"/.exec(tag)![1]!,
      ]),
    );
    const xml = await zip.file(`xl/drawings/${drawing}.xml`)!.async("string");
    const images = [...xml.matchAll(/r:embed="([^"]+)"/g)].map((m) => targets.get(m[1]!)!);
    if (ids.length !== images.length) {
      throw new Error(`Figures sheet has ${ids.length} question IDs but ${images.length} pictures`);
    }
    for (const [i, id] of ids.entries()) {
      figures.set(id, `data:image/png;base64,${await zip.file(`xl/${images[i]}`)!.async("base64")}`);
    }
  }
  return figures;
}

function need(row: Row, column: string): string {
  const value = row[column];
  if (!value) throw new Error(`${row["Question ID"]}: "${column}" is empty`);
  return value;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** "I. Grammar / இலக்கணம்" -> English and Tamil names, without the numeral. */
function splitUnit(unit: string) {
  const [en, ta] = unit.replace(/^[IVX]+\.\s*/, "").split(" / ");
  return { nameEn: en!.trim(), nameTa: (ta ?? en!).trim() };
}

function options(row: Row, language: "Tamil" | "English"): string[] {
  const values = LETTERS.map((l) => row[`${language} option ${l}`]);
  return values.every((v): v is string => !!v) ? values : [];
}

function buildPractice(rows: Row[]) {
  const categories = new Map<string, Prisma.CategoryCreateManyInput>();
  const byTopic = new Map<string, { row: Row; categoryId: string }[]>();
  for (const row of rows) {
    const subject = need(row, "Subject");
    const names = splitUnit(need(row, "Unit"));
    const categoryId = slug(names.nameEn);
    if (!categories.has(categoryId)) categories.set(categoryId, { id: categoryId, subject, ...names, order: 0 });
    const code = need(row, "Topic code");
    byTopic.set(code, [...(byTopic.get(code) ?? []), { row, categoryId }]);
  }

  // Syllabus order: by subject, then by the unit's Roman numeral.
  const numerals = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
  const subjects = ["General Tamil", "General Studies", "Aptitude & Reasoning"];
  for (const row of rows) {
    const category = categories.get(slug(splitUnit(need(row, "Unit")).nameEn))!;
    category.order =
      (subjects.indexOf(category.subject) + 1) * 100 + numerals.indexOf(need(row, "Unit").split(".")[0]!);
  }

  const topics: Prisma.TopicCreateManyInput[] = [];
  const questions: Prisma.PracticeQuestionCreateManyInput[] = [];
  for (const [code, entries] of byTopic) {
    const first = entries[0]!;
    const [ta, en] = need(first.row, "Main topic").split(" / ");
    const stageCount = Math.max(1, Math.round(entries.length / STAGE_SIZE));
    topics.push({
      id: code,
      categoryId: first.categoryId,
      nameTa: ta!.trim(),
      nameEn: (en ?? ta!).trim(),
      order: Number(code.split("-")[1]),
      stageCount,
    });

    // Easy first, so later stages get harder. The sort is stable.
    const sorted = entries
      .map(({ row }) => ({ row, difficulty: DIFFICULTY[z.enum(["Easy", "Medium", "Hard"]).parse(row["Difficulty level"])] }))
      .sort((a, b) => DIFFICULTY_RANK[a.difficulty] - DIFFICULTY_RANK[b.difficulty]);
    let position = 0;
    let previousStage = 0;
    sorted.forEach(({ row, difficulty }, i) => {
      const stage = Math.floor((i * stageCount) / sorted.length) + 1;
      position = stage === previousStage ? position + 1 : 1;
      previousStage = stage;
      const reference = row["Page/question number"];
      const optionsTa = options(row, "Tamil");
      const optionsEn = options(row, "English");
      if (!optionsTa.length || !optionsEn.length) throw new Error(`${row["Question ID"]}: missing options`);
      questions.push({
        id: need(row, "Question ID"),
        topicId: code,
        stage,
        position,
        textTa: need(row, "Tamil question"),
        textEn: need(row, "English question"),
        optionsTa,
        optionsEn,
        answer: letter.parse(row["Correct answer"]),
        explanationTa: need(row, "Tamil explanation"),
        explanationEn: need(row, "English explanation"),
        difficulty,
        type: need(row, "Question type"),
        reference: reference === "Not yet checked" ? null : reference,
        factCheck: need(row, "Fact-check status"),
      });
    });
  }
  return { categories: [...categories.values()], topics, questions };
}

function buildPapers(rows: Row[], figures: Map<string, string>) {
  const papers = new Map<string, Prisma.PaperCreateManyInput>();
  const questions = rows.map((row): Prisma.PaperQuestionCreateManyInput => {
    const year = Number(need(row, "Exam year"));
    const subject = need(row, "Paper");
    const paperId = `${year}-${slug(subject)}`;
    if (!papers.has(paperId)) {
      papers.set(paperId, {
        id: paperId,
        year,
        subject,
        examDate: need(row, "Exam date"),
        finalKey: need(row, "Answer check").startsWith("TNPSC final key"),
      });
    }
    const optionsTa = options(row, "Tamil");
    const optionsEn = options(row, "English");
    const textTa = optionsTa.length ? row["Tamil question"] : null;
    const textEn = optionsEn.length ? row["English question"] : null;
    const id = need(row, "Question ID");
    if (!textTa && !textEn) throw new Error(`${id}: no complete Tamil or English version`);
    return {
      id,
      paperId,
      number: Number(need(row, "Question number")),
      topic: need(row, "Topic"),
      textTa,
      textEn,
      optionsTa,
      optionsEn,
      accepted: z.array(letter).min(1).parse(need(row, "Accepted options").split(/\s*,\s*/)),
      note: row["Answer note"],
      usage: need(row, "Use in app"),
      type: need(row, "Question type"),
      figure: figures.get(id) ?? null,
    };
  });
  const missing = [...figures.keys()].filter((id) => !questions.some((q) => q.id === id));
  if (missing.length) throw new Error(`Figures for unknown questions: ${missing.join(", ")}`);
  return { papers: [...papers.values()], questions };
}

async function main() {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  if (!path) throw new Error('Usage: npm run import:questions -- "path/to/workbook.xlsx" [--verified-only]');

  const [tables, figures] = await Promise.all([readTables(path), readFigures(path)]);
  const practiceRows = args.includes("--verified-only")
    ? tables.practice.filter((r) => r["Fact-check status"]?.startsWith("Verified"))
    : tables.practice;
  const practice = buildPractice(practiceRows);
  const previous = buildPapers(tables.papers, figures);

  await prisma.$transaction(
    async (tx) => {
      await tx.category.deleteMany();
      await tx.paper.deleteMany();
      await tx.category.createMany({ data: practice.categories });
      await tx.topic.createMany({ data: practice.topics });
      for (let i = 0; i < practice.questions.length; i += 1000) {
        await tx.practiceQuestion.createMany({ data: practice.questions.slice(i, i + 1000) });
      }
      await tx.paper.createMany({ data: previous.papers });
      await tx.paperQuestion.createMany({ data: previous.questions });
    },
    { timeout: 120_000 },
  );

  console.log(
    `Imported ${practice.questions.length} practice questions (${practice.categories.length} units, ` +
      `${practice.topics.length} topics, ${practice.topics.reduce((n, t) => n + t.stageCount, 0)} stages) and ` +
      `${previous.questions.length} previous-year questions (${previous.papers.length} papers, ${figures.size} figures).`,
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

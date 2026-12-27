import { randomBytes } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";
import type { PaperQuestionInput, PracticeInput } from "./question-schema.js";
import { parsePapers, type PapersFile, parsePractice, type PracticeFile, readFigures, readTables, slug } from "./workbook.service.js";

// All changes to questions go through here, so stages always stay in order.

type Db = Prisma.TransactionClient;

const STAGE_SIZE = 10;
/** A stage no real question has. New questions wait here until restaging, after the existing ones. */
const UNPLACED = 1_000_000;
const BATCH = 1000;

/** One change to the question bank at a time; readers are not blocked. */
const lock = (db: Db) => db.$executeRaw`SELECT pg_advisory_xact_lock(474004)`;

const newId = () => `Q-${randomBytes(5).toString("hex").toUpperCase()}`;

/**
 * Splits a topic into stages of about 10, easy to hard, keeping the current
 * order within each difficulty.
 */
async function restage(db: Db, topicId: string) {
  // Out of the way first: positions are unique, and are checked row by row.
  await db.$executeRaw`UPDATE "PracticeQuestion" SET stage = -stage WHERE "topicId" = ${topicId}`;
  await db.$executeRaw`
    WITH ordered AS (
      SELECT id,
        row_number() OVER (ORDER BY difficulty, -stage, position) - 1 AS i,
        count(*) OVER () AS n
      FROM "PracticeQuestion" WHERE "topicId" = ${topicId}
    ), staged AS (
      SELECT id, i, (i * greatest(1, round(n / ${STAGE_SIZE}::numeric)) / n)::numeric AS s FROM ordered
    ), placed AS (
      SELECT id, floor(s)::int + 1 AS stage, row_number() OVER (PARTITION BY floor(s) ORDER BY i)::int AS position FROM staged
    )
    UPDATE "PracticeQuestion" q SET stage = placed.stage, position = placed.position FROM placed WHERE q.id = placed.id`;
  await db.$executeRaw`
    UPDATE "Topic" SET "stageCount" =
      (SELECT coalesce(max(stage), 0) FROM "PracticeQuestion" WHERE "topicId" = ${topicId})
    WHERE id = ${topicId}`;
}

// ---- One question at a time ----

const isCode = (error: unknown, code: string) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;

export async function savePractice(id: string | null, data: PracticeInput) {
  return prisma.$transaction(async (db) => {
    await lock(db);
    if (!(await db.topic.findUnique({ where: { id: data.topicId } }))) throw new HttpError(400, "Choose a topic");
    const place = { stage: UNPLACED, position: 1 };
    if (!id) {
      const created = await db.practiceQuestion.create({ data: { ...data, ...place, id: newId() } });
      await restage(db, data.topicId);
      return created.id;
    }
    const old = await db.practiceQuestion.findUnique({ where: { id } });
    if (!old) throw new HttpError(404, "Question not found");
    const moved = old.topicId !== data.topicId;
    await db.practiceQuestion.update({ where: { id }, data: { ...data, ...(moved ? place : {}) } });
    if (moved) await restage(db, old.topicId);
    if (moved || old.difficulty !== data.difficulty) await restage(db, data.topicId);
    return id;
  });
}

export async function deletePractice(id: string) {
  await prisma.$transaction(async (db) => {
    await lock(db);
    const old = await db.practiceQuestion.findUnique({ where: { id } });
    if (!old) throw new HttpError(404, "Question not found");
    await db.practiceQuestion.delete({ where: { id } });
    await restage(db, old.topicId);
  });
}

export async function savePaperQuestion(id: string | null, data: PaperQuestionInput) {
  try {
    return await prisma.$transaction(async (db) => {
      await lock(db);
      if (!(await db.paper.findUnique({ where: { id: data.paperId } }))) throw new HttpError(400, "Choose a paper");
      if (!id) return (await db.paperQuestion.create({ data: { ...data, id: newId() } })).id;
      return (await db.paperQuestion.update({ where: { id }, data })).id;
    });
  } catch (error) {
    if (isCode(error, "P2002")) throw new HttpError(409, `This paper already has a question ${data.number}`);
    if (isCode(error, "P2025")) throw new HttpError(404, "Question not found");
    throw error;
  }
}

export async function deletePaperQuestion(id: string) {
  const { count } = await prisma.paperQuestion.deleteMany({ where: { id } });
  if (count === 0) throw new HttpError(404, "Question not found");
}

// ---- Many questions at once ----

export type PracticeChange = { topicId?: string; difficulty?: "EASY" | "MEDIUM" | "HARD"; factCheck?: string };

/** Returns how many questions were changed. */
export async function changePractice(ids: string[], change: PracticeChange | null): Promise<number> {
  return prisma.$transaction(
    async (db) => {
      await lock(db);
      const rows = await db.practiceQuestion.findMany({
        where: { id: { in: ids } },
        orderBy: [{ topicId: "asc" }, { stage: "asc" }, { position: "asc" }],
        select: { id: true, topicId: true },
      });
      const where = { id: { in: rows.map((r) => r.id) } };
      const touched = new Set(rows.map((r) => r.topicId));
      if (!change) {
        await db.practiceQuestion.deleteMany({ where });
      } else {
        const { topicId, ...values } = change;
        if (Object.keys(values).length > 0) await db.practiceQuestion.updateMany({ where, data: values });
        if (topicId) {
          if (!(await db.topic.findUnique({ where: { id: topicId } }))) throw new HttpError(400, "Choose a topic");
          const moving = rows.filter((r) => r.topicId !== topicId);
          for (const [i, { id }] of moving.entries()) {
            await db.practiceQuestion.update({ where: { id }, data: { topicId, stage: UNPLACED, position: i } });
          }
          touched.add(topicId);
        }
      }
      if (!change || change.topicId || change.difficulty) for (const topicId of touched) await restage(db, topicId);
      return rows.length;
    },
    { timeout: 60_000, maxWait: 15_000 },
  );
}

export async function changePaperQuestions(ids: string[], change: { usage: string } | null): Promise<number> {
  const where = { id: { in: ids } };
  const { count } = change
    ? await prisma.paperQuestion.updateMany({ where, data: change })
    : await prisma.paperQuestion.deleteMany({ where });
  return count;
}

// ---- Categories, topics and papers ----

type CategoryInput = { subject: string; nameEn: string; nameTa: string; order: number };
type TopicInput = { categoryId: string; nameEn: string; nameTa: string; order: number };
type PaperInput = { year: number; subject: string; examDate: string; finalKey: boolean };

/** Turns the database's own rules into messages. */
async function guarded<T>(work: Promise<T>, taken: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (isCode(error, "P2002")) throw new HttpError(409, taken);
    if (isCode(error, "P2025")) throw new HttpError(404, "This no longer exists");
    if (isCode(error, "P2003")) throw new HttpError(400, "Choose a category");
    throw error;
  }
}

/** The ID comes from the English name, as it does in Excel files, so an import finds the same category. */
export async function saveCategory(id: string | null, data: CategoryInput) {
  if (id) {
    const old = await prisma.category.findUnique({ where: { id } });
    if (old && old.nameEn !== data.nameEn) {
      throw new HttpError(400, "The English name cannot be changed, because Excel imports find the category by it");
    }
    return (await guarded(prisma.category.update({ where: { id }, data }), "")).id;
  }
  const newCategoryId = slug(data.nameEn);
  if (!newCategoryId) throw new HttpError(400, "The English name needs English letters");
  return (await guarded(prisma.category.create({ data: { ...data, id: newCategoryId } }), "A category with this name already exists")).id;
}

export async function saveTopic(id: string | null, code: string, data: TopicInput) {
  if (id) return (await guarded(prisma.topic.update({ where: { id }, data }), "")).id;
  return (await guarded(prisma.topic.create({ data: { ...data, id: code, stageCount: 0 } }), `Topic code ${code} is already used`)).id;
}

/** A paper's ID never changes, because students' saved results refer to it. */
export async function savePaper(id: string | null, data: PaperInput) {
  const taken = "This paper already exists";
  if (id) {
    const old = await prisma.paper.findUnique({ where: { id } });
    if (old && (old.year !== data.year || old.subject !== data.subject)) {
      throw new HttpError(400, "The year and subject cannot be changed, because students' results refer to them");
    }
    return (await guarded(prisma.paper.update({ where: { id }, data }), taken)).id;
  }
  if (!slug(data.subject)) throw new HttpError(400, "The subject needs English letters");
  return (await guarded(prisma.paper.create({ data: { ...data, id: `${data.year}-${slug(data.subject)}` } }), taken)).id;
}

/** Only empty ones can be deleted, so one click can never remove hundreds of questions. */
export async function deleteEmpty(kind: "category" | "topic" | "paper", id: string) {
  await prisma.$transaction(async (db) => {
    await lock(db);
    const inside =
      kind === "category"
        ? await db.topic.count({ where: { categoryId: id } })
        : kind === "topic"
          ? await db.practiceQuestion.count({ where: { topicId: id } })
          : await db.paperQuestion.count({ where: { paperId: id } });
    if (inside > 0) throw new HttpError(409, `Move or delete the ${kind === "category" ? "topics" : "questions"} inside it first`);
    const { count } =
      kind === "category"
        ? await db.category.deleteMany({ where: { id } })
        : kind === "topic"
          ? await db.topic.deleteMany({ where: { id } })
          : await db.paper.deleteMany({ where: { id } });
    if (count === 0) throw new HttpError(404, "This no longer exists");
  });
}

// ---- Import ----

export type ImportOptions = {
  kind: "practice" | "papers" | "all";
  /** Only this category or paper; other rows in the file are left out. */
  scope?: string;
  /** Also delete questions missing from the file, in the topics and papers the file contains. */
  replace: boolean;
  /** False only reports what would change. */
  apply: boolean;
};

export type ImportCounts = {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  ignored: number;
  /** Names of categories, topics or papers the file creates. */
  created: string[];
};

export type ImportResult = {
  applied: boolean;
  problems: string[];
  problemCount: number;
  practice?: ImportCounts;
  papers?: ImportCounts;
};

const PRACTICE_FIELDS = [
  "topicId", "textTa", "textEn", "optionsTa", "optionsEn", "answer", "explanationTa", "explanationEn",
  "difficulty", "type", "reference", "factCheck",
] as const;
const PAPER_FIELDS = [
  "paperId", "number", "topic", "textTa", "textEn", "optionsTa", "optionsEn", "accepted", "note", "usage", "type", "figure",
] as const;

const same = <K extends string>(fields: readonly K[], a: Record<K, unknown>, b: Record<K, unknown>) =>
  fields.every((f) => JSON.stringify(a[f]) === JSON.stringify(b[f]));

async function inBatches<T>(items: T[], work: (batch: T[]) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += BATCH) await work(items.slice(i, i + BATCH));
}

async function importPractice(db: Db, file: PracticeFile, { replace, apply }: ImportOptions, problems: string[]) {
  const topicIds = file.topics.map((t) => t.id);
  const ids = file.questions.flatMap((q) => (q.id ? [q.id] : []));
  const [categories, topics, existing] = [
    await db.category.findMany({ select: { id: true } }),
    await db.topic.findMany({ select: { id: true, categoryId: true } }),
    await db.practiceQuestion.findMany({ where: { OR: [{ topicId: { in: topicIds } }, { id: { in: ids } }] } }),
  ];
  const knownCategories = new Set(categories.map((c) => c.id));
  const knownTopics = new Map(topics.map((t) => [t.id, t.categoryId]));
  for (const t of file.topics) {
    const known = knownTopics.get(t.id);
    if (known && known !== t.categoryId) problems.push(`Topic ${t.id} already belongs to another category (${known})`);
  }

  // A row without an ID is matched by its wording, so importing a file twice does not add everything twice.
  const byId = new Map(existing.map((q) => [q.id, q]));
  const wording = (q: { topicId: string; textTa: string; textEn: string }) => JSON.stringify([q.topicId, q.textTa, q.textEn]);
  const byWording = new Map(existing.map((q) => [wording(q), q]));
  const used = new Map<string, number>(file.questions.flatMap((q) => (q.id ? [[q.id, q.line]] : [])));
  const newWordings = new Map<string, number>();

  const kept = new Set<string>();
  const write: Prisma.PracticeQuestionCreateManyInput[] = [];
  const changed: string[] = [];
  const touched = new Set<string>();
  let added = 0;
  let unchanged = 0;
  file.questions.forEach(({ id, line, ...data }, i) => {
    const old = id ? byId.get(id) : byWording.get(wording(data));
    if (!id) {
      const twin = old ? used.get(old.id) : newWordings.get(wording(data));
      if (twin) return void problems.push(`Row ${line}: the same question is also in row ${twin}`);
      if (old) used.set(old.id, line);
      else newWordings.set(wording(data), line);
    }
    if (old) {
      kept.add(old.id);
      if (same(PRACTICE_FIELDS, old, data)) return void unchanged++;
      changed.push(old.id);
      touched.add(old.topicId);
      const place = old.topicId === data.topicId ? { stage: old.stage, position: old.position } : { stage: UNPLACED, position: i };
      write.push({ ...data, id: old.id, ...place });
    } else {
      added++;
      write.push({ ...data, id: id ?? newId(), stage: UNPLACED, position: i });
    }
    touched.add(data.topicId);
  });
  const inFile = new Set(topicIds);
  const removed = replace ? existing.filter((q) => inFile.has(q.topicId) && !kept.has(q.id)) : [];
  removed.forEach((q) => touched.add(q.topicId));

  const newCategories = file.categories.filter((c) => !knownCategories.has(c.id));
  const newTopics = file.topics.filter((t) => !knownTopics.has(t.id));
  if (apply && problems.length === 0) {
    await inBatches([...changed, ...removed.map((q) => q.id)], (batch) =>
      db.practiceQuestion.deleteMany({ where: { id: { in: batch } } }),
    );
    await db.category.createMany({ data: newCategories });
    await db.topic.createMany({ data: newTopics.map((t) => ({ ...t, stageCount: 0 })) });
    await inBatches(write, (data) => db.practiceQuestion.createMany({ data }));
    for (const topicId of touched) await restage(db, topicId);
  }
  return {
    added,
    updated: changed.length,
    unchanged,
    removed: removed.length,
    ignored: file.ignored,
    created: [...newCategories.map((c) => `Category: ${c.nameEn}`), ...newTopics.map((t) => `Topic: ${t.nameEn}`)],
  };
}

async function importPapers(db: Db, file: PapersFile, { replace, apply }: ImportOptions, problems: string[]) {
  const paperIds = file.papers.map((p) => p.id);
  const ids = file.questions.flatMap((q) => (q.id ? [q.id] : []));
  const papers = new Map((await db.paper.findMany({ where: { id: { in: paperIds } } })).map((p) => [p.id, p]));
  const existing = await db.paperQuestion.findMany({
    where: { OR: [{ paperId: { in: paperIds } }, { id: { in: ids } }] },
  });
  const slot = (q: { paperId: string; number: number }) => `${q.paperId} question ${q.number}`;
  const byId = new Map(existing.map((q) => [q.id, q]));
  const bySlot = new Map(existing.map((q) => [slot(q), q]));

  const slots = new Map<string, number>();
  const kept = new Set<string>();
  const write: Prisma.PaperQuestionCreateManyInput[] = [];
  const changed: string[] = [];
  let added = 0;
  let unchanged = 0;
  for (const { id, line, ...row } of file.questions) {
    const twin = slots.get(slot(row));
    if (twin) {
      problems.push(`Row ${line}: question number ${row.number} is also in row ${twin}`);
      continue;
    }
    slots.set(slot(row), line);
    // A paper's question number identifies a question as well as its ID does.
    const old = (id && byId.get(id)) || bySlot.get(slot(row));
    // Pictures cannot be edited in Excel, so a row without one keeps the current picture.
    const data = { ...row, figure: row.figure ?? old?.figure ?? null };
    if (!old) {
      added++;
      write.push({ ...data, id: id ?? newId() });
      continue;
    }
    if (kept.has(old.id)) {
      problems.push(`Row ${line}: this is the same question as another row (${old.id})`);
      continue;
    }
    kept.add(old.id);
    if (same(PAPER_FIELDS, old, data)) unchanged++;
    else {
      changed.push(old.id);
      write.push({ ...data, id: old.id });
    }
  }
  const inFile = new Set(paperIds);
  const removed = replace ? existing.filter((q) => inFile.has(q.paperId) && !kept.has(q.id)) : [];
  const gone = new Set(removed.map((q) => q.id));
  for (const q of existing) {
    if (!kept.has(q.id) && !gone.has(q.id) && slots.has(slot(q))) {
      problems.push(`Row ${slots.get(slot(q))}: question number ${q.number} is already used by ${q.id}`);
    }
  }

  const newPapers = file.papers.filter((p) => !papers.has(p.id));
  if (apply && problems.length === 0) {
    for (const p of file.papers) {
      const old = papers.get(p.id);
      if (old && (old.examDate !== p.examDate || old.finalKey !== p.finalKey)) {
        await db.paper.update({ where: { id: p.id }, data: { examDate: p.examDate, finalKey: p.finalKey } });
      }
    }
    await inBatches([...changed, ...gone], (batch) => db.paperQuestion.deleteMany({ where: { id: { in: batch } } }));
    await db.paper.createMany({ data: newPapers });
    await inBatches(write, (data) => db.paperQuestion.createMany({ data }));
  }
  return {
    added,
    updated: changed.length,
    unchanged,
    removed: removed.length,
    ignored: file.ignored,
    created: newPapers.map((p) => `Paper: ${p.year} ${p.subject}`),
  };
}

/** Empties the question bank and loads the full workbook in its place. For the command line only. */
export const replaceEverything = (file: Buffer, { verifiedOnly }: { verifiedOnly: boolean }) =>
  importWorkbook(file, { kind: "all", replace: false, apply: true }, { emptyFirst: true, verifiedOnly });

/** Checks an Excel file and, if asked and it has no problems, saves it. All or nothing. */
export async function importWorkbook(
  file: Buffer,
  options: ImportOptions,
  { emptyFirst = false, verifiedOnly = false } = {},
): Promise<ImportResult> {
  const { kind, scope } = options;
  const problems: string[] = [];
  let practice: PracticeFile | undefined;
  let papers: PapersFile | undefined;
  let tables;
  try {
    tables = await readTables(file);
  } catch {
    throw new HttpError(400, "This is not an Excel file (.xlsx) that can be read");
  }
  if (emptyFirst && !(tables.practice && tables.papers)) problems.push("Could not find both question sheets in the workbook");
  if (verifiedOnly) {
    tables.practice = tables.practice?.filter((r) => r.cells["Fact-check status"]?.startsWith("Verified"));
  }
  if (kind !== "papers" && tables.practice) {
    practice = parsePractice(tables.practice, scope);
    problems.push(...practice.problems);
  }
  if (kind !== "practice" && tables.papers) {
    let figures = new Map<string, string>();
    try {
      figures = await readFigures(file);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "The pictures in this file could not be read");
    }
    papers = parsePapers(tables.papers, figures, scope);
    problems.push(...papers.problems);
  }
  if (!practice?.questions.length && !papers?.questions.length && problems.length === 0) {
    const what = kind === "practice" ? "practice questions" : kind === "papers" ? "previous-year questions" : "questions";
    problems.push(
      practice?.ignored || papers?.ignored
        ? `The file has no questions for the ${kind === "practice" ? "category" : "paper"} you chose`
        : `No ${what} found. Use the same column headings as the template`,
    );
  }

  const counts = await prisma.$transaction(
    async (db) => {
      await lock(db);
      if (emptyFirst && problems.length === 0) {
        await db.category.deleteMany();
        await db.paper.deleteMany();
      }
      // Both are checked before either is saved.
      const check = { ...options, apply: false };
      const result = {
        practice: practice && (await importPractice(db, practice, check, problems)),
        papers: papers && (await importPapers(db, papers, check, problems)),
      };
      // Undoes the emptying too, so a bad file leaves everything as it was.
      if (emptyFirst && problems.length > 0) throw new Error(`Nothing was changed.\n${problems.slice(0, 50).join("\n")}`);
      if (options.apply && problems.length === 0) {
        if (practice) await importPractice(db, practice, options, problems);
        if (papers) await importPapers(db, papers, options, problems);
      }
      return result;
    },
    { timeout: 120_000, maxWait: 15_000 },
  );
  return {
    applied: options.apply && problems.length === 0,
    problems: problems.slice(0, 50),
    problemCount: problems.length,
    ...counts,
  };
}

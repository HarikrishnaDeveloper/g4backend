import express, { Router } from "express";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../middleware/admin.js";
import { HttpError } from "../middleware/error.js";
import { adminLoginLimit } from "../middleware/rate-limit.js";
import { adminLogin, adminLogout, changeAdminPassword } from "../services/admin.service.js";
import * as bank from "../services/question-bank.service.js";
import { paperQuestionSchema, practiceSchema } from "../services/question-schema.js";
import { writeWorkbook } from "../services/workbook.service.js";

export const adminRouter = Router();

// Bigger than elsewhere because a question can carry a picture.
const json = express.json({ limit: "1mb" });

adminRouter.post("/login", json, adminLoginLimit, async (req, res) => {
  const body = z
    .object({ username: z.string().trim().toLowerCase().min(1).max(40), password: z.string().min(1).max(128) })
    .parse(req.body);
  res.json(await adminLogin(body.username, body.password));
});

adminRouter.use(requireAdmin); // Everything below needs an admin.
adminRouter.use(json);

adminRouter.get("/me", (_req, res) => {
  res.json({ username: res.locals.admin.username });
});

adminRouter.post("/logout", async (_req, res) => {
  await adminLogout(res.locals.adminToken);
  res.status(204).end();
});

adminRouter.post("/password", async (req, res) => {
  const body = z.object({ current: z.string().max(128), next: z.string().min(10).max(128) }).parse(req.body);
  await changeAdminPassword(res.locals.admin.id, res.locals.adminToken, body.current, body.next);
  res.status(204).end();
});

/** Totals, and every category, topic and paper for menus, including empty ones the app hides. */
adminRouter.get("/overview", async (_req, res) => {
  const count = { _count: { select: { questions: true } } } as const;
  const [categories, papers, students] = await Promise.all([
    prisma.category.findMany({
      orderBy: { order: "asc" },
      include: { topics: { orderBy: { order: "asc" }, include: count } },
    }),
    prisma.paper.findMany({ orderBy: [{ year: "desc" }, { subject: "asc" }], include: count }),
    prisma.user.count(),
  ]);
  const flat = <T extends { _count: { questions: number } }>({ _count, ...rest }: T) => ({
    ...rest,
    questionCount: _count.questions,
  });
  res.json({ students, papers: papers.map(flat), categories: categories.map((c) => ({ ...c, topics: c.topics.map(flat) })) });
});

const PAGE_SIZE = 25;
const listQuery = z.object({
  category: z.string().optional(),
  topic: z.string().optional(),
  paper: z.string().optional(),
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
});

const matching = (search: string) =>
  (["id", "textTa", "textEn"] as const).map((field) => ({ [field]: { contains: search, mode: "insensitive" as const } }));

adminRouter.get("/practice", async (req, res) => {
  const { category, topic, search, page } = listQuery.parse(req.query);
  const where: Prisma.PracticeQuestionWhereInput = {
    ...(topic ? { topicId: topic } : {}),
    ...(category ? { topic: { categoryId: category } } : {}),
    ...(search ? { OR: matching(search) } : {}),
  };
  const [total, questions] = await Promise.all([
    prisma.practiceQuestion.count({ where }),
    prisma.practiceQuestion.findMany({
      where,
      orderBy: [{ topic: { category: { order: "asc" } } }, { topic: { order: "asc" } }, { stage: "asc" }, { position: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true, textTa: true, textEn: true, answer: true, difficulty: true, factCheck: true, stage: true,
        topic: { select: { id: true, nameEn: true } },
      },
    }),
  ]);
  res.json({ total, pageSize: PAGE_SIZE, questions });
});

adminRouter.get("/practice/:id", async (req, res) => {
  const question = await prisma.practiceQuestion.findUnique({ where: { id: req.params.id } });
  if (!question) throw new HttpError(404, "Question not found");
  res.json(question);
});

adminRouter.post("/practice", async (req, res) => {
  res.status(201).json({ id: await bank.savePractice(null, practiceSchema.parse(req.body)) });
});
adminRouter.put("/practice/:id", async (req, res) => {
  res.json({ id: await bank.savePractice(req.params.id, practiceSchema.parse(req.body)) });
});
adminRouter.delete("/practice/:id", async (req, res) => {
  await bank.deletePractice(req.params.id);
  res.status(204).end();
});

adminRouter.get("/paper-questions", async (req, res) => {
  const { paper, search, page } = listQuery.parse(req.query);
  const where: Prisma.PaperQuestionWhereInput = {
    ...(paper ? { paperId: paper } : {}),
    ...(search ? { OR: matching(search) } : {}),
  };
  const [total, questions] = await Promise.all([
    prisma.paperQuestion.count({ where }),
    prisma.paperQuestion.findMany({
      where,
      orderBy: [{ paper: { year: "desc" } }, { paper: { subject: "asc" } }, { number: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true, number: true, textTa: true, textEn: true, accepted: true, usage: true,
        paper: { select: { id: true, year: true, subject: true } },
      },
    }),
  ]);
  res.json({ total, pageSize: PAGE_SIZE, questions });
});

adminRouter.get("/paper-questions/:id", async (req, res) => {
  const question = await prisma.paperQuestion.findUnique({ where: { id: req.params.id } });
  if (!question) throw new HttpError(404, "Question not found");
  res.json(question);
});

adminRouter.post("/paper-questions", async (req, res) => {
  res.status(201).json({ id: await bank.savePaperQuestion(null, paperQuestionSchema.parse(req.body)) });
});
adminRouter.put("/paper-questions/:id", async (req, res) => {
  res.json({ id: await bank.savePaperQuestion(req.params.id, paperQuestionSchema.parse(req.body)) });
});
adminRouter.delete("/paper-questions/:id", async (req, res) => {
  await bank.deletePaperQuestion(req.params.id);
  res.status(204).end();
});

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** An Excel file of one category or paper, ready to edit and import again. Without a scope, a blank template. */
adminRouter.get("/export", async (req, res) => {
  const { kind, scope } = z.object({ kind: z.enum(["practice", "papers"]), scope: z.string().min(1).optional() }).parse(req.query);
  const file =
    kind === "practice"
      ? await writeWorkbook({
          practice: scope
            ? await prisma.practiceQuestion.findMany({
                where: { topic: { categoryId: scope } },
                orderBy: [{ topic: { order: "asc" } }, { stage: "asc" }, { position: "asc" }],
                include: { topic: { include: { category: true } } },
              })
            : [],
        })
      : await writeWorkbook({
          papers: scope
            ? await prisma.paperQuestion.findMany({
                where: { paperId: scope },
                orderBy: { number: "asc" },
                include: { paper: true },
              })
            : [],
        });
  res.type(XLSX).send(file);
});

const importQuery = z.object({
  kind: z.enum(["practice", "papers", "all"]),
  scope: z.string().min(1).optional(),
  replace: z.stringbool().default(false),
  apply: z.stringbool().default(false),
});

/** The body is the .xlsx file itself. Without apply=true it only reports what would change. */
adminRouter.post("/import", express.raw({ type: XLSX, limit: "25mb" }), async (req, res) => {
  const options = importQuery.parse(req.query);
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, "Choose an Excel file (.xlsx)");
  if (options.scope && options.kind === "all") throw new HttpError(400, "Choose categories or papers first");
  res.json(await bank.importWorkbook(req.body, options));
});

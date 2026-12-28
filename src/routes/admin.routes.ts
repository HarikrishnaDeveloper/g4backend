import express, { Router, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { broadcastEvent } from "../lib/ws.js";
import { requireAdmin } from "../middleware/admin.js";
import { HttpError } from "../middleware/error.js";
import { adminLoginLimit } from "../middleware/rate-limit.js";
import {
  addAdmin, adminLogin, adminLogout, changeAdminPassword, findOtherAdmin, listAdmins, removeAdmin, setUpAdmin, USERNAME,
} from "../services/admin.service.js";
import { record } from "../services/activity.service.js";
import { getLeaderboard } from "../services/leaderboard.service.js";
import { isRazorpayConfigured } from "../services/razorpay.service.js";
import { getPricingSettings, updatePricingSettings } from "../services/settings.service.js";
import * as bank from "../services/question-bank.service.js";
import { paperQuestionSchema, practiceSchema } from "../services/question-schema.js";
import { deleteStudent, getStudent, listStudents, newStudentsByDay, signOutStudent } from "../services/student.service.js";
import { SUBJECTS, writeWorkbook } from "../services/workbook.service.js";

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

/** Every category, topic and paper with its size, for menus and the catalogue, including empty ones the app hides. */
adminRouter.get("/overview", async (_req, res) => {
  const count = { _count: { select: { questions: true } } } as const;
  const [categories, papers] = await Promise.all([
    prisma.category.findMany({
      orderBy: [{ order: "asc" }, { id: "asc" }],
      include: { topics: { orderBy: [{ order: "asc" }, { id: "asc" }], include: count } },
    }),
    prisma.paper.findMany({ orderBy: [{ year: "desc" }, { subject: "asc" }], include: count }),
  ]);
  const flat = <T extends { _count: { questions: number } }>({ _count, ...rest }: T) => ({
    ...rest,
    questionCount: _count.questions,
  });
  res.json({ papers: papers.map(flat), categories: categories.map((c) => ({ ...c, topics: c.topics.map(flat) })) });
});

adminRouter.get("/dashboard", async (_req, res) => {
  const [factChecks, paperQuestions, students, verified, newStudents, activity] = await Promise.all([
    prisma.practiceQuestion.groupBy({ by: ["factCheck"], _count: true }),
    prisma.paperQuestion.count(),
    prisma.user.count(),
    prisma.user.count({ where: { emailVerifiedAt: { not: null } } }),
    newStudentsByDay(30),
    prisma.adminActivity.findMany({ orderBy: { createdAt: "desc" }, take: 6 }),
  ]);
  res.json({
    practiceQuestions: factChecks.reduce((n, f) => n + f._count, 0),
    checked: factChecks.filter((f) => f.factCheck.startsWith("Verified")).reduce((n, f) => n + f._count, 0),
    paperQuestions,
    students,
    verified,
    newStudents,
    activity,
  });
});

/** The first few matches of each kind, for the search box at the top of the panel. */
adminRouter.get("/search", async (req, res) => {
  const { q } = z.object({ q: z.string().trim().min(2).max(200) }).parse(req.query);
  const text = { id: true, textTa: true, textEn: true } as const;
  const [practice, papers, students] = await Promise.all([
    prisma.practiceQuestion.findMany({ where: { OR: matching(q) }, take: 8, orderBy: { id: "asc" }, select: { ...text, topic: { select: { nameEn: true } } } }),
    prisma.paperQuestion.findMany({
      where: { OR: matching(q) },
      take: 8,
      orderBy: { id: "asc" },
      select: { ...text, number: true, paper: { select: { year: true, subject: true } } },
    }),
    listStudents({ search: q, sort: "createdAt", dir: "desc", page: 1, size: 8 }),
  ]);
  res.json({ practice, papers, students: students.rows });
});

const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(25),
  dir: z.enum(["asc", "desc"]).default("asc"),
  search: z.string().trim().max(200).optional(),
};

const matching = (search: string) =>
  (["id", "textTa", "textEn"] as const).map((field) => ({ [field]: { contains: search, mode: "insensitive" as const } }));

const idList = z.array(z.string().min(1).max(100)).min(1).max(100);
const plural = (n: number) => `${n} ${n === 1 ? "question" : "questions"}`;
const admin = (res: Response): string => res.locals.admin.username;

// ---- Practice questions ----

const practiceQuery = z.object({
  ...paging,
  category: z.string().optional(),
  topic: z.string().optional(),
  difficulty: z.enum(["EASY", "MEDIUM", "HARD"]).optional(),
  checked: z.enum(["yes", "no"]).optional(),
  type: z.string().max(100).optional(),
  sort: z.enum(["syllabus", "id", "difficulty"]).default("syllabus"),
});

adminRouter.get("/practice", async (req, res) => {
  const { category, topic, difficulty, checked, type, search, sort, dir, page, size } = practiceQuery.parse(req.query);
  const where: Prisma.PracticeQuestionWhereInput = {
    ...(topic ? { topicId: topic } : {}),
    ...(category ? { topic: { categoryId: category } } : {}),
    ...(difficulty ? { difficulty } : {}),
    ...(type ? { type } : {}),
    ...(checked === "yes" ? { factCheck: { startsWith: "Verified" } } : {}),
    ...(checked === "no" ? { NOT: { factCheck: { startsWith: "Verified" } } } : {}),
    ...(search ? { OR: matching(search) } : {}),
  };
  const order: Prisma.PracticeQuestionOrderByWithRelationInput[] =
    sort === "syllabus"
      ? [{ topic: { category: { order: dir } } }, { topic: { order: dir } }, { topicId: dir }, { stage: dir }, { position: dir }]
      : sort === "id"
        ? [{ id: dir }]
        : [{ difficulty: dir }, { id: "asc" }];
  const [total, questions] = await Promise.all([
    prisma.practiceQuestion.count({ where }),
    prisma.practiceQuestion.findMany({
      where,
      orderBy: order,
      skip: (page - 1) * size,
      take: size,
      select: {
        id: true, textTa: true, textEn: true, answer: true, difficulty: true, factCheck: true, type: true, stage: true,
        topic: { select: { id: true, nameEn: true } },
      },
    }),
  ]);
  res.json({ total, questions });
});

adminRouter.post("/practice/bulk", async (req, res) => {
  const body = z
    .discriminatedUnion("action", [
      z.object({ action: z.literal("delete"), ids: idList }),
      z.object({
        action: z.literal("change"),
        ids: idList,
        change: z
          .object({
            topicId: z.string().min(1).max(60),
            difficulty: z.enum(["EASY", "MEDIUM", "HARD"]),
            factCheck: z.string().trim().min(1).max(200),
          })
          .partial()
          .refine((c) => Object.keys(c).length > 0, "Choose what to change"),
      }),
    ])
    .parse(req.body);
  const count = await bank.changePractice(body.ids, body.action === "delete" ? null : body.change);
  await record(
    admin(res),
    "practice",
    body.action === "delete" ? `Deleted ${plural(count)}` : `Changed ${plural(count)}: ${Object.entries(body.change).map(([k, v]) => `${CHANGE_NAMES[k]} to ${v}`).join(", ")}`,
  );
  res.json({ count });
});
const CHANGE_NAMES: Record<string, string> = { topicId: "topic", difficulty: "difficulty", factCheck: "fact check", usage: "use in app" };

adminRouter.get("/practice/:id", async (req, res) => {
  const question = await prisma.practiceQuestion.findUnique({ where: { id: req.params.id } });
  if (!question) throw new HttpError(404, "Question not found");
  res.json(question);
});

adminRouter.post("/practice", async (req, res) => {
  const id = await bank.savePractice(null, practiceSchema.parse(req.body));
  await record(admin(res), "practice", `Added question ${id}`);
  res.status(201).json({ id });
});
adminRouter.put("/practice/:id", async (req, res) => {
  const id = await bank.savePractice(req.params.id, practiceSchema.parse(req.body));
  await record(admin(res), "practice", `Edited question ${id}`);
  res.json({ id });
});
adminRouter.delete("/practice/:id", async (req, res) => {
  await bank.deletePractice(req.params.id);
  await record(admin(res), "practice", `Deleted question ${req.params.id}`);
  res.status(204).end();
});

// ---- Previous-year questions ----

const paperQuery = z.object({
  ...paging,
  paper: z.string().optional(),
  usage: z.string().max(200).optional(),
  type: z.string().max(100).optional(),
  sort: z.enum(["paper", "id"]).default("paper"),
});

adminRouter.get("/paper-questions", async (req, res) => {
  const { paper, usage, type, search, sort, dir, page, size } = paperQuery.parse(req.query);
  const where: Prisma.PaperQuestionWhereInput = {
    ...(paper ? { paperId: paper } : {}),
    ...(usage ? { usage } : {}),
    ...(type ? { type } : {}),
    ...(search ? { OR: matching(search) } : {}),
  };
  const newest = dir === "asc" ? "desc" : "asc"; // The usual order starts with the latest paper.
  const [total, questions] = await Promise.all([
    prisma.paperQuestion.count({ where }),
    prisma.paperQuestion.findMany({
      where,
      orderBy: sort === "id" ? [{ id: dir }] : [{ paper: { year: newest } }, { paper: { subject: dir } }, { number: dir }],
      skip: (page - 1) * size,
      take: size,
      select: {
        id: true, number: true, textTa: true, textEn: true, accepted: true, usage: true, type: true,
        paper: { select: { id: true, year: true, subject: true } },
      },
    }),
  ]);
  res.json({ total, questions });
});

adminRouter.post("/paper-questions/bulk", async (req, res) => {
  const body = z
    .discriminatedUnion("action", [
      z.object({ action: z.literal("delete"), ids: idList }),
      z.object({ action: z.literal("change"), ids: idList, change: z.object({ usage: z.string().trim().min(1).max(200) }) }),
    ])
    .parse(req.body);
  const count = await bank.changePaperQuestions(body.ids, body.action === "delete" ? null : body.change);
  await record(
    admin(res),
    "papers",
    body.action === "delete" ? `Deleted ${plural(count)}` : `Changed ${plural(count)}: use in app to ${body.change.usage}`,
  );
  res.json({ count });
});

adminRouter.get("/paper-questions/:id", async (req, res) => {
  const question = await prisma.paperQuestion.findUnique({ where: { id: req.params.id } });
  if (!question) throw new HttpError(404, "Question not found");
  res.json(question);
});

adminRouter.post("/paper-questions", async (req, res) => {
  const id = await bank.savePaperQuestion(null, paperQuestionSchema.parse(req.body));
  await record(admin(res), "papers", `Added question ${id}`);
  res.status(201).json({ id });
});
adminRouter.put("/paper-questions/:id", async (req, res) => {
  const id = await bank.savePaperQuestion(req.params.id, paperQuestionSchema.parse(req.body));
  await record(admin(res), "papers", `Edited question ${id}`);
  res.json({ id });
});
adminRouter.delete("/paper-questions/:id", async (req, res) => {
  await bank.deletePaperQuestion(req.params.id);
  await record(admin(res), "papers", `Deleted question ${req.params.id}`);
  res.status(204).end();
});

// ---- Categories, topics and papers ----

const name = z.string().trim().min(1, "is empty").max(200);
const order = z.coerce.number("must be a number").int("must be a whole number").min(0).max(100_000);
const categorySchema = z.object({ subject: z.enum(SUBJECTS, "must be chosen from the list"), nameEn: name, nameTa: name, order });
const topicSchema = z.object({ categoryId: z.string().min(1, "is empty").max(200), nameEn: name, nameTa: name, order });
const topicCode = z.object({ id: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,29}$/, "must be like GRA-01") });
const paperSchema = z.object({
  year: z.coerce.number("must be a year").int().min(1990, "must be 1990 or later").max(2100),
  subject: z.string().trim().min(1, "is empty").max(100),
  examDate: z.string().trim().min(1, "is empty").max(40),
  finalKey: z.boolean(),
});

adminRouter.post("/categories", async (req, res) => {
  const data = categorySchema.parse(req.body);
  const id = await bank.saveCategory(null, data);
  await record(admin(res), "catalogue", `Added category ${data.nameEn}`);
  res.status(201).json({ id });
});
adminRouter.put("/categories/:id", async (req, res) => {
  const data = categorySchema.parse(req.body);
  const id = await bank.saveCategory(req.params.id, data);
  await record(admin(res), "catalogue", `Edited category ${data.nameEn}`);
  res.json({ id });
});
adminRouter.post("/topics", async (req, res) => {
  const data = topicSchema.parse(req.body);
  const id = await bank.saveTopic(null, topicCode.parse(req.body).id, data);
  await record(admin(res), "catalogue", `Added topic ${id} ${data.nameEn}`);
  res.status(201).json({ id });
});
adminRouter.put("/topics/:id", async (req, res) => {
  const data = topicSchema.parse(req.body);
  const id = await bank.saveTopic(req.params.id, req.params.id, data);
  await record(admin(res), "catalogue", `Edited topic ${id} ${data.nameEn}`);
  res.json({ id });
});
adminRouter.post("/papers", async (req, res) => {
  const data = paperSchema.parse(req.body);
  const id = await bank.savePaper(null, data);
  await record(admin(res), "catalogue", `Added paper ${data.year} ${data.subject}`);
  res.status(201).json({ id });
});
adminRouter.put("/papers/:id", async (req, res) => {
  const data = paperSchema.parse(req.body);
  const id = await bank.savePaper(req.params.id, data);
  await record(admin(res), "catalogue", `Edited paper ${data.year} ${data.subject}`);
  res.json({ id });
});
for (const [path, kind] of [["categories", "category"], ["topics", "topic"], ["papers", "paper"]] as const) {
  adminRouter.delete(`/${path}/:id`, async (req, res) => {
    const id = String(req.params.id);
    await bank.deleteEmpty(kind, id);
    await record(admin(res), "catalogue", `Deleted ${kind} ${id}`);
    res.status(204).end();
  });
}

// ---- Students ----

adminRouter.get("/students", async (req, res) => {
  const query = z
    .object({
      ...paging,
      dir: z.enum(["asc", "desc"]).default("desc"),
      status: z.enum(["verified", "unverified"]).optional(),
      method: z.enum(["google", "password"]).optional(),
      sort: z.enum(["createdAt", "name", "email"]).default("createdAt"),
    })
    .parse(req.query);
  res.json(await listStudents(query));
});
adminRouter.get("/students/:id", async (req, res) => {
  res.json(await getStudent(req.params.id));
});
adminRouter.post("/students/:id/sign-out", async (req, res) => {
  await signOutStudent(req.params.id);
  await record(admin(res), "students", `Signed out student ${req.params.id} on every device`);
  res.status(204).end();
});
adminRouter.delete("/students/:id", async (req, res) => {
  await deleteStudent(req.params.id);
  // By ID only: after a deletion, no name or email may stay behind.
  await record(admin(res), "students", `Deleted student ${req.params.id}`);
  res.status(204).end();
});

// ---- Admins and history ----

adminRouter.get("/admins", async (_req, res) => {
  res.json({ ownId: res.locals.admin.id, admins: await listAdmins() });
});
/** The new password is in the reply once, and nowhere else. */
adminRouter.post("/admins", async (req, res) => {
  const { username } = z
    .object({ username: z.string().trim().toLowerCase().regex(USERNAME, "needs 3 to 40 letters, numbers, dots, - or _") })
    .parse(req.body);
  const password = await addAdmin(username);
  await record(admin(res), "admins", `Added admin ${username}`);
  res.status(201).json({ username, password });
});
adminRouter.post("/admins/:id/reset-password", async (req, res) => {
  const { username } = await findOtherAdmin(req.params.id, res.locals.admin.id);
  const { password } = await setUpAdmin(username);
  await record(admin(res), "admins", `Set a new password for admin ${username}`);
  res.json({ username, password });
});
adminRouter.delete("/admins/:id", async (req, res) => {
  const { id, username } = await findOtherAdmin(req.params.id, res.locals.admin.id);
  await removeAdmin(id);
  await record(admin(res), "admins", `Removed admin ${username}`);
  res.status(204).end();
});

adminRouter.get("/activity", async (req, res) => {
  const { page, size, area, admin: by } = z
    .object({ page: paging.page, size: paging.size, area: z.string().max(40).optional(), admin: z.string().max(40).optional() })
    .parse(req.query);
  const where = { ...(area ? { area } : {}), ...(by ? { admin: by } : {}) };
  const [total, rows] = await Promise.all([
    prisma.adminActivity.count({ where }),
    prisma.adminActivity.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (page - 1) * size, take: size }),
  ]);
  res.json({ total, rows });
});

// ---- Excel ----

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
  const result = await bank.importWorkbook(req.body, options);
  if (result.applied) {
    const parts = ([["practice", result.practice], ["previous-year", result.papers]] as const).flatMap(([what, c]) =>
      c ? [`${what}: ${c.added} added, ${c.updated} updated, ${c.removed} deleted`] : [],
    );
    await record(admin(res), "import", `Imported an Excel file (${parts.join("; ")})`);
  }
  res.json(result);
});

// ---- Pricing, Razorpay Payments, Referrals & Leaderboard monitoring ----

adminRouter.get("/pricing", async (_req, res) => {
  const settings = await getPricingSettings();
  res.json({ ...settings, razorpayConfigured: isRazorpayConfigured() });
});

const pricingPatch = z.object({
  freeStageLimit: z.number().int().min(0).max(20).optional(),
  monthlyAmountPaise: z.number().int().min(100).max(1_000_000).optional(),
  annualAmountPaise: z.number().int().min(100).max(10_000_000).optional(),
  razorpayMonthlyPlanId: z.string().trim().max(120).nullable().optional(),
  razorpayAnnualPlanId: z.string().trim().max(120).nullable().optional(),
  referralBonusPaise: z.number().int().min(0).max(100_000).optional(),
  referralBonusDays: z.number().int().min(0).max(365).optional(),
  referralEnabled: z.boolean().optional(),
});

adminRouter.patch("/pricing", async (req, res) => {
  const data = pricingPatch.parse(req.body);
  const updated = await updatePricingSettings(data);
  await record(admin(res), "pricing", "Updated pricing and referral bonus settings");
  broadcastEvent("pricing:updated", {
    freeStageLimit: updated.freeStageLimit,
    monthlyAmountPaise: updated.monthlyAmountPaise,
    annualAmountPaise: updated.annualAmountPaise,
    referralBonusPaise: updated.referralBonusPaise,
    referralBonusDays: updated.referralBonusDays,
    referralEnabled: updated.referralEnabled,
  });
  res.json({ ...updated, razorpayConfigured: isRazorpayConfigured() });
});

adminRouter.get("/payments", async (req, res) => {
  const { page, size, status } = z
    .object({
      page: z.coerce.number().int().min(1).max(100_000).default(1),
      size: z.coerce.number().int().min(1).max(100).default(25),
      status: z.enum(["CREATED", "CAPTURED", "FAILED", "REFUNDED"]).optional(),
    })
    .parse(req.query);

  const where = status ? { status } : {};
  const [total, rows, capturedAgg, failedCount, activeSubs, autopaySubs, premiumUsers, subscriptions] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * size,
      take: size,
      include: {
        user: { select: { id: true, name: true, email: true } },
        subscription: { select: { razorpaySubscriptionId: true } },
      },
    }),
    prisma.payment.aggregate({
      where: { status: "CAPTURED" },
      _sum: { amountPaise: true, walletUsedPaise: true },
      _count: true,
    }),
    prisma.payment.count({ where: { status: "FAILED" } }),
    prisma.subscription.count({ where: { status: "ACTIVE" } }),
    prisma.subscription.count({ where: { status: "ACTIVE", razorpaySubscriptionId: { not: null } } }),
    prisma.user.count({ where: { isPremium: true } }),
    prisma.subscription.findMany({
      orderBy: { updatedAt: "desc" },
      take: 50,
      include: { user: { select: { id: true, name: true, email: true } } },
    }),
  ]);

  res.json({
    razorpayConfigured: isRazorpayConfigured(),
    summary: {
      totalRevenuePaise: capturedAgg._sum.amountPaise ?? 0,
      totalWalletUsedPaise: capturedAgg._sum.walletUsedPaise ?? 0,
      capturedCount: capturedAgg._count,
      failedCount,
      activeSubscriptions: activeSubs,
      activeAutopayCount: autopaySubs,
      premiumUsers,
    },
    total,
    rows,
    subscriptions,
  });
});

adminRouter.get("/referrals", async (req, res) => {
  const { page, size } = z
    .object({
      page: z.coerce.number().int().min(1).max(100_000).default(1),
      size: z.coerce.number().int().min(1).max(100).default(25),
    })
    .parse(req.query);

  const [total, rows, totals] = await Promise.all([
    prisma.referralReward.count(),
    prisma.referralReward.findMany({
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * size,
      take: size,
      include: {
        referrer: { select: { id: true, name: true, email: true, referralCode: true } },
        referee: { select: { id: true, name: true, email: true } },
      },
    }),
    prisma.referralReward.aggregate({
      where: { status: "CREDITED" },
      _sum: { bonusPaise: true, bonusDays: true },
      _count: true,
    }),
  ]);

  res.json({
    summary: {
      totalReferrals: totals._count,
      // Both referrer and referee receive the bonus.
      totalCreditsIssuedPaise: (totals._sum.bonusPaise ?? 0) * 2,
      totalBonusDaysIssued: (totals._sum.bonusDays ?? 0) * 2,
    },
    total,
    rows,
  });
});

adminRouter.get("/leaderboard", async (req, res) => {
  const { limit, period } = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      period: z.enum(["all", "week", "month"]).default("all"),
    })
    .parse(req.query);
  res.json(await getLeaderboard(null, limit, period));
});

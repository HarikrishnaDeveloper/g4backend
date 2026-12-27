import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";

export const papersRouter = Router();

papersRouter.get("/", async (_req, res) => {
  const papers = await prisma.paper.findMany({
    where: { questions: { some: {} } },
    orderBy: [{ year: "desc" }, { subject: "asc" }],
    include: { _count: { select: { questions: true } } },
  });
  res.json(papers.map(({ _count, ...paper }) => ({ ...paper, questionCount: _count.questions })));
});

papersRouter.get("/:id", async (req, res) => {
  const paper = await prisma.paper.findUnique({
    where: { id: req.params.id },
    include: { questions: { orderBy: { number: "asc" }, omit: { paperId: true } } },
  });
  if (!paper) throw new HttpError(404, "Paper not found");
  res.json({ ...paper, questionCount: paper.questions.length });
});

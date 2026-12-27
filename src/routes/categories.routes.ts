import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";

const topicSelect = {
  id: true,
  nameEn: true,
  nameTa: true,
  stageCount: true,
  _count: { select: { questions: true } },
} as const;

type TopicRow = {
  id: string;
  nameEn: string;
  nameTa: string;
  stageCount: number;
  _count: { questions: number };
};

const toTopic = ({ _count, ...topic }: TopicRow) => ({ ...topic, questionCount: _count.questions });

export const categoriesRouter = Router();

/** Every syllabus unit with its topics. Small enough to load in one go. */
categoriesRouter.get("/", async (_req, res) => {
  const categories = await prisma.category.findMany({
    orderBy: { order: "asc" },
    include: { topics: { where: { stageCount: { gt: 0 } }, orderBy: { order: "asc" }, select: topicSelect } },
  });
  // An admin can delete the last question of a topic; the app has nothing to show for it.
  res.json(categories.filter((c) => c.topics.length > 0).map((c) => ({ ...c, topics: c.topics.map(toTopic) })));
});

export const topicsRouter = Router();

topicsRouter.get("/:id/stages/:stage", async (req, res) => {
  const { id, stage } = z
    .object({ id: z.string(), stage: z.coerce.number().int().positive().max(10_000) })
    .parse(req.params);
  const topic = await prisma.topic.findUnique({
    where: { id },
    include: {
      category: { select: { id: true, nameEn: true, nameTa: true } },
      questions: {
        where: { stage },
        orderBy: { position: "asc" },
        omit: { topicId: true, stage: true, position: true },
      },
    },
  });
  if (!topic || topic.questions.length === 0) throw new HttpError(404, "Stage not found");
  res.json({ ...topic, stage });
});

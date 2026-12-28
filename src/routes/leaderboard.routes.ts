import { Router } from "express";
import { z } from "zod";
import { broadcastEvent } from "../lib/ws.js";
import { requireAuth } from "../middleware/auth.js";
import { scoreLimit } from "../middleware/rate-limit.js";
import { getLeaderboard, recordScore } from "../services/leaderboard.service.js";
import { verifyAccessToken } from "../services/session.service.js";

export const leaderboardRouter = Router();

leaderboardRouter.get("/", async (req, res) => {
  // Auth is optional so even signed-out students can preview the leaderboard.
  let userId: string | null = null;
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (token) {
    try {
      userId = await verifyAccessToken(token);
    } catch {
      userId = null;
    }
  }
  const { limit, period } = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      period: z.enum(["all", "week", "month"]).default("all"),
    })
    .parse(req.query);
  res.json(await getLeaderboard(userId, limit, period));
});

const scoreBody = z.object({
  paperId: z.string().min(1).max(120),
  correct: z.number().int().min(0).max(1000),
  total: z.number().int().min(1).max(1000),
  mode: z.enum(["exam", "practice"]).default("exam"),
  totalStars: z.number().int().min(0).max(100000).optional(),
  streakDays: z.number().int().min(0).max(10000).optional(),
});

leaderboardRouter.post("/score", requireAuth, scoreLimit, async (req, res) => {
  const body = scoreBody.parse(req.body);
  const result = await recordScore({ userId: res.locals.userId, ...body });
  broadcastEvent("leaderboard:updated", { paperId: body.paperId });
  res.json(result);
});

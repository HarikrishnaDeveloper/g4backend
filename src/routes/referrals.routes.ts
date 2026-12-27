import { Router } from "express";
import { z } from "zod";
import { sendToAdmins, sendToUser } from "../lib/ws.js";
import { requireAuth } from "../middleware/auth.js";
import { referralLimit } from "../middleware/rate-limit.js";
import { applyReferralCode, getReferralSummary } from "../services/referral.service.js";

export const referralsRouter = Router();

referralsRouter.get("/", requireAuth, async (_req, res) => {
  res.json(await getReferralSummary(res.locals.userId));
});

referralsRouter.post("/apply", requireAuth, referralLimit, async (req, res) => {
  const { code } = z.object({ code: z.string().trim().min(4).max(32) }).parse(req.body);
  const summary = await applyReferralCode(res.locals.userId, code);
  sendToUser(res.locals.userId, "referral:credited", {
    walletPaise: summary.walletPaise,
    bonusDays: summary.bonusDays,
  });
  sendToAdmins("referral:credited", { code: code.toUpperCase() });
  res.json(summary);
});

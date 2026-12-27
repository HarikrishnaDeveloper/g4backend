import { Router } from "express";
import { authRouter } from "./auth.routes.js";
import { categoriesRouter, topicsRouter } from "./categories.routes.js";
import { healthRouter } from "./health.routes.js";
import { leaderboardRouter } from "./leaderboard.routes.js";
import { papersRouter } from "./papers.routes.js";
import { paymentsRouter, razorpayWebhookHandler } from "./payments.routes.js";
import { referralsRouter } from "./referrals.routes.js";

export const apiRouter = Router();

apiRouter.use("/health", healthRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/categories", categoriesRouter);
apiRouter.use("/topics", topicsRouter);
apiRouter.use("/papers", papersRouter);
apiRouter.use("/leaderboard", leaderboardRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.post("/webhooks/razorpay", razorpayWebhookHandler);
apiRouter.use("/referrals", referralsRouter);

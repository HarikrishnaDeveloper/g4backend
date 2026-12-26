import { Router } from "express";
import { authRouter } from "./auth.routes.js";
import { categoriesRouter, topicsRouter } from "./categories.routes.js";
import { healthRouter } from "./health.routes.js";
import { papersRouter } from "./papers.routes.js";

export const apiRouter = Router();

apiRouter.use("/health", healthRouter);
apiRouter.use("/auth", authRouter);
apiRouter.use("/categories", categoriesRouter);
apiRouter.use("/topics", topicsRouter);
apiRouter.use("/papers", papersRouter);

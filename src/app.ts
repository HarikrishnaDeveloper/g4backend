import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env } from "./config/env.js";
import { errorHandler, notFound } from "./middleware/error.js";
import { accountPagesRouter } from "./routes/account-pages.routes.js";
import { adminRouter } from "./routes/admin.routes.js";
import { apiRouter } from "./routes/index.js";

export const app = express();

// How many proxies to trust for the caller's address, which rate limits depend on
app.set("trust proxy", env.TRUST_PROXY);

app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGINS }));
app.use("/api/admin", adminRouter); // before the parser below, which has a lower size limit
app.use(express.json());

app.use("/api", apiRouter);
app.use(accountPagesRouter);

app.use(notFound);
app.use(errorHandler);

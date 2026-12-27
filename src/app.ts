import crypto from "node:crypto";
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
app.disable("x-powered-by");

// Attach a correlation ID to every request for log tracing and support.
app.use((req, res, next) => {
  const incoming = req.headers["x-request-id"];
  const requestId = typeof incoming === "string" && incoming.length > 0 && incoming.length <= 64 ? incoming : crypto.randomUUID();
  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});

app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGINS }));
app.use("/api/admin", adminRouter); // before the parser below, which has a lower size limit

// Capture exact raw bytes so Razorpay webhook HMAC signatures verify reliably.
app.use(
  express.json({
    limit: "100kb",
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }),
);

app.use("/api", apiRouter);
app.use(accountPagesRouter);

app.use(notFound);
app.use(errorHandler);

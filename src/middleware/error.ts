import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { Prisma } from "../generated/prisma/client.js";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Lets the app tell apart errors that share a status. */
    public readonly code?: string,
  ) {
    super(message);
  }
}

export const notFound: RequestHandler = (req, _res, next) => {
  next(new HttpError(404, `Route not found: ${req.method} ${req.path}`, "NOT_FOUND"));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const requestId = typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;

  if (err instanceof ZodError) {
    res.status(400).json({ error: "Validation failed", code: "VALIDATION_ERROR", issues: err.issues, requestId });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") {
      res.status(409).json({ error: "A record with this value already exists", code: "CONFLICT", requestId });
      return;
    }
    if (err.code === "P2025") {
      res.status(404).json({ error: "Record not found", code: "NOT_FOUND", requestId });
      return;
    }
    if (err.code === "P2003") {
      res.status(400).json({ error: "Referenced record does not exist", code: "INVALID_REFERENCE", requestId });
      return;
    }
  }

  // HttpError, plus errors raised by Express itself (e.g. malformed JSON)
  const status = typeof err?.status === "number" ? err.status : 500;
  if (status >= 500) {
    console.error(
      JSON.stringify({
        level: "error",
        ts: new Date().toISOString(),
        requestId,
        method: req.method,
        path: req.path,
        status,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      }),
    );
  }

  res.status(status).json({
    error: status >= 500 ? "Internal server error" : err.message,
    ...(err instanceof HttpError && err.code ? { code: err.code } : {}),
    ...(requestId ? { requestId } : {}),
  });
};

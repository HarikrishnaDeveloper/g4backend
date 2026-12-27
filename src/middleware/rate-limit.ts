import { ipKeyGenerator, rateLimit, type Options } from "express-rate-limit";
import type { Request } from "express";
import { HttpError } from "./error.js";

const MINUTE = 60 * 1000;

// Counts are per server process. The hourly limit on emailed links is also
// enforced in the database (email-link.service.ts).
const limit = (options: Partial<Options>) =>
  rateLimit({
    standardHeaders: "draft-8",
    legacyHeaders: false,
    ...options,
    handler: (_req, _res, next) => next(new HttpError(429, "Too many attempts, please try again later", "RATE_LIMITED")),
  });

const emailOf = (req: Request) => String(req.body?.email ?? "").trim().toLowerCase().slice(0, 254);

// Per-address limits are generous because many students can share one mobile network address.
/** Registration, resend and forgot-password: 60 an hour per address, 5 an hour per email across all three. */
export const emailLimits = [
  limit({ windowMs: 60 * MINUTE, limit: 60 }),
  limit({ windowMs: 60 * MINUTE, limit: 5, keyGenerator: emailOf, skip: (req) => !emailOf(req) }),
];

/** Failed sign-ins in 15 minutes: 100 per address, 10 per email from one address. */
export const loginLimits = [
  limit({ windowMs: 15 * MINUTE, limit: 100, skipSuccessfulRequests: true }),
  limit({
    windowMs: 15 * MINUTE,
    limit: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? "")} ${emailOf(req)}`,
  }),
];

export const linkLimit = limit({ windowMs: 15 * MINUTE, limit: 100 });

export const paymentLimit = limit({ windowMs: 15 * MINUTE, limit: 30 });
export const referralLimit = limit({ windowMs: 15 * MINUTE, limit: 20 });
export const scoreLimit = limit({ windowMs: 5 * MINUTE, limit: 30 });

/** Failed admin sign-ins in 15 minutes: 10 per username from one address. The panel's own server is one address. */
export const adminLoginLimit = limit({
  windowMs: 15 * MINUTE,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip ?? "")} ${String(req.body?.username ?? "").trim().toLowerCase().slice(0, 40)}`,
});

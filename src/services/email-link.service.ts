import { createHash, randomBytes } from "node:crypto";
import { env } from "../config/env.js";
import type { EmailTokenPurpose, Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";

export const LINK_MINUTES = 30;
// Kept in the database, so restarting the server does not reset it.
const MAX_LINKS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

const PAGES: Record<EmailTokenPurpose, string> = {
  VERIFY_EMAIL: "/verify-email",
  RESET_PASSWORD: "/reset-password",
};

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Creates a single-use link and cancels earlier ones of the same kind.
 * Returns null when this account has had too many in the last hour.
 */
export async function createEmailLink(userId: string, purpose: EmailTokenPurpose): Promise<string | null> {
  const now = Date.now();
  const recent = await prisma.emailToken.count({
    where: { userId, purpose, createdAt: { gt: new Date(now - HOUR_MS) } },
  });
  if (recent >= MAX_LINKS_PER_HOUR) return null;

  const token = randomBytes(32).toString("base64url");
  await prisma.$transaction([
    prisma.emailToken.deleteMany({ where: { userId, createdAt: { lt: new Date(now - 24 * HOUR_MS) } } }),
    prisma.emailToken.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date() } }),
    prisma.emailToken.create({
      data: { userId, purpose, tokenHash: hash(token), expiresAt: new Date(now + LINK_MINUTES * 60 * 1000) },
    }),
  ]);
  // After "#" the browser keeps the token to itself, so it never reaches server or proxy logs.
  return `${env.PUBLIC_URL}${PAGES[purpose]}#token=${token}`;
}

/** Uses up a token and returns its user ID. Of two simultaneous attempts, only one succeeds. */
export async function consumeEmailToken(db: Prisma.TransactionClient, token: string, purpose: EmailTokenPurpose) {
  const tokenHash = hash(token);
  const { count } = await db.emailToken.updateMany({
    where: { tokenHash, purpose, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  // One message for every case, so it says nothing about which tokens exist.
  if (count !== 1) throw new HttpError(400, "This link is invalid or has expired", "INVALID_LINK");
  const { userId } = await db.emailToken.findUniqueOrThrow({ where: { tokenHash } });
  return userId;
}

export const cancelEmailLinks = (db: Prisma.TransactionClient, userId: string) =>
  db.emailToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });

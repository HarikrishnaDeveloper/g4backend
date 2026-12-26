import { createHash, randomBytes, randomUUID } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";

const ACCESS_SECONDS = 15 * 60;
const REFRESH_MS = 60 * 24 * 60 * 60 * 1000;
// A phone can lose the reply to a refresh and send the same token again. Within
// this window that is treated as a retry; after it, as a stolen token.
const RETRY_MS = 60 * 1000;

const ISSUER = "radience-group4-api";
const AUDIENCE = "radience-group4-app";
const secret = new TextEncoder().encode(env.JWT_SECRET);

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export type Tokens = { accessToken: string; expiresIn: number; refreshToken: string };

async function issue(userId: string, familyId: string): Promise<Tokens> {
  const refreshToken = randomBytes(32).toString("base64url");
  await prisma.refreshToken.create({
    data: { tokenHash: hash(refreshToken), familyId, userId, expiresAt: new Date(Date.now() + REFRESH_MS) },
  });
  const accessToken = await new SignJWT()
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_SECONDS}s`)
    .sign(secret);
  return { accessToken, expiresIn: ACCESS_SECONDS, refreshToken };
}

export const startSession = (userId: string) => issue(userId, randomUUID());

const revokeFamily = (familyId: string) =>
  prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });

/** Swaps a refresh token for a new pair. Each token is meant to be used once. */
export async function refreshSession(refreshToken: string): Promise<Tokens> {
  const signInAgain = new HttpError(401, "Session expired, please sign in again");
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hash(refreshToken) } });
  if (!row || row.revokedAt || row.expiresAt <= new Date()) throw signInAgain;

  if (row.usedAt && Date.now() - row.usedAt.getTime() > RETRY_MS) {
    await revokeFamily(row.familyId);
    throw signInAgain;
  }
  await prisma.refreshToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  return issue(row.userId, row.familyId);
}

/** Signs out the device that holds this token. Unknown tokens are ignored. */
export async function endSession(refreshToken: string) {
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hash(refreshToken) } });
  if (row) await revokeFamily(row.familyId);
}

/** Returns the user ID inside a valid access token. */
export async function verifyAccessToken(token: string): Promise<string> {
  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
      requiredClaims: ["exp", "sub"],
    });
    return payload.sub!;
  } catch {
    throw new HttpError(401, "Invalid or expired access token");
  }
}

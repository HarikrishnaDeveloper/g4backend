import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";
import { checkPassword, hashPassword } from "./password.service.js";

const SESSION_MS = 12 * 60 * 60 * 1000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function adminLogin(username: string, password: string) {
  const admin = await prisma.admin.findUnique({ where: { username } });
  const correct = await checkPassword(password, admin?.passwordHash);
  if (!admin || !correct) throw new HttpError(401, "Incorrect username or password", "INVALID_LOGIN");
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_MS);
  await prisma.adminSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.adminSession.create({ data: { tokenHash: hash(token), adminId: admin.id, expiresAt } });
  await prisma.admin.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
  return { token, expiresAt, username };
}

export async function findAdmin(token: string) {
  const session = await prisma.adminSession.findUnique({ where: { tokenHash: hash(token) }, include: { admin: true } });
  if (!session || session.expiresAt <= new Date()) throw new HttpError(401, "Sign in again", "SIGNED_OUT");
  return session.admin;
}

export const adminLogout = (token: string) => prisma.adminSession.deleteMany({ where: { tokenHash: hash(token) } });

/** Also signs out every other browser this admin is using. */
export async function changeAdminPassword(adminId: string, token: string, current: string, next: string) {
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: adminId } });
  if (!(await checkPassword(current, admin.passwordHash))) throw new HttpError(400, "The current password is not correct");
  const passwordHash = await hashPassword(next);
  await prisma.$transaction([
    prisma.admin.update({ where: { id: adminId }, data: { passwordHash } }),
    prisma.adminSession.deleteMany({ where: { adminId, tokenHash: { not: hash(token) } } }),
  ]);
}

/** Creates the admin, or gives an existing one a new password and signs them out everywhere. */
export async function setUpAdmin(username: string): Promise<{ password: string; isNew: boolean }> {
  const password = randomBytes(12).toString("base64url");
  const passwordHash = await hashPassword(password);
  const old = await prisma.admin.findUnique({ where: { username } });
  if (old) {
    await prisma.$transaction([
      prisma.admin.update({ where: { id: old.id }, data: { passwordHash } }),
      prisma.adminSession.deleteMany({ where: { adminId: old.id } }),
    ]);
  } else {
    await prisma.admin.create({ data: { username, passwordHash } });
  }
  return { password, isNew: !old };
}

export const listAdmins = () =>
  prisma.admin.findMany({
    orderBy: { username: "asc" },
    select: { id: true, username: true, createdAt: true, lastLoginAt: true },
  });

export async function addAdmin(username: string) {
  if (await prisma.admin.findUnique({ where: { username } })) throw new HttpError(409, "This username is already taken");
  return (await setUpAdmin(username)).password;
}

/** Your own account is refused, so there is always at least one admin left. */
export async function findOtherAdmin(id: string, ownId: string) {
  if (id === ownId) throw new HttpError(400, "You cannot do this to your own account");
  const admin = await prisma.admin.findUnique({ where: { id } });
  if (!admin) throw new HttpError(404, "Admin not found");
  return admin;
}

export const removeAdmin = (id: string) => prisma.admin.delete({ where: { id } });

export const USERNAME = /^[a-z0-9._-]{3,40}$/;

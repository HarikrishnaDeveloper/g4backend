import { Router } from "express";
import { z } from "zod";
import { Prisma, type User } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../middleware/auth.js";
import { HttpError } from "../middleware/error.js";
import { emailLimits, linkLimit, loginLimits } from "../middleware/rate-limit.js";
import * as account from "../services/account.service.js";
import { cancelEmailLinks } from "../services/email-link.service.js";
import { type FirebaseUser, verifyFirebaseToken } from "../services/firebase.service.js";
import { endSession, refreshSession, startSession } from "../services/session.service.js";

export const authRouter = Router();

const firebaseBody = z.object({ idToken: z.string().min(1).max(8192) });
const refreshBody = z.object({ refreshToken: z.string().min(1).max(256) });

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const password = z.string().min(8).max(128);
const token = z.string().min(1).max(256);
const emailBody = z.object({ email });
const registerBody = z.object({ email, password, name: z.string().trim().min(1).max(100) });
const loginBody = z.object({ email, password: z.string().min(1).max(128) });
const verifyBody = z.object({ token });
const resetBody = z.object({ token, password });

const publicUser = ({ id, email, name, photoUrl }: User) => ({ id, email, name, photoUrl });

/**
 * Finds the student by Firebase ID, then by email, or creates them. The email is
 * always proven here: verifyFirebaseToken rejects tokens without email_verified.
 */
async function findOrCreateUser({ uid, email, name, photoUrl }: FirebaseUser) {
  const known = await prisma.user.findUnique({ where: { firebaseUid: uid } });
  if (known) {
    // A changed Google address is skipped if another account already uses it.
    const taken = email !== known.email && (await prisma.user.findUnique({ where: { email } }));
    const user = await prisma.user.update({
      where: { id: known.id },
      data: { email: taken ? known.email : email, name, photoUrl, emailVerifiedAt: known.emailVerifiedAt ?? new Date() },
    });
    return { user, isNewUser: false };
  }
  const sameEmail = await prisma.user.findUnique({ where: { email } });
  if (sameEmail) {
    const linked = { firebaseUid: uid, photoUrl };
    if (sameEmail.emailVerifiedAt) {
      const user = await prisma.user.update({
        where: { id: sameEmail.id },
        data: { ...linked, name: sameEmail.name ?? name },
      });
      return { user, isNewUser: false };
    }
    // Nobody proved they own this address when the password was set, so it may
    // be a stranger's. The real owner is here now: drop it and any open links.
    const user = await prisma.$transaction(async (db) => {
      await cancelEmailLinks(db, sameEmail.id);
      return db.user.update({
        where: { id: sameEmail.id },
        data: { ...linked, name, passwordHash: null, emailVerifiedAt: new Date() },
      });
    });
    return { user, isNewUser: false };
  }
  const user = await prisma.user.create({ data: { firebaseUid: uid, email, name, photoUrl, emailVerifiedAt: new Date() } });
  return { user, isNewUser: true };
}

const isDuplicate = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

authRouter.post("/firebase", async (req, res) => {
  const { idToken } = firebaseBody.parse(req.body);
  const firebaseUser = await verifyFirebaseToken(idToken);
  const { user, isNewUser } = await findOrCreateUser(firebaseUser).catch((error) => {
    // Two first sign-ins at once: the other one created the row, so look again.
    if (isDuplicate(error)) return findOrCreateUser(firebaseUser);
    throw error;
  });
  res.json({ ...(await startSession(user.id)), user: publicUser(user), isNewUser });
});

// These three answer the same way whether or not the email has an account.
const CHECK_EMAIL = { message: "If the address is right, an email is on its way" };

authRouter.post("/register", ...emailLimits, async (req, res) => {
  const body = registerBody.parse(req.body);
  await account.register(body.email, body.password, body.name);
  res.status(202).json(CHECK_EMAIL);
});

authRouter.post("/resend-verification", ...emailLimits, (req, res) => {
  account.resendVerification(emailBody.parse(req.body).email);
  res.status(202).json(CHECK_EMAIL);
});

authRouter.post("/forgot-password", ...emailLimits, (req, res) => {
  account.requestPasswordReset(emailBody.parse(req.body).email);
  res.status(202).json(CHECK_EMAIL);
});

authRouter.post("/verify-email", linkLimit, async (req, res) => {
  await account.verifyEmail(verifyBody.parse(req.body).token);
  res.status(204).end();
});

authRouter.post("/reset-password", linkLimit, async (req, res) => {
  const body = resetBody.parse(req.body);
  await account.resetPassword(body.token, body.password);
  res.status(204).end();
});

authRouter.post("/login", ...loginLimits, async (req, res) => {
  const body = loginBody.parse(req.body);
  const user = await account.checkLogin(body.email, body.password);
  res.json({ ...(await startSession(user.id)), user: publicUser(user) });
});

authRouter.post("/refresh", async (req, res) => {
  const { refreshToken } = refreshBody.parse(req.body);
  res.json(await refreshSession(refreshToken));
});

authRouter.post("/logout", async (req, res) => {
  const { refreshToken } = refreshBody.parse(req.body);
  await endSession(refreshToken);
  res.status(204).end();
});

authRouter.get("/me", requireAuth, async (_req, res) => {
  const user = await prisma.user.findUnique({ where: { id: res.locals.userId } });
  if (!user) throw new HttpError(401, "Account no longer exists");
  res.json(publicUser(user));
});

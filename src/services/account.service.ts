import type { User } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";
import { accountExistsEmail, passwordChangedEmail, resetEmail, verificationEmail } from "./account-emails.js";
import { sendEmail, type EmailMessage } from "./email.service.js";
import { cancelEmailLinks, consumeEmailToken, createEmailLink } from "./email-link.service.js";
import { checkPassword, hashPassword } from "./password.service.js";

// Work that must not change or delay the response, because a difference would
// reveal which emails have accounts. Only the error's own text is logged: never
// the message, which contains the link.
function inBackground(what: string, work: Promise<unknown>) {
  work.catch((error) => console.error(`${what} failed:`, error instanceof Error ? error.message : "unknown error"));
}

const send = (to: string, message: Omit<EmailMessage, "to">) => sendEmail({ to, ...message });

async function sendVerification(user: User) {
  const link = await createEmailLink(user.id, "VERIFY_EMAIL");
  if (link) await send(user.email, verificationEmail(link));
}

/** Creates an unverified account. The caller answers the same way whether or not the email was taken. */
export async function register(email: string, password: string, name: string) {
  const passwordHash = await hashPassword(password);
  // A repeat registration replaces an unconfirmed one, and cancels its link.
  const { count } = await prisma.user.updateMany({
    where: { email, emailVerifiedAt: null },
    data: { passwordHash, name },
  });
  if (count === 0) await prisma.user.createMany({ data: { email, passwordHash, name }, skipDuplicates: true });

  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  inBackground("Registration email", user.emailVerifiedAt ? send(email, accountExistsEmail()) : sendVerification(user));
}

export function resendVerification(email: string) {
  const work = async () => {
    const user = await prisma.user.findUnique({ where: { email } });
    if (user && !user.emailVerifiedAt) await sendVerification(user);
  };
  inBackground("Verification email", work());
}

export async function verifyEmail(token: string) {
  await prisma.$transaction(async (db) => {
    const id = await consumeEmailToken(db, token, "VERIFY_EMAIL");
    await db.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  });
}

export async function checkLogin(email: string, password: string): Promise<User> {
  const user = await prisma.user.findUnique({ where: { email } });
  const correct = await checkPassword(password, user?.passwordHash);
  if (!user || !correct) throw new HttpError(401, "Incorrect email or password", "INVALID_LOGIN");
  if (!user.emailVerifiedAt) throw new HttpError(403, "Confirm your email before signing in", "EMAIL_NOT_VERIFIED");
  return user;
}

export function requestPasswordReset(email: string) {
  const work = async () => {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) return;
    const link = await createEmailLink(user.id, "RESET_PASSWORD");
    if (link) await send(email, resetEmail(link));
  };
  inBackground("Password reset email", work());
}

/** Sets a new password and signs the student out everywhere. */
export async function resetPassword(token: string, password: string) {
  const passwordHash = await hashPassword(password);
  const user = await prisma.$transaction(async (db) => {
    const id = await consumeEmailToken(db, token, "RESET_PASSWORD");
    await cancelEmailLinks(db, id);
    await db.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    const { emailVerifiedAt } = await db.user.findUniqueOrThrow({ where: { id } });
    // Using the emailed link also proves the address belongs to them.
    return db.user.update({ where: { id }, data: { passwordHash, emailVerifiedAt: emailVerifiedAt ?? new Date() } });
  });
  inBackground("Password changed email", send(user.email, passwordChangedEmail()));
}

// Email and password accounts, against the database in .env. Emails are
// captured, not sent. Needs `npm run db:up`. Removes the users it makes.
import "./setup.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, mock, test } from "node:test";
import { app } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { transport } from "../src/services/email.service.js";

const run = randomUUID();
const emailFor = (name: string) => `${name}-${run}@example.test`;
const PASSWORD = "correct horse 4";

type Mail = { to: string; subject: string; text: string; html: string };
const outbox: Mail[] = [];
let smtpDown = false;
mock.method(transport, "sendMail", async (mail: Mail) => {
  outbox.push(mail);
  if (smtpDown) throw new Error("Connection refused");
  return { response: "250 Ok" };
});

const logged: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  mock.method(console, level, (...args: unknown[]) => void logged.push(args.map(String).join(" ")));
}

const server = app.listen(0);
let origin = "";
before(async () => {
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  outbox.length = 0;
  smtpDown = false;
});
after(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${run}@example.test` } } });
  await prisma.$disconnect();
  server.closeAllConnections();
  server.close();
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${origin}/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
/** Emails go out after the response, so wait for the next one. */
async function nextMail(to: string): Promise<Mail> {
  for (let i = 0; i < 100; i++) {
    const at = outbox.findIndex((m) => m.to === to);
    if (at >= 0) return outbox.splice(at, 1)[0]!;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`No email to ${to}`);
}
const seenTokens: string[] = [];
function tokenIn(mail: Mail) {
  const token = /#token=([\w-]{43})/.exec(mail.text)?.[1];
  assert.ok(token, "email has no link");
  assert.ok(mail.html.includes(token));
  seenTokens.push(token);
  return token;
}

const register = (name: string, password = PASSWORD) => post("/register", { email: emailFor(name), password, name });
const login = (name: string, password = PASSWORD) => post("/login", { email: emailFor(name), password });
const userFor = (name: string) => prisma.user.findUniqueOrThrow({ where: { email: emailFor(name) } });
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const expire = (token: string) =>
  prisma.emailToken.update({ where: { tokenHash: hash(token) }, data: { expiresAt: new Date(Date.now() - 1000) } });
async function verified(name: string) {
  await register(name);
  const token = tokenIn(await nextMail(emailFor(name)));
  assert.equal((await post("/verify-email", { token })).status, 204);
  return token;
}

test("valid token: register, blocked until verified, then sign in", async () => {
  assert.equal((await register("valid")).status, 202);
  assert.equal((await userFor("valid")).emailVerifiedAt, null);

  const early = await login("valid");
  assert.equal(early.status, 403);
  assert.equal(early.body.code, "EMAIL_NOT_VERIFIED");
  assert.equal(early.body.accessToken, undefined);

  const mail = await nextMail(emailFor("valid"));
  assert.match(mail.subject, /Confirm your email/);
  assert.match(mail.text, /http:\/\/localhost:4000\/verify-email#token=/);
  assert.equal((await post("/verify-email", { token: tokenIn(mail) })).status, 204);

  const session = await login("valid");
  assert.equal(session.status, 200);
  assert.equal(session.body.user.email, emailFor("valid"));
  assert.equal(session.body.user.passwordHash, undefined);
  const me = await fetch(`${origin}/api/auth/me`, { headers: { Authorization: `Bearer ${session.body.accessToken}` } });
  assert.equal(me.status, 200);
  assert.equal((await post("/refresh", { refreshToken: session.body.refreshToken })).status, 200);
});

test("only hashes of the token and password are stored, and links last 30 minutes", async () => {
  await register("stored");
  const token = tokenIn(await nextMail(emailFor("stored")));
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: emailFor("stored") },
    include: { emailTokens: true },
  });
  assert.ok(!JSON.stringify(user).includes(token));
  assert.ok(!JSON.stringify(user).includes(PASSWORD));
  const [row] = user.emailTokens;
  assert.equal(row!.tokenHash, hash(token));
  const minutes = (row!.expiresAt.getTime() - Date.now()) / 60_000;
  assert.ok(minutes > 29 && minutes <= 30, `${minutes} minutes`);
});

test("expired token is rejected", async () => {
  await register("expired");
  const token = tokenIn(await nextMail(emailFor("expired")));
  await expire(token);
  const res = await post("/verify-email", { token });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "INVALID_LINK");
  assert.equal((await login("expired")).status, 403);
});

test("reused token is rejected, and simultaneous uses succeed once", async () => {
  assert.equal((await post("/verify-email", { token: await verified("reused") })).status, 400);

  await register("race");
  const token = tokenIn(await nextMail(emailFor("race")));
  const results = await Promise.all(Array.from({ length: 5 }, () => post("/verify-email", { token })));
  assert.deepEqual(results.map((r) => r.status).sort(), [204, 400, 400, 400, 400]);
});

test("invalid tokens are rejected, including one meant for something else", async () => {
  assert.equal((await post("/verify-email", { token: "nonsense" })).status, 400);
  assert.equal((await post("/verify-email", {})).status, 400);
  await register("purpose");
  const verifyToken = tokenIn(await nextMail(emailFor("purpose")));
  assert.equal((await post("/reset-password", { token: verifyToken, password: "another pass 5" })).status, 400);
  await post("/forgot-password", { email: emailFor("purpose") });
  const resetToken = tokenIn(await nextMail(emailFor("purpose")));
  assert.equal((await post("/verify-email", { token: resetToken })).status, 400);
});

test("resend sends a new link, cancels the old one, and is limited to 5 emails an hour", async () => {
  await register("resend");
  const first = tokenIn(await nextMail(emailFor("resend")));
  assert.equal((await post("/resend-verification", { email: ` ${emailFor("resend").toUpperCase()} ` })).status, 202);
  const second = tokenIn(await nextMail(emailFor("resend")));
  assert.equal((await post("/verify-email", { token: first })).status, 400);

  for (let i = 0; i < 3; i++) assert.equal((await post("/resend-verification", { email: emailFor("resend") })).status, 202);
  const blocked = await post("/resend-verification", { email: emailFor("resend") });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "RATE_LIMITED");
  await settle();
  assert.equal(outbox.filter((m) => m.to === emailFor("resend")).length, 3);
  assert.equal((await post("/verify-email", { token: second })).status, 400);
});

test("the hourly limit survives a server restart", async () => {
  await register("restart");
  await nextMail(emailFor("restart"));
  const { id } = await userFor("restart");
  await prisma.emailToken.createMany({
    data: Array.from({ length: 4 }, () => ({
      userId: id, purpose: "VERIFY_EMAIL" as const, tokenHash: randomUUID(), expiresAt: new Date(),
    })),
  });
  assert.equal((await post("/resend-verification", { email: emailFor("restart") })).status, 202);
  await settle();
  assert.equal(outbox.length, 0);
});

test("responses do not reveal which emails have accounts", async () => {
  await verified("known");
  for (const path of ["/resend-verification", "/forgot-password"]) {
    const known = await post(path, { email: emailFor("known") });
    const unknown = await post(path, { email: emailFor("unknown") });
    assert.deepEqual(known, unknown);
  }
  assert.deepEqual(await register("known", "attacker pass 1"), await register("brand-new"));
  assert.deepEqual(await login("known", "wrong"), await login("unknown", "wrong"));
  await settle();
  assert.equal(outbox.filter((m) => m.to === emailFor("unknown")).length, 0);
  assert.ok(outbox.some((m) => m.to === emailFor("known") && /already have/.test(m.subject)));
  assert.equal((await login("known", "attacker pass 1")).status, 401);
  assert.equal((await login("known")).status, 200);
});

test("password reset: changes the password, signs out every device, works once", async () => {
  await verified("reset");
  const session = await login("reset");
  assert.equal((await post("/forgot-password", { email: emailFor("reset") })).status, 202);
  const token = tokenIn(await nextMail(emailFor("reset")));

  assert.equal((await post("/reset-password", { token, password: "short" })).status, 400);
  assert.equal((await post("/reset-password", { token, password: "brand new pass 7" })).status, 204);
  assert.match((await nextMail(emailFor("reset"))).subject, /was changed/);

  assert.equal((await post("/refresh", { refreshToken: session.body.refreshToken })).status, 401);
  assert.equal((await login("reset")).status, 401);
  assert.equal((await login("reset", "brand new pass 7")).status, 200);
  assert.equal((await post("/reset-password", { token, password: "yet another 8" })).status, 400);
});

test("expired and invalid reset tokens are rejected", async () => {
  await verified("reset-expired");
  await post("/forgot-password", { email: emailFor("reset-expired") });
  const token = tokenIn(await nextMail(emailFor("reset-expired")));
  await expire(token);
  assert.equal((await post("/reset-password", { token, password: "brand new pass 7" })).status, 400);
  assert.equal((await post("/reset-password", { token: "nonsense", password: "brand new pass 7" })).status, 400);
  assert.equal((await login("reset-expired")).status, 200);
});

test("repeated wrong passwords are blocked", async () => {
  await verified("guess");
  for (let i = 0; i < 10; i++) assert.equal((await login("guess", `wrong ${i}`)).status, 401);
  assert.equal((await login("guess")).status, 429);
});

test("invalid registration details are rejected", async () => {
  assert.equal((await register("bad", "short")).status, 400);
  assert.equal((await post("/register", { email: "nonsense", password: PASSWORD, name: "x" })).status, 400);
  assert.equal((await post("/register", { email: emailFor("bad"), password: PASSWORD })).status, 400);
  assert.equal(await prisma.user.count({ where: { email: emailFor("bad") } }), 0);
});

test("the pages behind the links load, and opening one does not use the link", async () => {
  await register("page");
  const token = tokenIn(await nextMail(emailFor("page")));
  for (const path of ["/verify-email", "/reset-password", "/account-pages.js"]) {
    assert.equal((await fetch(origin + path)).status, 200, path);
  }
  assert.equal((await post("/verify-email", { token })).status, 204);
});

test("a mail failure keeps the account, and nothing secret is ever logged", async () => {
  smtpDown = true;
  assert.equal((await register("mail-down")).status, 202);
  tokenIn(await nextMail(emailFor("mail-down")));
  await settle();
  assert.ok(logged.some((line) => line.includes("Connection refused")), "the failure is logged");
  smtpDown = false;
  assert.equal((await post("/resend-verification", { email: emailFor("mail-down") })).status, 202);
  assert.equal((await post("/verify-email", { token: tokenIn(await nextMail(emailFor("mail-down"))) })).status, 204);

  const log = logged.join("\n");
  assert.ok(seenTokens.length > 10);
  for (const secret of [...seenTokens, PASSWORD]) assert.ok(!log.includes(secret));
});

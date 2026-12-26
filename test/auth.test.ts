// Runs the real API against the database in .env, with a local key pair
// standing in for Google's. Needs `npm run db:up`. Removes the users it makes.
import "./setup.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { app } from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";

const google = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(google.publicKey)), kid: "test", alg: "RS256", use: "sig" }] };

const run = randomUUID();
const emailFor = (name: string) => `${name}-${run}@example.test`;
const realFetch = globalThis.fetch;
let keysDown = true;
let base = "";
const server = app.listen(0);

before(async () => {
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}/api/auth`;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith("https://www.googleapis.com/")) return realFetch(input, init);
    if (keysDown) throw new TypeError("fetch failed");
    return Response.json(jwks);
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${run}@example.test` } } });
  await prisma.$disconnect();
  server.closeAllConnections();
  server.close();
});

type Options = { claims?: object; issuer?: string; audience?: string; expires?: string; key?: CryptoKey };
function firebaseToken(name: string, o: Options = {}) {
  return new SignJWT({
    email: emailFor(name),
    email_verified: true,
    name,
    firebase: { sign_in_provider: "google.com" },
    ...o.claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setSubject(`${name}-${run}`)
    .setIssuer(o.issuer ?? `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`)
    .setAudience(o.audience ?? env.FIREBASE_PROJECT_ID)
    .setIssuedAt()
    .setExpirationTime(o.expires ?? "1h")
    .sign(o.key ?? google.privateKey);
}

async function post(path: string, body: unknown) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}
const signIn = async (name: string, o?: Options) => post("/firebase", { idToken: await firebaseToken(name, o) });
const me = (token?: string) =>
  fetch(`${base}/me`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

test("unreachable Google keys give 503, not 401", async () => {
  assert.equal((await signIn("early")).status, 503);
  keysDown = false;
});

test("first sign-in creates the student, the next one finds them", async () => {
  const first = await signIn("asha");
  assert.equal(first.status, 200);
  assert.equal(first.body.isNewUser, true);
  assert.equal(first.body.user.email, emailFor("asha"));
  const second = await signIn("asha");
  assert.equal(second.body.isNewUser, false);
  assert.equal(second.body.user.id, first.body.user.id);

  const profile = await me(first.body.accessToken);
  assert.equal(profile.status, 200);
  assert.deepEqual(await profile.json(), first.body.user);
});

test("simultaneous first sign-ins create one student", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => signIn("parallel")));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(new Set(results.map((r) => r.body.user.id)).size, 1);
});

test("Google accounts are verified by the token's email claim", async () => {
  const { body } = await signIn("claim");
  assert.ok((await prisma.user.findUniqueOrThrow({ where: { id: body.user.id } })).emailVerifiedAt);
  assert.equal((await signIn("no-claim", { claims: { email_verified: undefined } })).status, 401);
  assert.equal((await signIn("no-claim", { claims: { email_verified: "true" } })).status, 401);
  assert.equal(await prisma.user.count({ where: { email: emailFor("no-claim") } }), 0);
});

test("linking an unverified account drops the password someone else may have set", async () => {
  const { id } = await prisma.user.create({
    data: {
      email: emailFor("squatted"),
      passwordHash: "someone else's",
      emailTokens: { create: { purpose: "VERIFY_EMAIL", tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 1e6) } },
    },
  });
  assert.equal((await signIn("squatted")).body.user.id, id);
  const user = await prisma.user.findUniqueOrThrow({ where: { id }, include: { emailTokens: true } });
  assert.equal(user.passwordHash, null);
  assert.ok(user.emailVerifiedAt);
  assert.ok(user.emailTokens.every((t) => t.usedAt));
});

test("linking a verified account keeps its password", async () => {
  const { id } = await prisma.user.create({
    data: { email: emailFor("own"), passwordHash: "own", emailVerifiedAt: new Date() },
  });
  await signIn("own");
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id } })).passwordHash, "own");
});

test("a changed Google address that is already in use does not block sign-in", async () => {
  const { body } = await signIn("moved");
  await prisma.user.create({ data: { email: emailFor("occupied") } });
  const again = await signIn("moved", { claims: { email: emailFor("occupied") } });
  assert.equal(again.status, 200);
  assert.equal(again.body.user.id, body.user.id);
  assert.equal(again.body.user.email, emailFor("moved"));
});

test("an existing account with the same verified email is linked", async () => {
  const existing = await prisma.user.create({ data: { email: emailFor("linked") } });
  const { body } = await signIn("linked");
  assert.equal(body.user.id, existing.id);
  assert.equal(body.isNewUser, false);
});

test("bad Firebase tokens are rejected", async () => {
  const bad: Record<string, Options> = {
    "other project": { audience: "another-project" },
    "other issuer": { issuer: "https://securetoken.google.com/another-project" },
    expired: { expires: "-1h" },
    "wrong signature": { key: stranger.privateKey },
    "unverified email": { claims: { email_verified: false } },
    "password sign-in": { claims: { firebase: { sign_in_provider: "password" } } },
  };
  for (const [reason, options] of Object.entries(bad)) {
    assert.equal((await signIn("bad", options)).status, 401, reason);
  }
  assert.equal((await post("/firebase", { idToken: "nonsense" })).status, 401);
  assert.equal((await post("/firebase", {})).status, 400);
  assert.equal(await prisma.user.count({ where: { email: emailFor("bad") } }), 0);
});

test("refresh rotates, allows a quick retry, and treats late reuse as theft", async () => {
  const { body: session } = await signIn("refresh");
  const next = await post("/refresh", { refreshToken: session.refreshToken });
  assert.equal(next.status, 200);
  assert.notEqual(next.body.refreshToken, session.refreshToken);
  assert.equal((await me(next.body.accessToken)).status, 200);
  assert.equal((await post("/refresh", { refreshToken: session.refreshToken })).status, 200);

  await prisma.refreshToken.updateMany({
    where: { userId: session.user.id, usedAt: { not: null } },
    data: { usedAt: new Date(Date.now() - 5 * 60_000) },
  });
  assert.equal((await post("/refresh", { refreshToken: session.refreshToken })).status, 401);
  assert.equal((await post("/refresh", { refreshToken: next.body.refreshToken })).status, 401);
});

test("signing out ends only that device's session", async () => {
  const phone = await signIn("devices");
  const tablet = await signIn("devices");
  assert.equal((await post("/logout", { refreshToken: phone.body.refreshToken })).status, 204);
  assert.equal((await post("/refresh", { refreshToken: phone.body.refreshToken })).status, 401);
  assert.equal((await post("/refresh", { refreshToken: tablet.body.refreshToken })).status, 200);
});

test("/me needs one of our access tokens", async () => {
  assert.equal((await me()).status, 401);
  assert.equal((await me("nonsense")).status, 401);
  assert.equal((await me(await firebaseToken("asha"))).status, 401);
});

test("refresh tokens are stored only as hashes", async () => {
  const { body } = await signIn("hashed");
  const rows = await prisma.refreshToken.findMany({ where: { userId: body.user.id } });
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(body.refreshToken));
});

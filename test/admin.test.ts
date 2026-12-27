// The admin API: sign-in, editing questions and Excel imports. Runs against
// the database in .env and removes everything it adds.
import "./setup.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import ExcelJS from "exceljs";
import { app } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { setUpAdmin } from "../src/services/admin.service.js";

const run = randomBytes(4).toString("hex");
const username = `test-${run}`;
const category = `test-${run}`;
const topic = `T${run}-01`;
const otherTopic = `T${run}-02`;
const paper = `1991-test-${run}`;
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const server = app.listen(0);
let base = "";
let password = "";
let token = "";

async function call(method: string, path: string, body?: unknown, auth: string | null = token) {
  const file = Buffer.isBuffer(body);
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": file ? XLSX : "application/json" }),
    },
    ...(body === undefined ? {} : { body: file ? new Uint8Array(body) : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const login = (pass: string, name = username) => call("POST", "/admin/login", { username: name, password: pass }, null);
const upload = (file: Buffer, options: Record<string, string>) =>
  call("POST", `/admin/import?${new URLSearchParams(options)}`, file);

before(async () => {
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}/api`;
  ({ password } = await setUpAdmin(username));
  token = (await login(password)).body.token;
  await prisma.category.create({
    data: {
      id: category, subject: "General Tamil", nameTa: "சோதனை", nameEn: `Test ${run}`, order: 9999,
      topics: { create: [topic, otherTopic].map((id, order) => ({ id, nameTa: "தலைப்பு", nameEn: id, order, stageCount: 0 })) },
    },
  });
  await prisma.paper.create({ data: { id: paper, year: 1991, subject: `Test ${run}`, examDate: "01.01.1991", finalKey: true } });
});

after(async () => {
  await prisma.category.deleteMany({ where: { id: category } });
  await prisma.paper.deleteMany({ where: { id: paper } });
  await prisma.admin.deleteMany({ where: { username } });
  await prisma.$disconnect();
  server.closeAllConnections();
  server.close();
});

const practice = (n: number, extra: object = {}) => ({
  topicId: topic, textTa: `கேள்வி ${n}`, textEn: `Question ${n}`, optionsTa: ["அ", "ஆ", "இ", "ஈ"], optionsEn: ["1", "2", "3", "4"],
  answer: "A", explanationTa: "விளக்கம்", explanationEn: "Because", difficulty: "MEDIUM", type: "Direct",
  reference: null, factCheck: "Verified", ...extra,
});
const PRACTICE_HEADERS = [
  "Question ID", "Subject", "Unit", "Topic code", "Main topic", "Tamil question", "English question",
  "Tamil option A", "Tamil option B", "Tamil option C", "Tamil option D",
  "English option A", "English option B", "English option C", "English option D",
  "Correct answer", "Tamil explanation", "English explanation", "Difficulty level",
];
const excelRow = (n: number, change: Record<string, string | null> = {}) =>
  PRACTICE_HEADERS.map((h, i) =>
    h in change
      ? change[h]
      : [null, "General Tamil", `Test ${run} / சோதனை`, topic, `தலைப்பு / ${topic}`, `கேள்வி ${n}`, `Question ${n}`,
         "அ", "ஆ", "இ", "ஈ", "1", "2", "3", "4", "B", "விளக்கம்", "Because", "Easy"][i],
  );
async function excel(rows: unknown[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Questions").addRows([PRACTICE_HEADERS, ...rows]);
  return Buffer.from(await book.xlsx.writeBuffer());
}
async function download(params: Record<string, string>) {
  const res = await fetch(`${base}/admin/export?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}
const wipe = () =>
  prisma.$transaction([
    prisma.practiceQuestion.deleteMany({ where: { topic: { categoryId: category } } }),
    prisma.topic.updateMany({ where: { categoryId: category }, data: { stageCount: 0 } }),
  ]);
const places = async () =>
  (await prisma.practiceQuestion.findMany({ where: { topicId: topic }, orderBy: [{ stage: "asc" }, { position: "asc" }] }))
    .map((q) => `${q.stage}.${q.position} ${q.textEn}`);

test("every admin route needs an admin", async () => {
  const student = await prisma.user.create({ data: { email: `${run}@example.test`, name: "S" } }).catch(() => null);
  const routes: [string, string][] = [
    ["GET", "/me"], ["POST", "/logout"], ["POST", "/password"], ["GET", "/overview"], ["GET", "/practice"],
    ["GET", "/practice/x"], ["POST", "/practice"], ["PUT", "/practice/x"], ["DELETE", "/practice/x"],
    ["GET", "/paper-questions"], ["GET", "/paper-questions/x"], ["POST", "/paper-questions"], ["PUT", "/paper-questions/x"],
    ["DELETE", "/paper-questions/x"], ["GET", "/export?kind=practice"], ["POST", "/import?kind=all&apply=true"],
  ];
  for (const [method, path] of routes) {
    for (const auth of [null, "wrong", "eyJhbGciOiJIUzI1NiJ9.e30.x"]) {
      const res = await call(method, `/admin${path}`, method === "GET" ? undefined : {}, auth);
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal(res.body.code, "SIGNED_OUT");
    }
  }
  if (student) await prisma.user.delete({ where: { id: student.id } });
});

test("signing in, changing the password and signing out", async () => {
  assert.equal((await login("wrong password")).body.code, "INVALID_LOGIN");
  assert.deepEqual((await login("wrong password", `nobody-${run}`)).body, (await login("wrong password")).body);
  assert.equal((await login(password, ` ${username.toUpperCase()} `)).status, 200);
  assert.equal((await call("GET", "/admin/me")).body.username, username);

  const other = (await login(password)).body.token;
  assert.equal((await call("POST", "/admin/password", { current: "wrong", next: "a new password" })).status, 400);
  assert.equal((await call("POST", "/admin/password", { current: password, next: "short" })).status, 400);
  assert.equal((await call("POST", "/admin/password", { current: password, next: "a new password" })).status, 204);
  assert.equal((await call("GET", "/admin/me")).status, 200);
  assert.equal((await call("GET", "/admin/me", undefined, other)).status, 401);
  assert.equal((await login(password)).status, 401);
  password = "a new password";

  const second = (await login(password)).body.token;
  assert.equal((await call("POST", "/admin/logout", undefined, second)).status, 204);
  assert.equal((await call("GET", "/admin/me", undefined, second)).status, 401);

  const expired = (await login(password)).body.token;
  await prisma.adminSession.updateMany({
    where: { admin: { username }, NOT: { tokenHash: { in: [] } }, createdAt: { gte: new Date(Date.now() - 1000) } },
    data: { expiresAt: new Date(0) },
  });
  assert.equal((await call("GET", "/admin/me", undefined, expired)).status, 401);
  token = (await login(password)).body.token;
});

test("repeated wrong passwords are blocked, for that username only", async () => {
  const name = `guess-${run}`;
  for (let i = 0; i < 10; i++) assert.equal((await login("nope", name)).status, 401);
  assert.equal((await login("nope", name)).status, 429);
  assert.equal((await login(password)).status, 200);
});

test("adding, editing, moving and deleting a practice question", async () => {
  await wipe();
  for (let n = 1; n <= 16; n++) {
    assert.equal((await call("POST", "/admin/practice", practice(n))).status, 201);
  }
  assert.equal((await places()).at(0), "1.1 Question 1");
  assert.equal((await places()).at(-1), "2.8 Question 16"); // 16 questions make two stages of 8

  const list = await call("GET", `/admin/practice?category=${category}&search=question%2016`);
  assert.equal(list.body.total, 1);
  const { id } = list.body.questions[0];

  // An easy question moves to the front.
  assert.equal((await call("PUT", `/admin/practice/${id}`, practice(16, { difficulty: "EASY", answer: "D" }))).status, 200);
  assert.equal((await places())[0], "1.1 Question 16");
  assert.equal((await call("GET", `/admin/practice/${id}`)).body.answer, "D");

  assert.equal((await call("PUT", `/admin/practice/${id}`, practice(16, { topicId: otherTopic }))).status, 200);
  assert.equal((await places()).length, 15);
  const topics = (await call("GET", "/categories", undefined, null)).body.find((c: { id: string }) => c.id === category).topics;
  assert.deepEqual(topics.map((t: { stageCount: number }) => t.stageCount), [2, 1]);

  // The app does not show a topic once its last question is gone.
  assert.equal((await call("DELETE", `/admin/practice/${id}`)).status, 204);
  assert.equal((await call("DELETE", `/admin/practice/${id}`)).status, 404);
  const left = (await call("GET", "/categories", undefined, null)).body.find((c: { id: string }) => c.id === category).topics;
  assert.deepEqual(left.map((t: { id: string }) => t.id), [topic]);

  assert.equal((await call("POST", "/admin/practice", practice(1, { optionsTa: ["அ", "", "இ", "ஈ"] }))).status, 400);
  assert.equal((await call("POST", "/admin/practice", practice(1, { topicId: "missing" }))).status, 400);
});

test("adding and editing a previous-year question with a picture", async () => {
  const figure = `data:image/png;base64,${Buffer.alloc(300_000, 1).toString("base64")}`;
  const question = {
    paperId: paper, number: 1, topic: "History", textTa: null, textEn: "Which?", optionsTa: [], optionsEn: ["1", "2", "3", "4"],
    accepted: ["C", "A"], note: null, usage: "Yes", type: "Direct", figure,
  };
  const { status, body } = await call("POST", "/admin/paper-questions", question);
  assert.equal(status, 201);
  assert.equal((await call("POST", "/admin/paper-questions", question)).status, 409);
  const saved = (await call("GET", `/admin/paper-questions/${body.id}`)).body;
  assert.deepEqual(saved.accepted, ["A", "C"]);
  assert.equal(saved.figure, figure);
  assert.equal((await call("PUT", `/admin/paper-questions/${body.id}`, { ...question, textEn: null, optionsEn: [] })).status, 400);
  assert.equal((await call("PUT", `/admin/paper-questions/${body.id}`, { ...question, figure: "javascript:alert(1)" })).status, 400);

  // Excel files carry no pictures; importing one keeps them.
  const back = await upload(await download({ kind: "papers", scope: paper }), { kind: "papers", scope: paper, replace: "true", apply: "true" });
  assert.equal(back.body.papers.unchanged, 1);
  assert.equal((await call("DELETE", `/admin/paper-questions/${body.id}`)).status, 204);
});

test("import: preview, add, update and replace", async () => {
  await wipe();
  const file = await excel([excelRow(1), excelRow(2), excelRow(3)]);
  const options = { kind: "practice", scope: category };

  const preview = await upload(file, options);
  assert.deepEqual([preview.status, preview.body.applied, preview.body.practice.added], [200, false, 3]);
  assert.equal((await places()).length, 0);

  assert.equal((await upload(file, { ...options, apply: "true" })).body.applied, true);
  assert.equal((await places()).length, 3);
  assert.equal((await upload(file, { ...options, apply: "true" })).body.practice.unchanged, 3); // no duplicates

  const edited = await excel([excelRow(1, { "Correct answer": "D" }), excelRow(4)]);
  const merged = (await upload(edited, { ...options, apply: "true" })).body.practice;
  assert.deepEqual([merged.added, merged.updated, merged.removed], [1, 1, 0]);
  assert.equal((await places()).length, 4);
  const replaced = (await upload(edited, { ...options, replace: "true", apply: "true" })).body.practice;
  assert.deepEqual([replaced.unchanged, replaced.removed], [2, 2]);
  assert.deepEqual(await places(), ["1.1 Question 1", "1.2 Question 4"]);
});

test("import: a file with any mistake changes nothing and says where it is", async () => {
  await wipe();
  const file = await excel([excelRow(1), excelRow(2, { "Correct answer": "E" }), excelRow(3, { "Tamil option B": null })]);
  const { body } = await upload(file, { kind: "practice", apply: "true" });
  assert.equal(body.applied, false);
  assert.equal(body.problemCount, 2);
  assert.match(body.problems[0], /^Row 3: "Correct answer"/);
  assert.match(body.problems[1], /^Row 4: "Tamil option B"/);
  assert.equal((await places()).length, 0);

  assert.equal((await upload(await excel([excelRow(1)]), { kind: "practice", scope: "another", apply: "true" })).body.applied, false);
  assert.equal((await upload(Buffer.from("not excel"), { kind: "practice" })).status, 400);
  assert.equal((await upload(Buffer.alloc(0), { kind: "practice" })).status, 400);
});

test("import: every Tamil letter survives a large file", async () => {
  await wipe();
  // Different lengths, so letters land on every possible chunk boundary.
  const rows = Array.from({ length: 300 }, (_, n) =>
    excelRow(n, { "Tamil explanation": `${"a".repeat(n % 7)}${"தமிழ்நாடு அரசுப் பணியாளர் தேர்வாணையம் ".repeat(20)}` }),
  );
  await upload(await excel(rows), { kind: "practice", apply: "true" });
  const saved = await prisma.practiceQuestion.findMany({ where: { topicId: topic } });
  assert.equal(saved.length, 300);
  assert.equal(saved.filter((q) => JSON.stringify(q).includes("\uFFFD")).length, 0);

  const back = await upload(await download({ kind: "practice", scope: category }), { kind: "practice", replace: "true" });
  assert.deepEqual([back.body.practice.unchanged, back.body.practice.removed], [300, 0]);
});

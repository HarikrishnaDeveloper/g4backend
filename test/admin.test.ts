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
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${run}@example.test` } } });
  await prisma.adminActivity.deleteMany({ where: { admin: { endsWith: run } } });
  await prisma.admin.deleteMany({ where: { username: { endsWith: run } } });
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
    ["DELETE", "/paper-questions/x"], ["GET", "/export?kind=practice"], ["GET", "/dashboard"], ["GET", "/search?q=abc"], ["POST", "/practice/bulk"],
    ["POST", "/paper-questions/bulk"], ["POST", "/categories"], ["PUT", "/categories/x"], ["DELETE", "/categories/x"],
    ["POST", "/topics"], ["PUT", "/topics/x"], ["DELETE", "/topics/x"], ["POST", "/papers"], ["PUT", "/papers/x"],
    ["DELETE", "/papers/x"], ["GET", "/students"], ["GET", "/students/x"], ["POST", "/students/x/sign-out"],
    ["DELETE", "/students/x"], ["GET", "/admins"], ["POST", "/admins"], ["POST", "/admins/x/reset-password"],
    ["DELETE", "/admins/x"], ["GET", "/activity"], ["POST", "/import?kind=all&apply=true"],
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

test("lists: filters, sorting and page size", async () => {
  await wipe();
  for (let n = 1; n <= 12; n++) {
    await call("POST", "/admin/practice", practice(n, { difficulty: n % 3 ? "EASY" : "HARD", factCheck: n % 2 ? "Verified" : "To verify against textbook" }));
  }
  const list = async (query: string) => (await call("GET", `/admin/practice?category=${category}&${query}`)).body;
  assert.equal((await list("difficulty=HARD")).total, 4);
  assert.equal((await list("checked=yes")).total, 6);
  assert.equal((await list("checked=no&difficulty=HARD")).total, 2);
  const second = await list("size=5&page=3");
  assert.deepEqual([second.total, second.questions.length], [12, 2]);
  const up = (await list("sort=id&dir=asc")).questions.map((q: { id: string }) => q.id);
  const down = (await list("sort=id&dir=desc")).questions.map((q: { id: string }) => q.id);
  assert.deepEqual(up, [...down].reverse());
  assert.equal((await call("GET", "/admin/practice?size=1000")).status, 400);
  assert.equal((await call("GET", "/admin/practice?sort=passwordHash")).status, 400);
});

test("changing and deleting many questions keeps stages in order", async () => {
  await wipe();
  const ids: string[] = [];
  for (let n = 1; n <= 16; n++) ids.push((await call("POST", "/admin/practice", practice(n))).body.id);
  const bulk = (body: object) => call("POST", "/admin/practice/bulk", body);

  assert.equal((await bulk({ action: "change", ids: ids.slice(14), change: { difficulty: "EASY", factCheck: "Verified by working" } })).body.count, 2);
  assert.deepEqual((await places()).slice(0, 3), ["1.1 Question 15", "1.2 Question 16", "1.3 Question 1"]);

  assert.equal((await bulk({ action: "change", ids: ids.slice(0, 4), change: { topicId: otherTopic } })).body.count, 4);
  assert.equal((await places()).length, 12);
  assert.equal((await prisma.topic.findUniqueOrThrow({ where: { id: otherTopic } })).stageCount, 1);

  assert.equal((await bulk({ action: "delete", ids: [...ids.slice(4, 9), "missing"] })).body.count, 5);
  assert.deepEqual((await places()).map((p) => p.split(" ")[0]), ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7"]);

  assert.equal((await bulk({ action: "change", ids: ids.slice(0, 1), change: { topicId: "missing" } })).status, 400);
  assert.equal((await bulk({ action: "change", ids, change: {} })).status, 400);
  assert.equal((await bulk({ action: "delete", ids: [] })).status, 400);
  assert.equal((await bulk({ action: "delete", ids: Array.from({ length: 101 }, String) })).status, 400);
});

test("categories, topics and papers: add, edit, and delete only when empty", async () => {
  const data = { subject: "General Tamil", nameEn: `Extra ${run}`, nameTa: "கூடுதல்", order: 5 };
  const made = await call("POST", "/admin/categories", data);
  assert.deepEqual([made.status, made.body.id], [201, `extra-${run}`]);
  assert.equal((await call("POST", "/admin/categories", data)).status, 409);
  assert.equal((await call("POST", "/admin/categories", { ...data, nameEn: "தமிழ்" })).status, 400);
  assert.equal((await call("POST", "/admin/categories", { ...data, subject: "Other" })).status, 400);
  assert.equal((await call("PUT", `/admin/categories/${made.body.id}`, { ...data, nameTa: "புதிய", order: 7 })).status, 200);
  assert.equal((await call("PUT", `/admin/categories/${made.body.id}`, { ...data, nameEn: "Renamed" })).status, 400);
  assert.equal((await call("PUT", "/admin/categories/missing", data)).status, 404);

  const t = { id: `x${run}-01`, categoryId: made.body.id, nameEn: "One", nameTa: "ஒன்று", order: 1 };
  const topicMade = await call("POST", "/admin/topics", t);
  assert.deepEqual([topicMade.status, topicMade.body.id], [201, t.id.toUpperCase()]);
  assert.equal((await call("POST", "/admin/topics", t)).status, 409);
  assert.equal((await call("POST", "/admin/topics", { ...t, id: "bad code!" })).status, 400);
  assert.equal((await call("PUT", `/admin/topics/${topicMade.body.id}`, { ...t, categoryId: "missing" })).status, 400);
  assert.equal((await call("DELETE", `/admin/categories/${made.body.id}`)).status, 409);

  const q = await call("POST", "/admin/practice", practice(1, { topicId: topicMade.body.id }));
  assert.equal((await call("DELETE", `/admin/topics/${topicMade.body.id}`)).status, 409);
  await call("DELETE", `/admin/practice/${q.body.id}`);
  assert.equal((await call("DELETE", `/admin/topics/${topicMade.body.id}`)).status, 204);
  assert.equal((await call("DELETE", `/admin/categories/${made.body.id}`)).status, 204);

  const p = { year: 1992, subject: `Test ${run}`, examDate: "01.01.1992", finalKey: false };
  const paperMade = await call("POST", "/admin/papers", p);
  assert.equal(paperMade.body.id, `1992-test-${run}`);
  assert.equal((await call("PUT", `/admin/papers/${paperMade.body.id}`, { ...p, finalKey: true })).status, 200);
  assert.equal((await call("PUT", `/admin/papers/${paperMade.body.id}`, { ...p, year: 1993 })).status, 400);
  assert.equal((await call("DELETE", `/admin/papers/${paperMade.body.id}`)).status, 204);
  assert.equal((await call("DELETE", `/admin/papers/${paperMade.body.id}`)).status, 404);
});

test("students: list, details, sign out and delete, never exposing secrets", async () => {
  const email = `student-${run}@example.test`;
  const user = await prisma.user.create({
    data: {
      email, name: "Student", passwordHash: "secret-hash", firebaseUid: `uid-${run}`, emailVerifiedAt: new Date(),
      refreshTokens: {
        create: [
          { tokenHash: `a${run}`, familyId: "f1", expiresAt: new Date(Date.now() + 60_000) },
          { tokenHash: `b${run}`, familyId: "f1", expiresAt: new Date(Date.now() + 60_000), usedAt: new Date() },
          { tokenHash: `c${run}`, familyId: "f2", expiresAt: new Date(0) },
        ],
      },
    },
  });
  const list = await call("GET", `/admin/students?search=STUDENT-${run}&status=verified&method=google`);
  assert.equal(list.body.total, 1);
  assert.equal((await call("GET", `/admin/students?search=${run}&status=unverified`)).body.total, 0);
  const one = await call("GET", `/admin/students/${user.id}`);
  assert.equal(one.body.devices, 1);
  assert.doesNotMatch(JSON.stringify([list.body, one.body]), /secret-hash|uid-|tokenHash/);

  assert.equal((await call("POST", `/admin/students/${user.id}/sign-out`)).status, 204);
  assert.equal((await call("GET", `/admin/students/${user.id}`)).body.devices, 0);
  assert.equal((await call("DELETE", `/admin/students/${user.id}`)).status, 204);
  assert.equal((await call("GET", `/admin/students/${user.id}`)).status, 404);
  assert.equal(await prisma.refreshToken.count({ where: { userId: user.id } }), 0);
  assert.doesNotMatch(JSON.stringify((await call("GET", "/admin/activity?area=students")).body), new RegExp(email));
});

test("admins: add, reset and remove others, but not yourself", async () => {
  const added = await call("POST", "/admin/admins", { username: `Second-${run}` });
  assert.equal(added.status, 201);
  assert.equal((await call("POST", "/admin/admins", { username: `second-${run}` })).status, 409);
  assert.equal((await call("POST", "/admin/admins", { username: "a b" })).status, 400);
  const otherToken = (await login(added.body.password, `second-${run}`)).body.token;

  const { ownId, admins } = (await call("GET", "/admin/admins")).body;
  assert.doesNotMatch(JSON.stringify(admins), /passwordHash|scrypt/);
  const other = admins.find((a: { username: string }) => a.username === `second-${run}`);
  assert.ok(other.lastLoginAt);

  const reset = await call("POST", `/admin/admins/${other.id}/reset-password`);
  assert.equal((await call("GET", "/admin/me", undefined, otherToken)).status, 401);
  assert.equal((await login(added.body.password, `second-${run}`)).status, 401);
  const newToken = (await login(reset.body.password, `second-${run}`)).body.token;

  assert.equal((await call("DELETE", `/admin/admins/${ownId}`)).status, 400);
  assert.equal((await call("POST", `/admin/admins/${ownId}/reset-password`)).status, 400);
  assert.equal((await call("DELETE", `/admin/admins/${other.id}`)).status, 204);
  assert.equal((await call("GET", "/admin/me", undefined, newToken)).status, 401);

  const history = JSON.stringify((await call("GET", `/admin/activity?area=admins&admin=${username}`)).body);
  assert.match(history, new RegExp(`Removed admin second-${run}`));
  assert.doesNotMatch(history, new RegExp(`${added.body.password}|${reset.body.password}`));
});

test("dashboard and search", async () => {
  const board = (await call("GET", "/admin/dashboard")).body;
  assert.equal(board.newStudents.length, 30);
  assert.ok(board.checked <= board.practiceQuestions);
  assert.ok(board.activity.length > 0);
  await wipe();
  await call("POST", "/admin/practice", practice(1, { textEn: `Needle ${run}` }));
  assert.equal((await call("GET", `/admin/search?q=needle%20${run}`)).body.practice.length, 1);
  assert.equal((await call("GET", "/admin/search?q=a")).status, 400);
});

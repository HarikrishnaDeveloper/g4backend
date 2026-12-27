import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";

const signedIn = (): Prisma.RefreshTokenWhereInput => ({ usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } });

// Never the password hash or Firebase ID: only whether they exist.
const present = (u: {
  id: string; email: string; name: string | null; createdAt: Date; emailVerifiedAt: Date | null;
  firebaseUid: string | null; passwordHash: string | null;
}) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  createdAt: u.createdAt,
  verified: !!u.emailVerifiedAt,
  google: !!u.firebaseUid,
  password: !!u.passwordHash,
});

export type StudentQuery = {
  search?: string;
  status?: "verified" | "unverified";
  method?: "google" | "password";
  sort: "createdAt" | "name" | "email";
  dir: "asc" | "desc";
  page: number;
  size: number;
};

export async function listStudents({ search, status, method, sort, dir, page, size }: StudentQuery) {
  const where: Prisma.UserWhereInput = {
    ...(search
      ? { OR: (["email", "name"] as const).map((f) => ({ [f]: { contains: search, mode: "insensitive" as const } })) }
      : {}),
    ...(status ? { emailVerifiedAt: status === "verified" ? { not: null } : null } : {}),
    ...(method ? { [method === "google" ? "firebaseUid" : "passwordHash"]: { not: null } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, orderBy: [{ [sort]: dir }, { id: "asc" }], skip: (page - 1) * size, take: size }),
  ]);
  return { total, rows: rows.map(present) };
}

export async function getStudent(id: string) {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new HttpError(404, "Student not found");
  const devices = await prisma.refreshToken.findMany({
    where: { userId: id, ...signedIn() },
    orderBy: { createdAt: "desc" },
    distinct: ["familyId"],
    select: { createdAt: true },
  });
  return { ...present(user), devices: devices.length, lastActiveAt: devices[0]?.createdAt ?? null };
}

/** Takes effect within 15 minutes, when the phone's short-lived access token runs out. */
export async function signOutStudent(id: string) {
  const student = await getStudent(id);
  await prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
  return student;
}

export async function deleteStudent(id: string) {
  const student = await getStudent(id);
  await prisma.user.delete({ where: { id } });
  return student;
}

const DAY = 24 * 60 * 60 * 1000;
const INDIA = 5.5 * 60 * 60 * 1000; // India has one time zone and no daylight saving

/** New accounts per day in India, oldest first, with the empty days filled in. */
export async function newStudentsByDay(days: number) {
  const day = (time: number) => new Date(time + INDIA).toISOString().slice(0, 10);
  const start = Date.parse(`${day(Date.now() - (days - 1) * DAY)}T00:00:00+05:30`);
  const users = await prisma.user.findMany({ where: { createdAt: { gte: new Date(start) } }, select: { createdAt: true } });
  const counts = new Map<string, number>();
  for (const u of users) counts.set(day(u.createdAt.getTime()), (counts.get(day(u.createdAt.getTime())) ?? 0) + 1);
  return Array.from({ length: days }, (_, i) => {
    const date = day(start + i * DAY);
    return { date, count: counts.get(date) ?? 0 };
  });
}

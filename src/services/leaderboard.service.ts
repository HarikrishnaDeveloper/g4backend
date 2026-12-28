import { prisma } from "../lib/prisma.js";

export type LeaderboardPeriod = "all" | "week" | "month";

export type LeaderboardEntry = {
  rank: number;
  userId: string;
  name: string;
  photoUrl: string | null;
  scorePercent: number;
  papersAttempted: number;
  totalStars: number;
  streakDays: number;
  isMe: boolean;
};

export async function recordScore(params: {
  userId: string;
  paperId: string;
  correct: number;
  total: number;
  mode: "exam" | "practice";
  totalStars?: number;
  streakDays?: number;
}) {
  const safeTotal = Math.max(1, params.total);
  const scorePercent = Math.round((Math.min(params.correct, safeTotal) / safeTotal) * 1000) / 10;

  await prisma.scoreEntry.create({
    data: {
      userId: params.userId,
      paperId: params.paperId,
      correct: params.correct,
      total: safeTotal,
      scorePercent,
      mode: params.mode,
    },
  });

  // Compute average of best exam-mode score per paper for fair ranking.
  const examScores = await prisma.scoreEntry.findMany({
    where: { userId: params.userId, mode: "exam" },
    select: { paperId: true, scorePercent: true },
  });

  const bestByPaper = new Map<string, number>();
  for (const s of examScores) {
    const prev = bestByPaper.get(s.paperId) ?? -1;
    if (s.scorePercent > prev) bestByPaper.set(s.paperId, s.scorePercent);
  }
  const values = Array.from(bestByPaper.values());
  const avgBest = values.length > 0 ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : 0;

  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    select: { totalStars: true, streakDays: true },
  });

  await prisma.user.update({
    where: { id: params.userId },
    data: {
      bestScorePct: avgBest,
      papersAttempted: values.length,
      totalStars: Math.max(user?.totalStars ?? 0, params.totalStars ?? 0),
      streakDays: Math.max(user?.streakDays ?? 0, params.streakDays ?? 0),
    },
  });

  return { scorePercent, bestScorePct: avgBest, papersAttempted: values.length };
}

const displayName = (u: { name: string | null; email: string }) => u.name?.trim() || u.email.split("@")[0] || "Student";

export async function getLeaderboard(
  currentUserId?: string | null,
  limit = 50,
  period: LeaderboardPeriod = "all",
) {
  if (period === "week" || period === "month") {
    const days = period === "week" ? 7 : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const entries = await prisma.scoreEntry.findMany({
      where: { mode: "exam", createdAt: { gte: since } },
      select: { userId: true, paperId: true, scorePercent: true },
    });

    const perUser = new Map<string, Map<string, number>>();
    for (const e of entries) {
      let byPaper = perUser.get(e.userId);
      if (!byPaper) {
        byPaper = new Map<string, number>();
        perUser.set(e.userId, byPaper);
      }
      const prev = byPaper.get(e.paperId) ?? -1;
      if (e.scorePercent > prev) byPaper.set(e.paperId, e.scorePercent);
    }

    const userIds = Array.from(perUser.keys());
    const users = userIds.length
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: {
            id: true,
            name: true,
            email: true,
            photoUrl: true,
            totalStars: true,
            streakDays: true,
            createdAt: true,
          },
        })
      : [];

    const ranked = users
      .map((u) => {
        const values = Array.from(perUser.get(u.id)?.values() ?? []);
        const avgBest =
          values.length > 0
            ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10
            : 0;
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          photoUrl: u.photoUrl,
          bestScorePct: avgBest,
          papersAttempted: values.length,
          totalStars: u.totalStars,
          streakDays: u.streakDays,
          createdAt: u.createdAt,
        };
      })
      .sort((a, b) => {
        if (b.bestScorePct !== a.bestScorePct) return b.bestScorePct - a.bestScorePct;
        if (b.papersAttempted !== a.papersAttempted) return b.papersAttempted - a.papersAttempted;
        if (b.totalStars !== a.totalStars) return b.totalStars - a.totalStars;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });

    const toEntry = (u: (typeof ranked)[number], idx: number): LeaderboardEntry => ({
      rank: idx + 1,
      userId: u.id,
      name: displayName(u),
      photoUrl: u.photoUrl,
      scorePercent: u.bestScorePct,
      papersAttempted: u.papersAttempted,
      totalStars: u.totalStars,
      streakDays: u.streakDays,
      isMe: Boolean(currentUserId && u.id === currentUserId),
    });

    const top = ranked.slice(0, limit).map(toEntry);
    const myIndex = currentUserId ? ranked.findIndex((u) => u.id === currentUserId) : -1;
    const myRow = myIndex >= 0 ? ranked[myIndex] : undefined;
    const me = myRow ? toEntry(myRow, myIndex) : null;

    return {
      period,
      totalRanked: ranked.length,
      top,
      me,
    };
  }

  const rankedUsers = await prisma.user.findMany({
    where: { OR: [{ papersAttempted: { gt: 0 } }, { totalStars: { gt: 0 } }] },
    orderBy: [{ bestScorePct: "desc" }, { papersAttempted: "desc" }, { totalStars: "desc" }, { createdAt: "asc" }],
    select: {
      id: true,
      name: true,
      email: true,
      photoUrl: true,
      bestScorePct: true,
      papersAttempted: true,
      totalStars: true,
      streakDays: true,
    },
  });

  const toEntry = (u: (typeof rankedUsers)[number], idx: number): LeaderboardEntry => ({
    rank: idx + 1,
    userId: u.id,
    name: displayName(u),
    photoUrl: u.photoUrl,
    scorePercent: u.bestScorePct,
    papersAttempted: u.papersAttempted,
    totalStars: u.totalStars,
    streakDays: u.streakDays,
    isMe: Boolean(currentUserId && u.id === currentUserId),
  });

  const top = rankedUsers.slice(0, limit).map(toEntry);
  const myIndex = currentUserId ? rankedUsers.findIndex((u) => u.id === currentUserId) : -1;
  const myRow = myIndex >= 0 ? rankedUsers[myIndex] : undefined;
  const me = myRow ? toEntry(myRow, myIndex) : null;

  return {
    period,
    totalRanked: rankedUsers.length,
    top,
    me,
  };
}

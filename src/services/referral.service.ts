import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../middleware/error.js";
import { getPricingSettings } from "./settings.service.js";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode(): string {
  const bytes = crypto.randomBytes(6);
  let out = "RAD-";
  for (let i = 0; i < 6; i++) out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length];
  return out;
}

export async function ensureReferralCode(userId: string): Promise<string> {
  const existing = await prisma.user.findUnique({ where: { id: userId }, select: { referralCode: true } });
  if (!existing) throw new HttpError(404, "Account not found");
  if (existing.referralCode) return existing.referralCode;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    try {
      const updated = await prisma.user.update({ where: { id: userId }, data: { referralCode: code } });
      return updated.referralCode!;
    } catch {
      // Collision; retry.
    }
  }
  throw new HttpError(500, "Could not generate a unique referral code");
}

export async function getReferralSummary(userId: string) {
  const [settings, code, user, rewards] = await Promise.all([
    getPricingSettings(),
    ensureReferralCode(userId),
    prisma.user.findUnique({
      where: { id: userId },
      select: { walletPaise: true, bonusDays: true, referredById: true },
    }),
    prisma.referralReward.findMany({
      where: { referrerId: userId },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { referee: { select: { id: true, name: true, email: true } } },
    }),
  ]);
  if (!user) throw new HttpError(404, "Account not found");

  const totalEarnedPaise = rewards.reduce((sum, r) => sum + (r.status === "CREDITED" ? r.bonusPaise : 0), 0);
  const totalBonusDays = rewards.reduce((sum, r) => sum + (r.status === "CREDITED" ? r.bonusDays : 0), 0);

  return {
    enabled: settings.referralEnabled,
    referralCode: code,
    alreadyReferred: Boolean(user.referredById),
    walletPaise: user.walletPaise,
    bonusDays: user.bonusDays,
    bonusPerReferralPaise: settings.referralBonusPaise,
    bonusPerReferralDays: settings.referralBonusDays,
    totalReferrals: rewards.length,
    totalEarnedPaise,
    totalBonusDays,
    referrals: rewards.map((r) => ({
      id: r.id,
      name: r.referee.name || r.referee.email.split("@")[0],
      bonusPaise: r.bonusPaise,
      bonusDays: r.bonusDays,
      status: r.status,
      createdAt: r.createdAt,
      creditedAt: r.creditedAt,
    })),
  };
}

export async function applyReferralCode(userId: string, rawCode: string) {
  const settings = await getPricingSettings();
  if (!settings.referralEnabled) throw new HttpError(400, "Referral bonuses are currently paused");

  const code = rawCode.trim().toUpperCase();
  const [me, referrer] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, referredById: true, name: true, email: true } }),
    prisma.user.findUnique({ where: { referralCode: code }, select: { id: true, name: true, email: true } }),
  ]);

  if (!me) throw new HttpError(404, "Account not found");
  if (me.referredById) throw new HttpError(409, "You have already applied a referral code");
  if (!referrer) throw new HttpError(404, "Referral code not found");
  if (referrer.id === me.id) throw new HttpError(400, "You cannot use your own referral code");

  const bonusPaise = settings.referralBonusPaise;
  const bonusDays = settings.referralBonusDays;
  const now = new Date();
  const refereeLabel = me.name || me.email.split("@")[0];
  const referrerLabel = referrer.name || referrer.email.split("@")[0];

  await prisma.$transaction(async (db) => {
    const claimed = await db.user.updateMany({
      where: { id: me.id, referredById: null },
      data: {
        referredById: referrer.id,
        walletPaise: { increment: bonusPaise },
        bonusDays: { increment: bonusDays },
      },
    });
    if (claimed.count === 0) throw new HttpError(409, "You have already applied a referral code");

    await db.user.update({
      where: { id: referrer.id },
      data: {
        walletPaise: { increment: bonusPaise },
        bonusDays: { increment: bonusDays },
      },
    });

    await db.referralReward.create({
      data: {
        referrerId: referrer.id,
        refereeId: me.id,
        bonusPaise,
        bonusDays,
        status: "CREDITED",
        creditedAt: now,
      },
    });

    await db.walletTransaction.createMany({
      data: [
        {
          userId: me.id,
          type: "REFERRAL_BONUS_REFEREE",
          amountPaise: bonusPaise,
          bonusDays,
          note: `Joined with ${referrerLabel}'s referral code (${code})`,
        },
        {
          userId: referrer.id,
          type: "REFERRAL_BONUS_REFERRER",
          amountPaise: bonusPaise,
          bonusDays,
          note: `${refereeLabel} joined using your referral code`,
        },
      ],
    });
  });

  return getReferralSummary(userId);
}

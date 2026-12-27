import { prisma } from "../lib/prisma.js";

export const DEFAULT_PRICING = {
  id: 1,
  freeStageLimit: 1,
  monthlyAmountPaise: 4900,
  annualAmountPaise: 49900,
  razorpayMonthlyPlanId: null as string | null,
  razorpayAnnualPlanId: null as string | null,
  referralBonusPaise: 1000,
  referralBonusDays: 7,
  referralEnabled: true,
};

export async function getPricingSettings() {
  const row = await prisma.pricingSettings.findUnique({ where: { id: 1 } });
  return row ?? { ...DEFAULT_PRICING, updatedAt: new Date() };
}

export async function updatePricingSettings(data: {
  freeStageLimit?: number;
  monthlyAmountPaise?: number;
  annualAmountPaise?: number;
  razorpayMonthlyPlanId?: string | null;
  razorpayAnnualPlanId?: string | null;
  referralBonusPaise?: number;
  referralBonusDays?: number;
  referralEnabled?: boolean;
}) {
  return prisma.pricingSettings.upsert({
    where: { id: 1 },
    create: { ...DEFAULT_PRICING, ...data },
    update: data,
  });
}

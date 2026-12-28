import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import type { PlanType, SubscriptionStatus } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { sendToAdmins, sendToUser } from "../lib/ws.js";
import { requireAuth } from "../middleware/auth.js";
import { HttpError } from "../middleware/error.js";
import { paymentLimit } from "../middleware/rate-limit.js";
import { paymentReceiptEmail } from "../services/account-emails.js";
import { sendEmail } from "../services/email.service.js";
import {
  cancelRazorpaySubscription,
  createRazorpayOrder,
  createRazorpaySubscription,
  isRazorpayConfigured,
  verifyRazorpayPaymentSignature,
  verifyRazorpaySubscriptionSignature,
  verifyRazorpayWebhookSignature,
} from "../services/razorpay.service.js";
import { getPricingSettings } from "../services/settings.service.js";

export const paymentsRouter = Router();

const fromUnix = (secs?: number | null) => (secs ? new Date(secs * 1000) : null);

const formatDateIN = (date: Date) =>
  date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

const formatRupees = (paise: number) => `₹${(paise / 100).toFixed(paise % 100 === 0 ? 0 : 2)}`;

async function buildAndSendReceipt(params: {
  userId: string;
  paymentId: string;
  referenceId: string;
  plan: PlanType;
  amountPaise: number;
  paidAt: Date;
  expiresAt: Date;
  isAutopay: boolean;
}) {
  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    select: { email: true },
  });
  const receiptNumber = `RG4-${params.paymentId.slice(-8).toUpperCase()}`;
  const receipt = {
    receiptNumber,
    paymentId: params.paymentId,
    referenceId: params.referenceId,
    plan: params.plan,
    amountPaise: params.amountPaise,
    paidAt: params.paidAt.toISOString(),
    expiresAt: params.expiresAt.toISOString(),
    isAutopay: params.isAutopay,
    email: user?.email ?? null,
    emailSent: false,
  };

  if (user?.email) {
    const emailMsg = paymentReceiptEmail({
      receiptNumber,
      paymentId: params.paymentId,
      planLabel: params.plan === "ANNUAL" ? "Annual Pro (365 Days)" : "Monthly Pro (30 Days)",
      amountRupees: formatRupees(params.amountPaise),
      billingMode: params.isAutopay ? "Autopay" : "One-time",
      paidDate: formatDateIN(params.paidAt),
      expiresDate: formatDateIN(params.expiresAt),
    });
    // Send asynchronously so SMTP hiccups never fail a verified payment.
    sendEmail({ to: user.email, ...emailMsg }).catch((err) => {
      console.warn("Could not send payment receipt email:", err?.message ?? err);
    });
    receipt.emailSent = true;
  }

  return receipt;
}

/** Public pricing config so the mobile app always reflects Admin settings. */
paymentsRouter.get("/pricing", async (_req, res) => {
  const s = await getPricingSettings();
  res.json({
    freeStageLimit: s.freeStageLimit,
    monthlyAmountPaise: s.monthlyAmountPaise,
    annualAmountPaise: s.annualAmountPaise,
    autopayMonthlyAvailable: Boolean(s.razorpayMonthlyPlanId),
    autopayAnnualAvailable: Boolean(s.razorpayAnnualPlanId),
    referralBonusPaise: s.referralBonusPaise,
    referralBonusDays: s.referralBonusDays,
    referralEnabled: s.referralEnabled,
    razorpayReady: isRazorpayConfigured(),
    razorpayKeyId: env.RAZORPAY_KEY_ID || null,
  });
});

/** Current student's entitlement, wallet balance, and latest subscription. */
paymentsRouter.get("/status", requireAuth, async (_req, res) => {
  const userId = res.locals.userId;
  const [settings, user, subscription] = await Promise.all([
    getPricingSettings(),
    prisma.user.findUnique({
      where: { id: userId },
      select: { isPremium: true, premiumUntil: true, walletPaise: true, bonusDays: true },
    }),
    prisma.subscription.findFirst({
      where: { userId },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  if (!user) throw new HttpError(404, "Account not found");

  const active = Boolean(user.isPremium && (!user.premiumUntil || user.premiumUntil > new Date()));
  res.json({
    isPremium: active,
    premiumUntil: user.premiumUntil,
    walletPaise: user.walletPaise,
    bonusDays: user.bonusDays,
    freeStageLimit: settings.freeStageLimit,
    monthlyAmountPaise: settings.monthlyAmountPaise,
    annualAmountPaise: settings.annualAmountPaise,
    autopayMonthlyAvailable: Boolean(settings.razorpayMonthlyPlanId),
    autopayAnnualAvailable: Boolean(settings.razorpayAnnualPlanId),
    razorpayReady: isRazorpayConfigured(),
    razorpayKeyId: env.RAZORPAY_KEY_ID || null,
    subscription: subscription
      ? {
          id: subscription.id,
          plan: subscription.plan,
          status: subscription.status,
          amountPaise: subscription.amountPaise,
          isAutopay: Boolean(subscription.razorpaySubscriptionId),
          razorpaySubscriptionId: subscription.razorpaySubscriptionId,
          currentStart: subscription.currentStart,
          currentEnd: subscription.currentEnd,
          chargeAt: subscription.chargeAt,
          paidCount: subscription.paidCount,
          cancelledAt: subscription.cancelledAt,
        }
      : null,
  });
});

// ---- One-time Order Checkout ----

const createOrderBody = z.object({
  plan: z.enum(["MONTHLY", "ANNUAL"]),
  useWallet: z.boolean().default(true),
});

paymentsRouter.post("/create-order", requireAuth, paymentLimit, async (req, res) => {
  const userId = res.locals.userId;
  const { plan, useWallet } = createOrderBody.parse(req.body);
  const [settings, user] = await Promise.all([
    getPricingSettings(),
    prisma.user.findUnique({ where: { id: userId }, select: { walletPaise: true, bonusDays: true } }),
  ]);
  if (!user) throw new HttpError(404, "Account not found");

  const baseAmount = plan === "ANNUAL" ? settings.annualAmountPaise : settings.monthlyAmountPaise;
  const maxWalletDiscount = Math.max(0, baseAmount - 100);
  const walletUsedPaise = useWallet ? Math.min(user.walletPaise, maxWalletDiscount) : 0;
  const payablePaise = baseAmount - walletUsedPaise;

  const receipt = `rg4_${plan.toLowerCase()}_${Date.now()}`;
  const order = await createRazorpayOrder({
    amountPaise: payablePaise,
    receipt,
    notes: { userId, plan, walletUsedPaise: String(walletUsedPaise) },
  });

  await prisma.$transaction(async (db) => {
    const sub = await db.subscription.create({
      data: {
        userId,
        plan,
        status: "CREATED",
        razorpayOrderId: order.id,
        amountPaise: baseAmount,
      },
    });
    await db.payment.create({
      data: {
        userId,
        subscriptionId: sub.id,
        plan,
        razorpayOrderId: order.id,
        amountPaise: payablePaise,
        walletUsedPaise,
        currency: order.currency,
        status: "CREATED",
      },
    });
  });

  res.json({
    keyId: env.RAZORPAY_KEY_ID,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    plan,
    baseAmountPaise: baseAmount,
    walletUsedPaise,
  });
});

// ---- Razorpay Autopay (Recurring Subscription) Checkout ----

const createSubscriptionBody = z.object({
  plan: z.enum(["MONTHLY", "ANNUAL"]),
});

paymentsRouter.post("/create-subscription", requireAuth, paymentLimit, async (req, res) => {
  const userId = res.locals.userId;
  const { plan } = createSubscriptionBody.parse(req.body);
  const settings = await getPricingSettings();

  const planId = plan === "ANNUAL" ? settings.razorpayAnnualPlanId : settings.razorpayMonthlyPlanId;
  if (!planId) {
    throw new HttpError(
      400,
      `Autopay is not configured for the ${plan.toLowerCase()} plan yet. Add the Razorpay Plan ID in Admin → Pricing.`,
      "AUTOPAY_NOT_CONFIGURED",
    );
  }
  const amountPaise = plan === "ANNUAL" ? settings.annualAmountPaise : settings.monthlyAmountPaise;
  const totalCount = plan === "ANNUAL" ? 10 : 120; // up to 10 years

  const rzpSub = await createRazorpaySubscription({
    planId,
    totalCount,
    notes: { userId, plan },
  });

  await prisma.subscription.create({
    data: {
      userId,
      plan,
      status: "CREATED",
      razorpaySubscriptionId: rzpSub.id,
      amountPaise,
      chargeAt: fromUnix(rzpSub.charge_at),
      paidCount: rzpSub.paid_count ?? 0,
    },
  });

  res.json({
    keyId: env.RAZORPAY_KEY_ID,
    subscriptionId: rzpSub.id,
    amount: amountPaise,
    currency: "INR",
    plan,
  });
});

const verifySubscriptionBody = z.object({
  razorpay_subscription_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

paymentsRouter.post("/verify-subscription", requireAuth, paymentLimit, async (req, res) => {
  const body = verifySubscriptionBody.parse(req.body);
  const valid = verifyRazorpaySubscriptionSignature({
    subscriptionId: body.razorpay_subscription_id,
    paymentId: body.razorpay_payment_id,
    signature: body.razorpay_signature,
  });
  if (!valid) throw new HttpError(400, "Invalid Razorpay subscription signature", "INVALID_SIGNATURE");

  const updated = await activateSubscriptionPayment({
    razorpaySubscriptionId: body.razorpay_subscription_id,
    paymentId: body.razorpay_payment_id,
    signature: body.razorpay_signature,
  });
  const receipt = await buildAndSendReceipt({
    userId: updated.userId,
    paymentId: body.razorpay_payment_id,
    referenceId: body.razorpay_subscription_id,
    plan: updated.plan as PlanType,
    amountPaise: updated.amountPaise,
    paidAt: new Date(),
    expiresAt: updated.currentEnd ?? new Date(Date.now() + (updated.plan === "ANNUAL" ? 365 : 30) * 86_400_000),
    isAutopay: true,
  });
  sendToUser(updated.userId, "subscription:active", { subscriptionId: body.razorpay_subscription_id, plan: updated.plan });
  sendToAdmins("subscription:active", { subscriptionId: body.razorpay_subscription_id, plan: updated.plan });

  res.json({ ok: true, receipt });
});

paymentsRouter.post("/cancel-subscription", requireAuth, paymentLimit, async (_req, res) => {
  const userId = res.locals.userId;
  const sub = await prisma.subscription.findFirst({
    where: { userId, status: { in: ["ACTIVE", "PENDING", "CREATED"] }, razorpaySubscriptionId: { not: null } },
    orderBy: { createdAt: "desc" },
  });
  if (!sub || !sub.razorpaySubscriptionId) {
    throw new HttpError(404, "No active autopay subscription found", "NO_ACTIVE_SUBSCRIPTION");
  }

  await cancelRazorpaySubscription(sub.razorpaySubscriptionId);
  const now = new Date();
  await prisma.$transaction([
    prisma.subscription.update({
      where: { id: sub.id },
      data: { status: "CANCELLED", cancelledAt: now },
    }),
    prisma.user.update({
      where: { id: userId },
      data: { isPremium: false },
    }),
  ]);
  sendToUser(userId, "subscription:cancelled", { subscriptionId: sub.razorpaySubscriptionId });
  sendToAdmins("subscription:cancelled", { subscriptionId: sub.razorpaySubscriptionId });

  res.json({ ok: true });
});

// ---- Order verification & activation ----

const verifyBody = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

async function activatePayment(params: {
  orderId: string;
  paymentId: string;
  signature?: string;
  method?: string;
}) {
  const payment = await prisma.payment.findUnique({ where: { razorpayOrderId: params.orderId } });
  if (!payment) throw new HttpError(404, "Payment order not found");
  if (payment.status === "CAPTURED") return payment;

  const now = new Date();
  const baseDays = payment.plan === "ANNUAL" ? 365 : 30;

  return prisma.$transaction(async (db) => {
    const user = await db.user.findUnique({
      where: { id: payment.userId },
      select: { premiumUntil: true, bonusDays: true, walletPaise: true },
    });
    const extraDays = user?.bonusDays ?? 0;
    const startFrom = user?.premiumUntil && user.premiumUntil > now ? user.premiumUntil : now;
    const currentEnd = new Date(startFrom.getTime() + (baseDays + extraDays) * 86_400_000);

    const updatedPayment = await db.payment.update({
      where: { id: payment.id },
      data: {
        razorpayPaymentId: params.paymentId,
        razorpaySignature: params.signature ?? payment.razorpaySignature,
        method: params.method ?? payment.method,
        status: "CAPTURED",
        paidAt: now,
      },
    });

    if (payment.subscriptionId) {
      await db.subscription.update({
        where: { id: payment.subscriptionId },
        data: { status: "ACTIVE", currentStart: now, currentEnd, activatedAt: now, paidCount: 1 },
      });
    }

    const walletToDeduct = Math.min(payment.walletUsedPaise, user?.walletPaise ?? 0);
    await db.user.update({
      where: { id: payment.userId },
      data: {
        isPremium: true,
        premiumUntil: currentEnd,
        walletPaise: { decrement: walletToDeduct },
        bonusDays: 0,
      },
    });

    if (walletToDeduct > 0 || extraDays > 0) {
      await db.walletTransaction.create({
        data: {
          userId: payment.userId,
          type: "SUBSCRIPTION_DISCOUNT",
          amountPaise: -walletToDeduct,
          bonusDays: -extraDays,
          note: `Applied on ${payment.plan} plan purchase (${params.paymentId})`,
        },
      });
    }

    return updatedPayment;
  });
}

async function activateSubscriptionPayment(params: {
  razorpaySubscriptionId: string;
  paymentId: string;
  amountPaise?: number;
  method?: string;
  signature?: string;
  currentStart?: Date | null;
  currentEnd?: Date | null;
  chargeAt?: Date | null;
  paidCount?: number;
}) {
  const sub = await prisma.subscription.findUnique({ where: { razorpaySubscriptionId: params.razorpaySubscriptionId } });
  if (!sub) throw new HttpError(404, "Subscription not found");

  const now = new Date();
  const baseDays = sub.plan === "ANNUAL" ? 365 : 30;
  const amountPaise = params.amountPaise ?? sub.amountPaise;

  return prisma.$transaction(async (db) => {
    const existing = await db.payment.findUnique({ where: { razorpayPaymentId: params.paymentId } });
    if (!existing) {
      await db.payment.create({
        data: {
          userId: sub.userId,
          subscriptionId: sub.id,
          plan: sub.plan as PlanType,
          razorpayPaymentId: params.paymentId,
          razorpaySignature: params.signature,
          amountPaise,
          currency: "INR",
          status: "CAPTURED",
          method: params.method,
          paidAt: now,
        },
      });
    }

    const nextEnd = params.currentEnd ?? new Date(now.getTime() + baseDays * 86_400_000);
    const updatedSub = await db.subscription.update({
      where: { id: sub.id },
      data: {
        status: "ACTIVE",
        currentStart: params.currentStart ?? now,
        currentEnd: nextEnd,
        chargeAt: params.chargeAt ?? sub.chargeAt,
        paidCount: params.paidCount ?? (existing ? sub.paidCount : sub.paidCount + 1),
        activatedAt: sub.activatedAt ?? now,
      },
    });

    await db.user.update({
      where: { id: sub.userId },
      data: { isPremium: true, premiumUntil: nextEnd },
    });

    return updatedSub;
  });
}

paymentsRouter.post("/verify", requireAuth, paymentLimit, async (req, res) => {
  const body = verifyBody.parse(req.body);
  const valid = verifyRazorpayPaymentSignature({
    orderId: body.razorpay_order_id,
    paymentId: body.razorpay_payment_id,
    signature: body.razorpay_signature,
  });
  if (!valid) throw new HttpError(400, "Invalid Razorpay payment signature", "INVALID_SIGNATURE");

  const updated = await activatePayment({
    orderId: body.razorpay_order_id,
    paymentId: body.razorpay_payment_id,
    signature: body.razorpay_signature,
  });
  const user = await prisma.user.findUnique({
    where: { id: updated.userId },
    select: { premiumUntil: true },
  });
  const receipt = await buildAndSendReceipt({
    userId: updated.userId,
    paymentId: body.razorpay_payment_id,
    referenceId: body.razorpay_order_id,
    plan: updated.plan as PlanType,
    amountPaise: updated.amountPaise,
    paidAt: updated.paidAt ?? new Date(),
    expiresAt: user?.premiumUntil ?? new Date(Date.now() + (updated.plan === "ANNUAL" ? 365 : 30) * 86_400_000),
    isAutopay: false,
  });
  sendToUser(updated.userId, "payment:captured", { orderId: updated.razorpayOrderId, plan: updated.plan, amountPaise: updated.amountPaise });
  sendToAdmins("payment:captured", { orderId: updated.razorpayOrderId, plan: updated.plan, amountPaise: updated.amountPaise });

  res.json({ ok: true, receipt });
});

// ---- Razorpay Webhook Lifecycle ----

const SUB_STATUS_MAP: Record<string, SubscriptionStatus> = {
  "subscription.activated": "ACTIVE",
  "subscription.pending": "PENDING",
  "subscription.halted": "HALTED",
  "subscription.cancelled": "CANCELLED",
  "subscription.completed": "COMPLETED",
};

/** Razorpay webhook receiver for server-to-server payment & autopay subscription events. */
export const razorpayWebhookHandler: RequestHandler = async (req, res) => {
  if (env.NODE_ENV === "production" && !env.RAZORPAY_WEBHOOK_SECRET) {
    throw new HttpError(503, "Webhook secret is not configured", "WEBHOOK_NOT_CONFIGURED");
  }
  const signature = String(req.headers["x-razorpay-signature"] ?? "");
  const rawBody = (req as typeof req & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
  if (env.RAZORPAY_WEBHOOK_SECRET && !verifyRazorpayWebhookSignature(rawBody, signature)) {
    throw new HttpError(400, "Invalid webhook signature", "INVALID_SIGNATURE");
  }

  const body = req.body as {
    event?: string;
    payload?: {
      payment?: { entity?: { id?: string; order_id?: string; amount?: number; method?: string; error_description?: string } };
      subscription?: {
        entity?: {
          id?: string;
          current_start?: number;
          current_end?: number;
          charge_at?: number;
          paid_count?: number;
        };
      };
    };
  };

  const event = body.event ?? "";
  const payEntity = body.payload?.payment?.entity;
  const subEntity = body.payload?.subscription?.entity;

  if (event === "payment.captured" && payEntity?.order_id && payEntity?.id) {
    const updated = await activatePayment({ orderId: payEntity.order_id, paymentId: payEntity.id, method: payEntity.method });
    sendToUser(updated.userId, "payment:captured", { orderId: updated.razorpayOrderId, plan: updated.plan, amountPaise: updated.amountPaise });
    sendToAdmins("payment:captured", { orderId: updated.razorpayOrderId, plan: updated.plan, amountPaise: updated.amountPaise });
  } else if (event === "payment.failed" && payEntity?.order_id) {
    await prisma.payment.updateMany({
      where: { razorpayOrderId: payEntity.order_id, status: "CREATED" },
      data: { status: "FAILED", errorDescription: payEntity.error_description ?? "Payment failed" },
    });
    sendToAdmins("payment:failed", { orderId: payEntity.order_id, reason: payEntity.error_description ?? "Payment failed" });
  } else if (event === "subscription.charged" && subEntity?.id && payEntity?.id) {
    const updated = await activateSubscriptionPayment({
      razorpaySubscriptionId: subEntity.id,
      paymentId: payEntity.id,
      amountPaise: payEntity.amount,
      method: payEntity.method,
      currentStart: fromUnix(subEntity.current_start),
      currentEnd: fromUnix(subEntity.current_end),
      chargeAt: fromUnix(subEntity.charge_at),
      paidCount: subEntity.paid_count,
    });
    sendToUser(updated.userId, "subscription:charged", { subscriptionId: subEntity.id, paidCount: updated.paidCount });
    sendToAdmins("subscription:charged", { subscriptionId: subEntity.id, paidCount: updated.paidCount });
  } else if (event in SUB_STATUS_MAP && subEntity?.id) {
    const nextStatus = SUB_STATUS_MAP[event]!;
    const sub = await prisma.subscription.findUnique({ where: { razorpaySubscriptionId: subEntity.id } });
    if (sub) {
      const revoked = nextStatus === "HALTED" || nextStatus === "CANCELLED" || nextStatus === "COMPLETED";
      await prisma.$transaction([
        prisma.subscription.update({
          where: { id: sub.id },
          data: {
            status: nextStatus,
            chargeAt: fromUnix(subEntity.charge_at) ?? sub.chargeAt,
            currentEnd: fromUnix(subEntity.current_end) ?? sub.currentEnd,
            paidCount: subEntity.paid_count ?? sub.paidCount,
            ...(nextStatus === "CANCELLED" ? { cancelledAt: new Date() } : {}),
          },
        }),
        ...(revoked
          ? [prisma.user.update({ where: { id: sub.userId }, data: { isPremium: false } })]
          : nextStatus === "ACTIVE"
            ? [prisma.user.update({ where: { id: sub.userId }, data: { isPremium: true } })]
            : []),
      ]);
      sendToUser(sub.userId, `subscription:${nextStatus.toLowerCase()}`, { subscriptionId: subEntity.id });
      sendToAdmins(`subscription:${nextStatus.toLowerCase()}`, { subscriptionId: subEntity.id });
    }
  }

  res.json({ received: true });
};

paymentsRouter.post("/webhook", razorpayWebhookHandler);

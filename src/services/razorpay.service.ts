import crypto from "node:crypto";
import { env } from "../config/env.js";
import { HttpError } from "../middleware/error.js";

const BASE = "https://api.razorpay.com/v1";
const TIMEOUT_MS = 10_000;

export const isRazorpayConfigured = () => Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

function authHeader() {
  return `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64")}`;
}

export type RazorpayOrder = {
  id: string;
  amount: number;
  currency: string;
  receipt: string;
  status: string;
};

export async function createRazorpayOrder(params: {
  amountPaise: number;
  currency?: string;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrder> {
  if (!isRazorpayConfigured()) {
    throw new HttpError(503, "Razorpay is not configured on the server yet.", "RAZORPAY_NOT_CONFIGURED");
  }

  let response: Response;
  try {
    response = await fetch(`${BASE}/orders`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: authHeader(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: params.amountPaise,
        currency: params.currency ?? "INR",
        receipt: params.receipt.slice(0, 40),
        notes: params.notes,
      }),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new HttpError(
      timedOut ? 504 : 502,
      timedOut ? "Razorpay timed out. Please try again." : "Could not reach Razorpay. Please try again.",
      "RAZORPAY_UNAVAILABLE",
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error("Razorpay order error:", response.status, body);
    throw new HttpError(502, "Razorpay order creation failed. Please try again.", "RAZORPAY_ERROR");
  }
  return (await response.json()) as RazorpayOrder;
}

export function verifyRazorpayPaymentSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  const payload = `${params.orderId}|${params.paymentId}`;
  const expected = crypto.createHmac("sha256", env.RAZORPAY_KEY_SECRET).update(payload).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(params.signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
  if (!env.RAZORPAY_WEBHOOK_SECRET || !signature) return false;
  const expected = crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type RazorpaySubscription = {
  id: string;
  plan_id: string;
  status: string;
  current_start?: number | null;
  current_end?: number | null;
  charge_at?: number | null;
  paid_count?: number;
};

export async function createRazorpaySubscription(params: {
  planId: string;
  totalCount: number;
  notes?: Record<string, string>;
}): Promise<RazorpaySubscription> {
  if (!isRazorpayConfigured()) {
    throw new HttpError(503, "Razorpay is not configured on the server yet.", "RAZORPAY_NOT_CONFIGURED");
  }

  let response: Response;
  try {
    response = await fetch(`${BASE}/subscriptions`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: authHeader(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        plan_id: params.planId,
        total_count: params.totalCount,
        customer_notify: 1,
        notes: params.notes,
      }),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new HttpError(
      timedOut ? 504 : 502,
      timedOut ? "Razorpay timed out. Please try again." : "Could not reach Razorpay. Please try again.",
      "RAZORPAY_UNAVAILABLE",
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error("Razorpay subscription error:", response.status, body);
    throw new HttpError(502, "Razorpay autopay setup failed. Check your Plan ID.", "RAZORPAY_ERROR");
  }
  return (await response.json()) as RazorpaySubscription;
}

export async function cancelRazorpaySubscription(subscriptionId: string): Promise<void> {
  if (!isRazorpayConfigured()) {
    throw new HttpError(503, "Razorpay is not configured on the server yet.", "RAZORPAY_NOT_CONFIGURED");
  }
  const response = await fetch(`${BASE}/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({ cancel_at_cycle_end: 0 }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error("Razorpay cancel error:", response.status, body);
    throw new HttpError(502, "Could not cancel autopay with Razorpay.", "RAZORPAY_ERROR");
  }
}

export function verifyRazorpaySubscriptionSignature(params: {
  subscriptionId: string;
  paymentId: string;
  signature: string;
}): boolean {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  const payload = `${params.paymentId}|${params.subscriptionId}`;
  const expected = crypto.createHmac("sha256", env.RAZORPAY_KEY_SECRET).update(payload).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(params.signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

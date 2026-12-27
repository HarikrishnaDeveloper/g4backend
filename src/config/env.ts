import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((value) => value.split(",").map((o) => o.trim()).filter(Boolean)),
  DATABASE_URL: z.string().min(1),
  SMTP_HOST: z.string().default("email-smtp.ap-southeast-2.amazonaws.com"),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.stringbool().default(false),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  SMTP_FROM: z.string().default(""),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:4000").transform((url) => url.replace(/\/+$/, "")),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  FIREBASE_PROJECT_ID: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  RAZORPAY_KEY_ID: z.string().default(""),
  RAZORPAY_KEY_SECRET: z.string().default(""),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(""),
}).refine((e) => e.NODE_ENV !== "production" || e.PUBLIC_URL.startsWith("https://"), {
  path: ["PUBLIC_URL"],
  message: "must be the public https address in production, because emailed links use it",
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment variables:\n" + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;

import { createTransport } from "nodemailer";
import { env } from "../config/env.js";

export const transport = createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_SECURE,
  requireTLS: true, // never send the password over an unencrypted connection
  auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
});

export interface EmailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
}

/** Sends an email through Amazon SES and returns the server's reply, which includes the SES message ID. */
export async function sendEmail(message: EmailMessage) {
  if (!env.SMTP_USER || !env.SMTP_PASS || !env.SMTP_FROM) {
    throw new Error("SMTP_USER, SMTP_PASS and SMTP_FROM must be set to send email");
  }
  const result = await transport.sendMail({ from: env.SMTP_FROM, ...message });
  return result.response;
}

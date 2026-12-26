import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { env } from "../config/env.js";

const ses = new SESv2Client({ region: env.AWS_REGION });

export interface EmailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
}

/** Sends an email through Amazon SES and returns the SES message id. */
export async function sendEmail({ to, subject, text, html }: EmailMessage) {
  if (!env.EMAIL_FROM) {
    throw new Error("EMAIL_FROM is not set; email sending is disabled");
  }

  const result = await ses.send(
    new SendEmailCommand({
      FromEmailAddress: env.EMAIL_FROM,
      Destination: { ToAddresses: Array.isArray(to) ? to : [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: text, Charset: "UTF-8" },
            ...(html ? { Html: { Data: html, Charset: "UTF-8" } } : {}),
          },
        },
      },
    }),
  );
  return result.MessageId;
}

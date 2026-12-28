import { type EmailMessage } from "./email.service.js";
import { LINK_MINUTES } from "./email-link.service.js";

// The name a student typed is left out on purpose: anyone can register someone
// else's address, and could use the name to send that person their own message.

type Content = { subject: string; heading: string; body: string; button?: { label: string; link: string }; note: string };

const NAVY = "#002F56";
const ORANGE = "#E05000";
const font = "font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif";

function render({ subject, heading, body, button, note }: Content): Omit<EmailMessage, "to"> {
  const text = [heading, body, button && `${button.label}: ${button.link}`, note, "Radience Group 4"]
    .filter(Boolean)
    .join("\n\n");
  const action = button
    ? `<tr><td style="padding:8px 32px 24px"><a href="${button.link}" style="display:inline-block;background:${NAVY};color:#ffffff;${font};font-size:16px;font-weight:600;text-decoration:none;padding:14px 28px;border-radius:8px">${button.label}</a></td></tr>
<tr><td style="padding:0 32px 24px;${font};font-size:13px;line-height:20px;color:#5b6470">If the button does not work, copy this link into your browser:<br><a href="${button.link}" style="color:${NAVY};word-break:break-all">${button.link}</a></td></tr>`
    : "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;background:#f3f5f8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f8"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;border-top:6px solid ${ORANGE}">
<tr><td style="padding:28px 32px 0;${font};font-size:15px;font-weight:800;letter-spacing:1px;color:${NAVY}">RADIENCE <span style="color:${ORANGE}">GROUP 4</span></td></tr>
<tr><td style="padding:20px 32px 0;${font};font-size:24px;line-height:32px;font-weight:700;color:#111111">${heading}</td></tr>
<tr><td style="padding:12px 32px 16px;${font};font-size:16px;line-height:25px;color:#333b45">${body}</td></tr>
${action}
<tr><td style="padding:18px 32px 28px;border-top:1px solid #e6e9ee;${font};font-size:13px;line-height:20px;color:#5b6470">${note}</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

export const verificationEmail = (link: string) =>
  render({
    subject: "Confirm your email for Radience Group 4",
    heading: "Confirm your email",
    body: `Confirm this address to finish creating your student account. The link works once and expires in ${LINK_MINUTES} minutes.`,
    button: { label: "Confirm email", link },
    note: "If you did not create an account, ignore this email and do not press the button.",
  });

export const resetEmail = (link: string) =>
  render({
    subject: "Reset your Radience Group 4 password",
    heading: "Choose a new password",
    body: `We received a request to reset your password. The link works once and expires in ${LINK_MINUTES} minutes.`,
    button: { label: "Choose a new password", link },
    note: "If you did not ask for this, ignore this email. Your password has not changed.",
  });

export const accountExistsEmail = () =>
  render({
    subject: "You already have a Radience Group 4 account",
    heading: "You already have an account",
    body: "Someone tried to create an account with this email address, but you already have one. Sign in with Google or your password. If you do not remember a password, use “Forgot password” in the app.",
    note: "If this was not you, you can ignore this email. Nothing has changed.",
  });

export const passwordChangedEmail = () =>
  render({
    subject: "Your Radience Group 4 password was changed",
    heading: "Your password was changed",
    body: "You have been signed out on all devices. Sign in again with your new password.",
    note: "If you did not do this, use “Forgot password” in the app straight away to choose a new one.",
  });

export function paymentReceiptEmail(params: {
  receiptNumber: string;
  paymentId: string;
  planLabel: string;
  amountRupees: string;
  billingMode: "One-time" | "Autopay";
  paidDate: string;
  expiresDate: string;
}) {
  const rows = [
    ["Receipt No.", params.receiptNumber],
    ["Payment ID", params.paymentId],
    ["Plan", params.planLabel],
    ["Billing", params.billingMode],
    ["Amount Paid", params.amountRupees],
    ["Paid On", params.paidDate],
    ["Valid Until", params.expiresDate],
  ];
  const text = [
    "Payment Receipt — Radience Group 4 Pro",
    "Thank you for upgrading! All TNPSC Group 4 practice stages, previous-year papers, and rankings are unlocked.",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "Keep this email for your records.",
  ].join("\n");

  const tableRows = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid #e6e9ee;${font};font-size:14px;color:#5b6470">${k}</td>` +
        `<td align="right" style="padding:8px 0;border-bottom:1px solid #e6e9ee;${font};font-size:14px;font-weight:700;color:#111111">${v}</td></tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment Receipt — Radience Group 4</title></head>
<body style="margin:0;background:#f3f5f8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f8"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;border-top:6px solid ${ORANGE}">
<tr><td style="padding:28px 32px 0;${font};font-size:15px;font-weight:800;letter-spacing:1px;color:${NAVY}">RADIENCE <span style="color:${ORANGE}">GROUP 4</span></td></tr>
<tr><td style="padding:20px 32px 0;${font};font-size:24px;line-height:32px;font-weight:700;color:#111111">Payment Receipt</td></tr>
<tr><td style="padding:8px 32px 16px;${font};font-size:15px;line-height:22px;color:#333b45">Thank you for subscribing to <strong>Radience Group 4 Pro</strong>. Your full access is active.</td></tr>
<tr><td style="padding:0 32px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${tableRows}</table></td></tr>
<tr><td style="padding:18px 32px 28px;border-top:1px solid #e6e9ee;${font};font-size:13px;line-height:20px;color:#5b6470">Keep this receipt for your records. For support, reply to this email or contact Radience Group 4 support.</td></tr>
</table></td></tr></table></body></html>`;

  return {
    subject: `Payment Receipt (${params.amountRupees}) — Radience Group 4 Pro`,
    text,
    html,
  };
}

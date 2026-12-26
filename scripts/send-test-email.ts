// npm run email:test -- someone@example.com
import { sendEmail } from "../src/services/email.service.js";

const to = process.argv[2];
if (!to) {
  console.error("Usage: npm run email:test -- someone@example.com");
  process.exit(1);
}

try {
  const reply = await sendEmail({
    to,
    subject: "Radience Group 4 test email",
    text: "Email from the Radience Group 4 backend is working.",
  });
  console.log(`Accepted by SES for ${to}: ${reply}`);
} catch (error) {
  console.error("Not sent:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

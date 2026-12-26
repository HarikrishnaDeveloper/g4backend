// Imported first by tests. Replaces the real mail settings, so a test can never send email through SES.
process.env.SMTP_HOST = "localhost";
process.env.SMTP_USER = "test";
process.env.SMTP_PASS = "test";
process.env.SMTP_FROM = "Test <test@example.test>";
process.env.PUBLIC_URL = "http://localhost:4000";

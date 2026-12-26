import { Router } from "express";
import helmet from "helmet";
import { env } from "../config/env.js";

// The pages that emailed links open. Opening one changes nothing; the student
// has to press the button. Mail scanners open links, and would use them up.

const page = (title: string, intro: string, form: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title} · Radience Group 4</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f5f8;font:16px/1.55 system-ui,sans-serif;color:#111}
main{box-sizing:border-box;width:min(420px,calc(100% - 32px));padding:32px;background:#fff;border-radius:12px;border-top:6px solid #e05000}
b{color:#002f56;letter-spacing:1px;font-size:14px}h1{font-size:24px;margin:16px 0 8px}p{margin:0 0 20px;color:#333b45}
label{display:block;font-weight:600;margin-bottom:6px}
input{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #9aa3ad;border-radius:8px;margin-bottom:16px}
button{width:100%;padding:14px;font:inherit;font-weight:600;color:#fff;background:#002f56;border:0;border-radius:8px;cursor:pointer}
button:disabled{opacity:.5}:focus-visible{outline:3px solid #e05000;outline-offset:2px}#message:empty{display:none}#message{margin:16px 0 0}
</style></head><body><main><b>RADIENCE GROUP 4</b><h1>${title}</h1><p id="intro">${intro}</p>
${form}<p id="message" role="status"></p></main><script src="/account-pages.js"></script></body></html>`;

const VERIFY = page(
  "Confirm your email",
  "Press the button to finish creating your student account.",
  `<form data-api="/api/auth/verify-email" data-done="Your email is confirmed. Go back to the app and sign in."><button>Confirm email</button></form>`,
);
const RESET = page(
  "Choose a new password",
  "Use at least 8 characters. You will be signed out on all devices.",
  `<form data-api="/api/auth/reset-password" data-done="Your password is changed. Go back to the app and sign in.">
<label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required><button>Save password</button></form>`,
);

const SCRIPT = `const token = new URLSearchParams(location.hash.slice(1)).get("token");
history.replaceState(null, "", location.pathname); // keep the token out of browser history
const form = document.querySelector("form");
const button = form.querySelector("button");
const message = document.getElementById("message");
const INVALID = "This link is invalid or has expired. Ask for a new one in the app.";
const finish = (text) => { form.hidden = true; document.getElementById("intro").hidden = true; message.textContent = text; };
if (!token) finish(INVALID);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  message.textContent = "";
  try {
    const res = await fetch(form.dataset.api, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, ...Object.fromEntries(new FormData(form)) }),
    });
    if (res.ok) return finish(form.dataset.done);
    const { code } = await res.json();
    if (code === "INVALID_LINK") return finish(INVALID);
    message.textContent = res.status === 429 ? "Too many attempts. Please wait a few minutes." : "Something went wrong. Please try again.";
  } catch {
    message.textContent = "No connection. Please try again.";
  }
  button.disabled = false;
});
`;

export const accountPagesRouter = Router();

// helmet's default policy forces https, which breaks testing on a phone over http.
const policy = helmet.contentSecurityPolicy({
  directives: { upgradeInsecureRequests: env.NODE_ENV === "production" ? [] : null },
});

accountPagesRouter.get("/verify-email", policy, (_req, res) => {
  res.set("Cache-Control", "no-store").type("html").send(VERIFY);
});
accountPagesRouter.get("/reset-password", policy, (_req, res) => {
  res.set("Cache-Control", "no-store").type("html").send(RESET);
});
accountPagesRouter.get("/account-pages.js", (_req, res) => {
  res.type("js").send(SCRIPT);
});

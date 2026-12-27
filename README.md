# Radience Group 4 Backend

Express, TypeScript, Prisma and PostgreSQL.

```sh
npm install
cp .env.example .env   # then set JWT_SECRET, see the comment in the file
npm run db:up
npm run db:generate
npm run db:deploy
npm run import:questions -- "C:/path/to/question-bank.xlsx"
npm run dev
```

## Question import

`import:questions` replaces all questions in the database with the workbook's contents. If anything in the
workbook is invalid, nothing changes. Add `--verified-only` to leave out practice questions still marked
"To verify against textbook".

Stages are rebuilt on each import (about 10 questions each, easy to hard within a topic), so adding or
removing questions can move others between stages. The workbook is never committed.

Day to day, use the admin panel's Import page instead: it adds or updates one category or paper, and shows the
changes before saving them.

## Admin panel accounts

Admins are separate from students, and all have the same rights. After the first one, add others in the panel. This creates one and prints its password; for an existing username it sets a new
password and signs them out everywhere:

```sh
npm run admin:create -- <username>            # development
node dist/scripts/create-admin.js <username>  # server, after npm run build
```

Everything under `/api/admin` except `/login` needs an admin session, which lasts 12 hours. Only a hash of the session
token is stored. Every change is written to the `AdminActivity` table, shown on the panel's Activity page; deleted
students appear there by ID only. If nginx is in front, set `client_max_body_size 25m` and `proxy_read_timeout 180s` for imports.

## API

| Route | Returns |
| --- | --- |
| `GET /api/categories` | Syllabus units with their topics and stage counts |
| `GET /api/topics/:id/stages/:stage` | One practice stage with answers and explanations |
| `GET /api/papers` | Previous-year papers |
| `GET /api/papers/:id` | One paper with its questions |
| `POST /api/auth/firebase` | Signs a student in, creating the account the first time |
| `POST /api/auth/register` | `202`; creates an unverified account and emails a link |
| `POST /api/auth/verify-email` | `204`; confirms the email |
| `POST /api/auth/resend-verification` | `202`; emails a new link |
| `POST /api/auth/login` | Signs in with email and password |
| `POST /api/auth/forgot-password` | `202`; emails a reset link |
| `POST /api/auth/reset-password` | `204`; sets a new password |
| `POST /api/auth/refresh` | A new pair of tokens |
| `POST /api/auth/logout` | `204`; ends the session of that device |
| `GET /api/auth/me` | The signed-in student |

## Student sign-in

The app signs in with Google through Firebase and sends the Firebase ID token here. The server checks it against
Google's public keys (signature, project, expiry, verified email, Google provider) and then issues its own tokens.
It needs `FIREBASE_PROJECT_ID` and `JWT_SECRET`, but **no service-account key**.

```
POST /api/auth/firebase   { "idToken": "<Firebase ID token>" }
200 { "accessToken", "expiresIn": 900, "refreshToken",
      "user": { "id", "email", "name", "photoUrl" }, "isNewUser" }

POST /api/auth/refresh    { "refreshToken" }
200 { "accessToken", "expiresIn": 900, "refreshToken" }

POST /api/auth/logout     { "refreshToken" }                  204
GET  /api/auth/me         Authorization: Bearer <accessToken>  200 { "id", "email", "name", "photoUrl" }
```

Errors are `{ "error": "message" }`: `400` malformed request, `401` token rejected, `503` Google's keys unreachable.

- Access tokens last 15 minutes. Refresh tokens last 60 days, work once, and are stored only as hashes.
- Sending a used refresh token again within 60 seconds counts as a retry. Later than that it counts as theft and
  ends the session on that device.
- Protect a route with `requireAuth` from `src/middleware/auth.ts`; the student is `res.locals.userId`.
- The question routes are still open to everyone.

### Email and password

```
POST /api/auth/register             { "email", "password", "name" }
POST /api/auth/resend-verification  { "email" }
POST /api/auth/forgot-password      { "email" }
POST /api/auth/verify-email         { "token" }
POST /api/auth/reset-password       { "token", "password" }
POST /api/auth/login                { "email", "password" }   200 { tokens as above, "user" }
```

Passwords are 8 to 128 characters. Some errors also have a `code`: `INVALID_LINK` (400), `INVALID_LOGIN` (401),
`EMAIL_NOT_VERIFIED` (403, offer to resend) and `RATE_LIMITED` (429).

- Emailed links open `/verify-email` or `/reset-password` on this server. They work once, for 30 minutes, and a newer
  link cancels the older one. `PUBLIC_URL` must be an address the student's phone can open.
- Register, resend and forgot-password answer the same whether or not the email has an account. Delivery problems
  appear only in the server log.
- Each email address can be sent 5 emails an hour. Request counts are kept in memory, per server process.
- Behind a reverse proxy, set `TRUST_PROXY` to the number of proxies, or all students share one rate limit.
- Signing in with Google verifies the account, and removes a password that was set before the email was proven.

`npm test` checks all of this against the local database, using a test key in place of Google's.

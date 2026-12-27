// npm run admin:create -- <username>            (development)
// node dist/scripts/create-admin.js <username>  (server, after `npm run build`)
// For an existing username it sets a new password.
import { prisma } from "../lib/prisma.js";
import { setUpAdmin } from "../services/admin.service.js";

const username = process.argv[2]?.trim().toLowerCase() ?? "";
if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
  console.error("Give a username of 3 to 40 letters, numbers, dots, - or _, for example: admin");
  process.exitCode = 1;
} else {
  const { password, isNew } = await setUpAdmin(username);
  console.log(`${isNew ? "Admin created" : "New password set"}\n  Username: ${username}\n  Password: ${password}`);
  console.log("This password is shown only once. Change it in the admin panel after signing in.");
}
await prisma.$disconnect();

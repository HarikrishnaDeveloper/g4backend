import { prisma } from "../lib/prisma.js";

export type Area = "practice" | "papers" | "catalogue" | "students" | "admins" | "import" | "pricing" | "payments" | "referrals";

/** Adds a line to the history. The change itself is already saved, so a failure here is only logged. */
export async function record(admin: string, area: Area, summary: string) {
  await prisma.adminActivity
    .create({ data: { admin, area, summary: summary.slice(0, 500) } })
    .catch((error) => console.error("Could not record activity:", error));
}

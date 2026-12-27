/**
 * Loads the question-bank workbook into PostgreSQL, replacing what was there.
 * The admin panel's Import page does the same without replacing everything.
 *
 *   npm run import:questions -- "C:/path/to/workbook.xlsx" [--verified-only]
 *
 * --verified-only skips practice questions still marked "To verify against textbook".
 */
import { readFile } from "node:fs/promises";
import { prisma } from "../src/lib/prisma.js";
import { replaceEverything } from "../src/services/question-bank.service.js";

async function main() {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  if (!path) throw new Error('Usage: npm run import:questions -- "path/to/workbook.xlsx" [--verified-only]');

  const { problems, problemCount, practice, papers } = await replaceEverything(await readFile(path), {
    verifiedOnly: args.includes("--verified-only"),
  });
  if (problemCount > 0) throw new Error(`Nothing was changed. ${problemCount} problems:\n${problems.join("\n")}`);
  console.log(`Imported ${practice?.added} practice questions and ${papers?.added} previous-year questions.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

import { z } from "zod";

// The rules every question must meet, whether typed into the admin panel or
// imported from Excel.

export const LETTERS = ["A", "B", "C", "D"] as const;

const text = (max: number) => z.string().trim().min(1, "is empty").max(max, `is longer than ${max} characters`);
const options = z.array(text(2000)).length(4, "needs all four options");
const letter = z.enum(LETTERS, "must be A, B, C or D");
const optionalText = (max: number) =>
  z.string().trim().max(max).nullish().transform((value) => value || null);

export const practiceSchema = z.object({
  topicId: text(60),
  textTa: text(10_000),
  textEn: text(10_000),
  optionsTa: options,
  optionsEn: options,
  answer: letter,
  explanationTa: text(10_000),
  explanationEn: text(10_000),
  difficulty: z.enum(["EASY", "MEDIUM", "HARD"], "must be Easy, Medium or Hard"),
  type: text(100),
  reference: optionalText(500),
  factCheck: text(200),
});

export const paperQuestionSchema = z
  .object({
    paperId: text(100),
    number: z.coerce.number("must be a number").int("must be a whole number").min(1, "must be 1 or more").max(1000),
    topic: text(300),
    // General Tamil papers have no English version, and General English no Tamil.
    textTa: optionalText(10_000),
    textEn: optionalText(10_000),
    optionsTa: z.union([options, z.tuple([])]),
    optionsEn: z.union([options, z.tuple([])]),
    accepted: z.array(letter).min(1, "needs at least one answer").transform((letters) => [...new Set(letters)].sort()),
    note: optionalText(2000),
    usage: text(200),
    type: text(100),
    figure: z
      .string()
      .max(700_000, "must be smaller than 500 KB")
      .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/, "must be a PNG, JPEG or WebP picture")
      .nullish()
      .transform((value) => value ?? null),
  })
  .superRefine((q, ctx) => {
    const complete = (t: string | null, o: readonly string[]) => !!t && o.length === 4;
    const empty = (t: string | null, o: readonly string[]) => !t && o.length === 0;
    for (const [t, o, path] of [[q.textTa, q.optionsTa, "textTa"], [q.textEn, q.optionsEn, "textEn"]] as const) {
      if (!complete(t, o) && !empty(t, o)) {
        ctx.addIssue({ code: "custom", path: [path], message: "needs the question and all four options, or none of them" });
      }
    }
    if (empty(q.textTa, q.optionsTa) && empty(q.textEn, q.optionsEn)) {
      ctx.addIssue({ code: "custom", path: ["textTa"], message: "needs a Tamil or an English version" });
    }
  });

export type PracticeInput = z.output<typeof practiceSchema>;
export type PaperQuestionInput = z.output<typeof paperQuestionSchema>;

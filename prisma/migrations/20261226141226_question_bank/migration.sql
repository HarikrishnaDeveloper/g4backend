-- CreateEnum
CREATE TYPE "Difficulty" AS ENUM ('EASY', 'MEDIUM', 'HARD');

-- CreateTable
CREATE TABLE "Category" (
    "id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameTa" TEXT NOT NULL,
    "order" INTEGER NOT NULL,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Topic" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameTa" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    "stageCount" INTEGER NOT NULL,

    CONSTRAINT "Topic_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PracticeQuestion" (
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "stage" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "textTa" TEXT NOT NULL,
    "textEn" TEXT NOT NULL,
    "optionsTa" TEXT[],
    "optionsEn" TEXT[],
    "answer" TEXT NOT NULL,
    "explanationTa" TEXT NOT NULL,
    "explanationEn" TEXT NOT NULL,
    "difficulty" "Difficulty" NOT NULL,
    "type" TEXT NOT NULL,
    "reference" TEXT,
    "factCheck" TEXT NOT NULL,

    CONSTRAINT "PracticeQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Paper" (
    "id" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "examDate" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "finalKey" BOOLEAN NOT NULL,

    CONSTRAINT "Paper_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaperQuestion" (
    "id" TEXT NOT NULL,
    "paperId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "topic" TEXT NOT NULL,
    "textTa" TEXT,
    "textEn" TEXT,
    "optionsTa" TEXT[],
    "optionsEn" TEXT[],
    "accepted" TEXT[],
    "note" TEXT,
    "usage" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "figure" TEXT,

    CONSTRAINT "PaperQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Topic_categoryId_idx" ON "Topic"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "PracticeQuestion_topicId_stage_position_key" ON "PracticeQuestion"("topicId", "stage", "position");

-- CreateIndex
CREATE UNIQUE INDEX "Paper_year_subject_key" ON "Paper"("year", "subject");

-- CreateIndex
CREATE UNIQUE INDEX "PaperQuestion_paperId_number_key" ON "PaperQuestion"("paperId", "number");

-- AddForeignKey
ALTER TABLE "Topic" ADD CONSTRAINT "Topic_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PracticeQuestion" ADD CONSTRAINT "PracticeQuestion_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaperQuestion" ADD CONSTRAINT "PaperQuestion_paperId_fkey" FOREIGN KEY ("paperId") REFERENCES "Paper"("id") ON DELETE CASCADE ON UPDATE CASCADE;

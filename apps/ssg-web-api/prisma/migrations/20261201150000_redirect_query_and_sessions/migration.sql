-- Functional query parameters become part of the redirect source key
-- (/index.php?dispatch=pages.view&page_id=44 vs /index.php?dispatch=_no_page).
ALTER TABLE "RedirectRule" ADD COLUMN "sourceQuery" VARCHAR(1000) NOT NULL DEFAULT '';
DROP INDEX "RedirectRule_sourcePath_sourceLang_key";
CREATE UNIQUE INDEX "RedirectRule_sourcePath_sourceQuery_sourceLang_key"
  ON "RedirectRule"("sourcePath", "sourceQuery", "sourceLang");

-- Chunked validation sessions for tables too large for one request.
CREATE TABLE "RedirectImportSession" (
  "id" UUID NOT NULL,
  "label" VARCHAR(200),
  "createdById" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "importedAt" TIMESTAMPTZ(3),
  "importBatchId" UUID,
  CONSTRAINT "RedirectImportSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RedirectImportChunk" (
  "sessionId" UUID NOT NULL,
  "chunkIndex" INTEGER NOT NULL,
  "rowCount" INTEGER NOT NULL,
  "rows" JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "RedirectImportChunk_pkey" PRIMARY KEY ("sessionId", "chunkIndex"),
  CONSTRAINT "RedirectImportChunk_chunkIndex_check" CHECK ("chunkIndex" >= 0 AND "chunkIndex" < 1000),
  CONSTRAINT "RedirectImportChunk_rowCount_check" CHECK ("rowCount" BETWEEN 1 AND 5000)
);

ALTER TABLE "RedirectImportChunk" ADD CONSTRAINT "RedirectImportChunk_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "RedirectImportSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

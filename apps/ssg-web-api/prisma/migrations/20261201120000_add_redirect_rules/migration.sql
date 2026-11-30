CREATE TYPE "RedirectTargetKind" AS ENUM ('route', 'registry', 'media');

CREATE TABLE "RedirectRule" (
  "id" UUID NOT NULL,
  "sourcePath" VARCHAR(1000) NOT NULL,
  "sourceLang" VARCHAR(2) NOT NULL,
  "targetKind" "RedirectTargetKind" NOT NULL,
  "targetLocale" "Locale",
  "targetProductId" UUID,
  "targetContentId" UUID,
  "targetRouteId" VARCHAR(10),
  "targetUrl" VARCHAR(2000),
  "sourceRef" VARCHAR(2000) NOT NULL,
  "importBatchId" UUID NOT NULL,
  "createdById" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RedirectRule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RedirectRule_sourceLang_check" CHECK ("sourceLang" IN ('bg', 'en', '*')),
  CONSTRAINT "RedirectRule_sourcePath_check" CHECK ("sourcePath" LIKE '/%'),
  CONSTRAINT "RedirectRule_target_check" CHECK (
    ("targetKind" = 'route' AND "targetLocale" IS NOT NULL AND "targetUrl" IS NULL AND "targetRouteId" IS NULL
      AND (("targetProductId" IS NOT NULL) <> ("targetContentId" IS NOT NULL)))
    OR ("targetKind" = 'registry' AND "targetLocale" IS NOT NULL AND "targetRouteId" IS NOT NULL
      AND "targetProductId" IS NULL AND "targetContentId" IS NULL AND "targetUrl" IS NULL)
    OR ("targetKind" = 'media' AND "targetUrl" IS NOT NULL AND "targetLocale" IS NULL
      AND "targetProductId" IS NULL AND "targetContentId" IS NULL AND "targetRouteId" IS NULL)
  )
);

CREATE UNIQUE INDEX "RedirectRule_sourcePath_sourceLang_key" ON "RedirectRule"("sourcePath", "sourceLang");
CREATE INDEX "RedirectRule_targetProductId_idx" ON "RedirectRule"("targetProductId");
CREATE INDEX "RedirectRule_targetContentId_idx" ON "RedirectRule"("targetContentId");

ALTER TABLE "RedirectRule" ADD CONSTRAINT "RedirectRule_targetProductId_fkey"
  FOREIGN KEY ("targetProductId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RedirectRule" ADD CONSTRAINT "RedirectRule_targetContentId_fkey"
  FOREIGN KEY ("targetContentId") REFERENCES "ContentRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

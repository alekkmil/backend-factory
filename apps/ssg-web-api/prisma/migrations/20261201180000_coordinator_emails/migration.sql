-- Enquiry notifications go to a list of staff recipients instead of one address.
ALTER TABLE "ShopSettings" ADD COLUMN "coordinatorEmails" VARCHAR(320)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(320)[];

-- Keep the currently configured recipient.
UPDATE "ShopSettings"
SET "coordinatorEmails" = ARRAY["coordinatorEmail"]
WHERE "coordinatorEmail" IS NOT NULL AND btrim("coordinatorEmail") <> '';

ALTER TABLE "ShopSettings" DROP COLUMN "coordinatorEmail";

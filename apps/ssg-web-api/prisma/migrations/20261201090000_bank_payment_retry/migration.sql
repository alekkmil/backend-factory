-- Same-order BORICA payment retry.
-- * An order may have several bank attempts, numbered 1..5.
-- * At most one attempt per order is pending at any time (enforced below under the
--   order row lock taken by the hold-deadline trigger and the application).
-- * A final non-paid outcome never returns to pending; a late signed "paid" is still recorded.
-- New enum values are not referenced in this script, so it is safe inside one transaction.

ALTER TYPE "BankPaymentOutcome" ADD VALUE IF NOT EXISTS 'cancelled';
ALTER TYPE "BankPaymentOutcome" ADD VALUE IF NOT EXISTS 'declined';

ALTER TABLE "BankPaymentAttempt"
  ADD COLUMN "attemptNumber" INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT "BankPaymentAttempt_attemptNumber_check" CHECK ("attemptNumber" BETWEEN 1 AND 5);

ALTER TABLE "BankPaymentAttempt" DROP CONSTRAINT IF EXISTS "BankPaymentAttempt_orderId_key";
DROP INDEX IF EXISTS "BankPaymentAttempt_orderId_key";

CREATE UNIQUE INDEX "BankPaymentAttempt_orderId_attemptNumber_key"
  ON "BankPaymentAttempt"("orderId", "attemptNumber");

CREATE OR REPLACE FUNCTION protect_bank_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'bank payment attempts cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtext(NEW.terminal));
    PERFORM 1 FROM "Order" WHERE id = NEW."orderId" FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM "Order" WHERE id = NEW."orderId" AND NOT sandbox
        AND total = NEW.amount AND currency = NEW.currency)
       OR NEW.amount > 2000
       OR EXISTS (
         SELECT 1 FROM "BankPaymentAttempt"
         WHERE terminal = NEW.terminal AND "bankOrder" = NEW."bankOrder"
           AND "createdAt" > NEW."createdAt" - INTERVAL '24 hours'
       ) OR EXISTS (
         SELECT 1 FROM "SandboxPaymentAttempt"
         WHERE terminal = NEW.terminal
           AND lpad("gatewaySequence"::text, 6, '0') = NEW."bankOrder"
           AND "createdAt" > NEW."createdAt" - INTERVAL '24 hours'
       ) THEN
      RAISE EXCEPTION 'bank order identity unavailable';
    END IF;
    IF NEW.outcome <> 'pending' THEN
      RAISE EXCEPTION 'bank payment attempts start pending';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "BankPaymentAttempt"
      WHERE "orderId" = NEW."orderId" AND (outcome = 'pending' OR outcome = 'paid')
    ) THEN
      RAISE EXCEPTION 'order already has an active or paid bank payment attempt';
    END IF;
    IF NEW."attemptNumber" <> COALESCE((
      SELECT max("attemptNumber") FROM "BankPaymentAttempt" WHERE "orderId" = NEW."orderId"
    ), 0) + 1 THEN
      RAISE EXCEPTION 'bank payment attempt number out of sequence';
    END IF;
  ELSIF ROW(NEW.id, NEW."orderId", NEW."attemptNumber", NEW."gatewaySequence", NEW."bankOrder",
      NEW.terminal, NEW."gatewayUrl", NEW.nonce, NEW."requestTimestamp", NEW."formFields",
      NEW.amount, NEW.currency, NEW."createdAt")
    IS DISTINCT FROM
    ROW(OLD.id, OLD."orderId", OLD."attemptNumber", OLD."gatewaySequence", OLD."bankOrder",
      OLD.terminal, OLD."gatewayUrl", OLD.nonce, OLD."requestTimestamp", OLD."formFields",
      OLD.amount, OLD.currency, OLD."createdAt")
    OR (OLD.outcome = 'paid' AND ROW(NEW.outcome, NEW."paidAt") IS DISTINCT FROM ROW(OLD.outcome, OLD."paidAt"))
    OR (OLD.outcome <> 'pending' AND NEW.outcome = 'pending') THEN
    RAISE EXCEPTION 'bank payment identity and final outcome are immutable';
  END IF;
  RETURN NEW;
END;
$$;

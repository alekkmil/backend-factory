import type { BankPaymentOutcome } from '../../../generated/prisma/enums';

export const PAYMENT_HOLD_DURATION_MS = 10 * 60 * 1000;
/** Total BORICA attempts allowed per order (first attempt + retries). Mirrors the DB check. */
export const MAX_BANK_PAYMENT_ATTEMPTS = 5;

/** Outcomes the bank has confirmed and that permit a new attempt on the same order. */
export function retryableOutcome(outcome: BankPaymentOutcome): boolean {
  return outcome === 'cancelled' || outcome === 'declined';
}

export function paymentHold(
  expiresAt: Date | null,
  expiredAt: Date | null,
  attempt: { outcome: BankPaymentOutcome } | null,
) {
  // A confirmed cancel/decline reopens the hold as the retry window.
  const state = attempt && !retryableOutcome(attempt.outcome)
    ? attempt.outcome === 'paid' ? 'payment_verified'
      : attempt.outcome === 'failed' ? 'payment_failed' : 'payment_pending'
    : expiresAt === null ? 'legacy'
      : expiredAt || expiresAt.getTime() <= Date.now() ? 'expired' : 'active';
  return { expiresAt: expiresAt?.toISOString() ?? null, state };
}

/**
 * The attempt that represents the order's payment: a paid attempt wins,
 * otherwise the most recent one.
 */
export function effectiveAttempt<T extends { outcome: BankPaymentOutcome; attemptNumber: number }>(
  attempts: T[],
): T | null {
  const paid = attempts.find((attempt) => attempt.outcome === 'paid');
  if (paid) return paid;
  return attempts.reduce<T | null>(
    (latest, attempt) => (!latest || attempt.attemptNumber > latest.attemptNumber ? attempt : latest),
    null,
  );
}

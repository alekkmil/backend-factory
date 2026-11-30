import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createPrivateKey, randomBytes } from 'node:crypto';
import { isEmail } from 'class-validator';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { hashIdempotencyPayload, TransactionService } from '../../common/transactions/transaction.service';
import { OutboxService } from '../../common/outbox/outbox.service';
import { enqueueCheckoutOrderMail } from '../../common/outbox/checkout-order-mail';
import { parseMailRecipients } from '../../common/outbox/mail-recipients';
import {
  CHECKOUT_QUOTE_INCLUDE, CheckoutValidationService, checkoutConflict,
} from '../checkout/checkout-validation.service';
import { boricaGatewayPublicKey, signBoricaPayment, verifyBoricaResponseSignature } from './borica-signature';
import {
  effectiveAttempt, MAX_BANK_PAYMENT_ATTEMPTS, PAYMENT_HOLD_DURATION_MS, paymentHold, retryableOutcome,
} from '../checkout/payment-hold';
import type { BankPaymentOutcome } from '../../../generated/prisma/enums';

const EVIDENCE_FIELDS = [
  'ACTION', 'RC', 'APPROVAL', 'TERMINAL', 'TRTYPE', 'AMOUNT', 'CURRENCY',
  'ORDER', 'RRN', 'INT_REF', 'PARES_STATUS', 'ECI', 'TIMESTAMP', 'NONCE', 'P_SIGN',
] as const;

function object(value: Prisma.JsonValue): Prisma.JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw checkoutConflict('QUOTE_CHANGED');
  }
  return value;
}

/** A signed form may be handed out again on a replayed request while the bank has not seen it. */
const FORM_REPLAY_WINDOW_MS = 10 * 60 * 1000;
/**
 * BORICA P-OM-41 §9.5.1: negative RCs (incl. the browser Back case, e.g. -25) can still turn into a
 * successful payment within GUARDTIME (15 min); only a status inquiry (TRTYPE=90) answered more
 * than 16 minutes after the transaction is final. §4.2: -40 older than GUARDTIME = timed out.
 */
const NEGATIVE_FINAL_AFTER_MS = 16 * 60 * 1000;

type RetryBlockReason = 'REVIEW_REQUIRED' | 'ATTEMPT_LIMIT_REACHED' | 'HOLD_EXPIRED';

interface ResultOrder {
  number: string;
  total: Prisma.Decimal;
  paymentHoldExpiresAt: Date | null;
  paymentHoldExpiredAt: Date | null;
  bankPaymentAttempts: {
    id: string;
    attemptNumber: number;
    outcome: BankPaymentOutcome;
    amount: Prisma.Decimal;
    customerMessage: string | null;
    manualReviewRequired: boolean;
  }[];
}

function holdOpen(order: { paymentHoldExpiresAt: Date | null; paymentHoldExpiredAt: Date | null }): boolean {
  return !order.paymentHoldExpiredAt &&
    (order.paymentHoldExpiresAt === null || order.paymentHoldExpiresAt.getTime() > Date.now());
}

function retryBlock(order: Pick<ResultOrder, 'paymentHoldExpiresAt' | 'paymentHoldExpiredAt'> & {
  bankPaymentAttempts: { manualReviewRequired: boolean }[];
}): RetryBlockReason | null {
  if (order.bankPaymentAttempts.some((attempt) => attempt.manualReviewRequired)) return 'REVIEW_REQUIRED';
  if (order.bankPaymentAttempts.length >= MAX_BANK_PAYMENT_ATTEMPTS) return 'ATTEMPT_LIMIT_REACHED';
  if (!holdOpen(order)) return 'HOLD_EXPIRED';
  return null;
}

function holdDeadlineViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const adapter = error.meta?.driverAdapterError;
  if (!adapter || typeof adapter !== 'object' || !('cause' in adapter)) return false;
  const cause = adapter.cause;
  return !!cause && typeof cause === 'object' && 'originalCode' in cause &&
    cause.originalCode === 'PHD01';
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionService,
    private readonly validation: CheckoutValidationService,
    private readonly outbox: OutboxService,
  ) { }

  async initiate(guestId: string, orderId: string, key: string | undefined) {
    if (!this.config.get<boolean>('CHECKOUT_ENABLED')) {
      throw new ServiceUnavailableException({ code: 'TEMPORARILY_UNAVAILABLE' });
    }
    if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
      throw new BadRequestException({ code: 'FIELD_INVALID', message_key: 'errors.validation' });
    }
    let result;
    try {
      result = await this.transactions.serializable((tx) =>
        this.transactions.executeIdempotentAction(tx, {
          scopeKey: `checkout:payment:${guestId}:${orderId}`, requestId: key, payload: {},
        }, async () => {
          const order = await tx.order.findFirst({
            where: { id: orderId, guestId, sandbox: false },
            include: { quoteIdRelation: { include: CHECKOUT_QUOTE_INCLUDE } },
          });
          if (!order) throw new NotFoundException();
          await this.transactions.lockOrders(tx, [order.id]);
          const attempts = await tx.bankPaymentAttempt.findMany({
            where: { orderId }, orderBy: { attemptNumber: 'asc' },
          });
          const current = effectiveAttempt(attempts);
          // Paid or still unresolved: never start another attempt (double-click / replay safe).
          if (current && (current.outcome === 'paid' || current.outcome === 'pending')) {
            return { status_code: 200, body: { attemptRef: current.id } };
          }
          if (current) {
            // Retry only after the bank confirmed cancellation or decline.
            if (!retryableOutcome(current.outcome)) throw checkoutConflict('PAYMENT_RETRY_UNAVAILABLE');
            const blocked = retryBlock({ ...order, bankPaymentAttempts: attempts });
            if (blocked === 'REVIEW_REQUIRED') throw checkoutConflict('PAYMENT_RETRY_UNAVAILABLE');
            if (blocked === 'ATTEMPT_LIMIT_REACHED') throw checkoutConflict('PAYMENT_RETRY_LIMIT_REACHED');
          }
          if (order.paymentHoldExpiredAt ||
            (order.paymentHoldExpiresAt && order.paymentHoldExpiresAt.getTime() <= Date.now())) {
            throw checkoutConflict('PAYMENT_HOLD_EXPIRED');
          }
          // Fresh amount and availability check (reservations owned by this order count as available).
          await this.validation.validateQuote(tx, order.quoteIdRelation, order.id);
          const customer = object(order.customer);
          const cardholder = object(customer.cardholder ?? null);
          if (typeof cardholder.name !== 'string' || typeof cardholder.email !== 'string' ||
            !isEmail(cardholder.email) || typeof cardholder.billingAddress !== 'string') {
            throw checkoutConflict('QUOTE_CHANGED');
          }
          const terminal = this.config.getOrThrow<string>('BORICA_TERMINAL_ID');
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${terminal}))`;
          const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
          let sequence: bigint | undefined;
          let bankOrder: string | undefined;
          for (let count = 0; count < 999999; count++) {
            const rows = await tx.$queryRaw<{ value: bigint }[]>`
              SELECT nextval(pg_get_serial_sequence('"BankPaymentAttempt"', 'gatewaySequence')) AS value
            `;
            sequence = rows[0]?.value;
            if (sequence === undefined) throw new Error('Bank order sequence is unavailable');
            const candidate = (((sequence - 1n) % 999999n) + 1n).toString().padStart(6, '0');
            const used = await tx.bankPaymentAttempt.findFirst({
              where: { terminal, bankOrder: candidate, createdAt: { gt: cutoff } }, select: { id: true },
            });
            const legacyUsed = await tx.sandboxPaymentAttempt.findFirst({
              where: { terminal, gatewaySequence: Number(candidate), createdAt: { gt: cutoff } },
              select: { id: true },
            });
            if (!used && !legacyUsed) { bankOrder = candidate; break; }
          }
          if (!bankOrder || sequence === undefined) {
            throw new ServiceUnavailableException({ code: 'BANK_ORDER_CAPACITY_UNAVAILABLE' });
          }
          const nonce = randomBytes(16).toString('hex').toUpperCase();
          const timestamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
          const privateKey = createPrivateKey(Buffer.from(
            this.config.getOrThrow<string>('BORICA_PRIVATE_KEY_BASE64'), 'base64',
          ));
          const amount = order.total.toFixed(2);
          const formFields: Record<string, string> = {
            TERMINAL: terminal, TRTYPE: '1', AMOUNT: amount, CURRENCY: 'EUR', ORDER: bankOrder,
            DESC: `SSG ${order.number}`,
            MERCHANT: this.config.getOrThrow<string>('BORICA_MERCHANT_ID'),
            MERCH_NAME: this.config.getOrThrow<string>('BORICA_MERCHANT_NAME'),
            COUNTRY: 'BG', LANG: order.locale.toUpperCase(), ADDENDUM: 'AD,TD',
            'AD.CUST_BOR_ORDER_ID': `${bankOrder}${order.id.replace(/-/g, '').slice(0, 16).toUpperCase()}`,
            TIMESTAMP: timestamp, NONCE: nonce,
            M_INFO: Buffer.from(JSON.stringify({
              cardholderName: cardholder.name, email: cardholder.email,
              billAddrLine1: cardholder.billingAddress,
            }), 'utf8').toString('base64'),
            P_SIGN: signBoricaPayment({
              terminal, amount, currency: 'EUR', order: bankOrder, timestamp, nonce,
            }, privateKey),
          };
          if (order.paymentHoldExpiresAt && order.paymentHoldExpiresAt.getTime() <= Date.now()) {
            throw checkoutConflict('PAYMENT_HOLD_EXPIRED');
          }
          const attempt = await tx.bankPaymentAttempt.create({
            data: {
              orderId: order.id, attemptNumber: attempts.length + 1,
              gatewaySequence: sequence, bankOrder, terminal, nonce,
              gatewayUrl: this.config.getOrThrow<string>('BORICA_GATEWAY_URL'),
              requestTimestamp: timestamp, formFields, amount: order.total, currency: 'EUR',
              nextReconcileAt: new Date(Date.now() +
                this.config.getOrThrow<number>('PAYMENT_RECONCILE_INTERVAL_SECONDS') * 1000),
            },
          });
          return { status_code: 201, body: { attemptRef: attempt.id } };
        }),
      );
    } catch (error) {
      if (holdDeadlineViolation(error)) throw checkoutConflict('PAYMENT_HOLD_EXPIRED');
      if (error instanceof ConflictException) {
        const body = error.getResponse();
        if (typeof body === 'object' && body !== null &&
          'code' in body && body.code === 'REQUEST_PAYLOAD_MISMATCH') {
          throw checkoutConflict('IDEMPOTENCY_CONFLICT');
        }
      }
      throw error;
    }
    if (result.status_code !== 201) return this.result(guestId, orderId);
    const attempt = await this.prisma.bankPaymentAttempt.findFirst({
      where: { id: String(result.body.attemptRef), order: { id: orderId, guestId, sandbox: false } },
      include: {
        order: { select: { paymentHoldExpiresAt: true, paymentHoldExpiredAt: true } },
        _count: { select: { events: true } },
      },
    });
    if (!attempt) throw new Error('Committed payment attempt is unavailable');
    // A replay of the creating request gets the same signed form back (same bank ORDER/NONCE,
    // which BORICA accepts at most once) only while no bank response exists for it.
    const reissuable = !result.replayed || (attempt._count.events === 0 &&
      Date.now() - attempt.createdAt.getTime() < FORM_REPLAY_WINDOW_MS);
    if (attempt.outcome !== 'pending' || !reissuable) return this.result(guestId, orderId);
    return {
      attemptRef: attempt.id, attemptNumber: attempt.attemptNumber, maxAttempts: MAX_BANK_PAYMENT_ATTEMPTS,
      outcome: 'pending', paymentState: 'awaiting_bank', nextAction: 'submit_bank_form',
      hold: paymentHold(attempt.order.paymentHoldExpiresAt, attempt.order.paymentHoldExpiredAt, attempt),
      form: { method: 'POST', url: attempt.gatewayUrl, fields: object(attempt.formFields) },
    };
  }

  /** The order's unresolved attempt, if any, so the caller can reconcile it with BORICA. */
  async unresolvedAttemptId(guestId: string, orderId: string): Promise<string | null> {
    const attempt = await this.prisma.bankPaymentAttempt.findFirst({
      where: { orderId, outcome: 'pending', order: { guestId, sandbox: false } },
      select: { id: true },
    });
    return attempt?.id ?? null;
  }

  async result(guestId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, guestId, sandbox: false },
      select: {
        number: true, total: true, paymentHoldExpiresAt: true, paymentHoldExpiredAt: true,
        bankPaymentAttempts: {
          select: {
            id: true, attemptNumber: true, outcome: true, amount: true,
            customerMessage: true, manualReviewRequired: true,
          },
        },
      },
    });
    if (!order) throw new NotFoundException();
    return this.resultView(order);
  }

  private resultView(order: ResultOrder) {
    const attempt = effectiveAttempt(order.bankPaymentAttempts);
    const outcome = attempt?.outcome ?? 'pending';
    const retryApplies = !!attempt && retryableOutcome(attempt.outcome);
    const blocked = retryApplies ? retryBlock(order) : null;
    const retry = {
      allowed: retryApplies && blocked === null,
      reason: blocked,
      expiresAt: retryApplies && blocked === null ? order.paymentHoldExpiresAt?.toISOString() ?? null : null,
    };
    const paymentState = !attempt ? 'not_started' : outcome === 'pending' ? 'awaiting_bank' : outcome;
    const messageKey = !attempt ? null
      : outcome === 'pending' ? 'payment.awaiting_bank'
        : outcome === 'cancelled' ? 'payment.not_completed'
          : outcome === 'declined' ? (retry.allowed ? 'payment.declined_retry' : 'payment.declined')
            : outcome === 'paid' ? 'payment.paid' : 'payment.failed';
    const nextAction = outcome === 'paid' ? 'view_order'
      : !attempt ? (holdOpen(order) ? 'back_to_review' : 'create_new_order')
        : attempt.manualReviewRequired || outcome === 'failed' ? 'contact_support'
          : outcome === 'pending' ? 'check_result'
            : retry.allowed ? 'retry_payment'
              : retry.reason === 'REVIEW_REQUIRED' ? 'contact_support' : 'create_new_order';
    return {
      orderNumber: order.number,
      attemptRef: attempt?.id ?? null,
      attemptNumber: attempt?.attemptNumber ?? null,
      attemptsUsed: order.bankPaymentAttempts.length,
      maxAttempts: MAX_BANK_PAYMENT_ATTEMPTS,
      outcome,
      paymentState,
      messageKey,
      bankVerified: !!attempt && outcome !== 'pending',
      retry,
      hold: paymentHold(order.paymentHoldExpiresAt, order.paymentHoldExpiredAt, attempt),
      ...(attempt?.customerMessage
        ? { customerMessage: attempt.customerMessage, customerMessageVerified: false } : {}),
      totalMinor: order.total.mul(100).toNumber(), currency: 'EUR',
      ...(attempt?.outcome === 'paid' ? { verifiedPaidMinor: attempt.amount.mul(100).toNumber() } : {}),
      nextAction,
    };
  }

  private verifiedFields(body: unknown): Record<string, string> {
    const publicKey = boricaGatewayPublicKey(
      this.config.getOrThrow<string>('BORICA_GATEWAY_PUBLIC_KEY_BASE64'),
    );
    if (!verifyBoricaResponseSignature(body, publicKey) || !body ||
      typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
    }
    const fields: Record<string, string> = {};
    for (const name of EVIDENCE_FIELDS) {
      if (name in body) {
        const value: unknown = Reflect.get(body, name);
        if (typeof value !== 'string' || value.length > 1024) {
          throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
        }
        fields[name] = value;
      }
    }
    if (!/^[0-9A-F]{32}$/.test(fields.NONCE ?? '') ||
      !/^\d{6}$/.test(fields.ORDER ?? '') ||
      !/^\d{14}$/.test(fields.TIMESTAMP ?? '') ||
      !/^(?:[0-3]|7|21)$/.test(fields.ACTION ?? '') ||
      !/^(?:[0-9A-Z]{2}|-\d{1,3})$/.test(fields.RC ?? '')) {
      throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
    }
    return fields;
  }

  /** Records a signed BORICA callback and returns the order it belongs to. */
  async verifyCallback(body: unknown): Promise<string> {
    const fields = this.verifiedFields(body);
    if (fields.TRTYPE !== '1') throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
    const attempt = await this.prisma.bankPaymentAttempt.findUnique({ where: { nonce: fields.NONCE } });
    if (!attempt) throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
    await this.recordOutcome(attempt.id, fields, 'callback', attempt.nonce, this.customerMessage(body));
    return attempt.orderId;
  }

  /**
   * Best-effort order for an unverifiable browser return (e.g. BORICA Back), used only to send the
   * customer to the right result page. The NONCE is our own 128-bit random value, so it cannot be
   * guessed; nothing is recorded and the result page still requires the customer's guest session.
   */
  async returnOrderId(input: unknown): Promise<string | null> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const nonce: unknown = Reflect.get(input, 'NONCE');
    if (typeof nonce !== 'string' || !/^[0-9A-F]{32}$/.test(nonce)) return null;
    const attempt = await this.prisma.bankPaymentAttempt.findUnique({
      where: { nonce }, select: { orderId: true, order: { select: { sandbox: true } } },
    });
    return attempt && !attempt.order.sandbox ? attempt.orderId : null;
  }

  async verifyInquiry(attemptId: string, nonce: string, body: unknown): Promise<void> {
    const fields = this.verifiedFields(body);
    if (fields.TRTYPE !== '90') throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
    await this.recordOutcome(attemptId, fields, 'inquiry', nonce, this.customerMessage(body));
  }

  private customerMessage(body: unknown): string | undefined {
    if (!body || typeof body !== 'object' || !('CARDHOLDERINFO' in body) ||
      body.CARDHOLDERINFO === '' || body.CARDHOLDERINFO === undefined) return undefined;
    const text = body.CARDHOLDERINFO;
    if (typeof text !== 'string' || text.length > 1024 || /[\p{C}<>]/u.test(text)) {
      this.logger.warn('Invalid unsigned BORICA customer message omitted; financial verification is unaffected');
      return undefined;
    }
    return text;
  }

  private async recordOutcome(
    attemptId: string, fields: Record<string, string>, source: 'callback' | 'inquiry', nonce: string,
    customerMessage?: string,
  ): Promise<void> {
    const matched = await this.prisma.bankPaymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    await this.transactions.serializable(async (tx) => {
      const lines = await tx.orderLine.findMany({ where: { orderId: matched.orderId } });
      await this.transactions.lockProducts(tx, lines.map((line) => line.productId));
      await this.transactions.lockStockItems(tx, lines.map((line) => line.stockItemId));
      await this.transactions.lockOrders(tx, [matched.orderId]);
      const attempt = await tx.bankPaymentAttempt.findUniqueOrThrow({
        where: { id: attemptId }, include: { order: true },
      });
      if (attempt.order.sandbox || fields.NONCE !== nonce || fields.TERMINAL !== attempt.terminal ||
        fields.ORDER !== attempt.bankOrder ||
        attempt.gatewayUrl !== this.config.getOrThrow<string>('BORICA_GATEWAY_URL')) {
        throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
      }
      const paid = fields.ACTION === '0' && fields.RC === '00';
      const matchingMoney = fields.AMOUNT === attempt.amount.toFixed(2) &&
        fields.CURRENCY === attempt.currency;
      if (paid && !matchingMoney) throw new BadRequestException({ code: 'PAYMENT_UNVERIFIED' });
      // §4.2: a not-found inquiry answer has an empty AMOUNT and the default currency USD.
      const consistentMoney = !fields.AMOUNT ||
        (fields.AMOUNT === attempt.amount.toFixed(2) && fields.CURRENCY === attempt.currency);
      const now = new Date();
      // §9.5.1: positive issuer codes other than 00 are final (ACTION 2). Soft decline (ACTION 21)
      // is retried by APGW itself (§4.7) and duplicates (ACTION 1/7) say nothing about this attempt.
      const declined = matchingMoney && fields.ACTION === '2' && /^[0-9A-Z]{2}$/.test(fields.RC) &&
        fields.RC !== '00';
      // Not completed (incl. Back/cancel): only a signed status inquiry beyond GUARDTIME + 1 min
      // makes a negative RC final. The browser return or an early callback never does.
      const cancelled = !declined && source === 'inquiry' && consistentMoney &&
        fields.RC.startsWith('-') &&
        now.getTime() - attempt.createdAt.getTime() > NEGATIVE_FINAL_AFTER_MS;
      const finalOutcome = paid ? 'paid' : declined ? 'declined' : cancelled ? 'cancelled' : null;
      const evidence: Prisma.InputJsonObject = { ...fields };
      await tx.bankPaymentEvent.createMany({
        data: [{ attemptId, source, eventHash: hashIdempotencyPayload(evidence), evidence }],
        skipDuplicates: true,
      });
      // Duplicate / late callbacks: a final outcome only ever changes to a (late) verified payment.
      if (attempt.outcome === 'paid' || (attempt.outcome !== 'pending' && !paid)) return;
      const stocks = await tx.stockItem.findMany({
        where: { id: { in: lines.map((line) => line.stockItemId) } },
      });
      const conflict = lines.some((line) => !stocks.some((stock) =>
        stock.id === line.stockItemId && stock.status === 'reserved' &&
        stock.reservationReference === line.reservationReference &&
        stock.locationCode === line.reservedLocation,
      ));
      const otherPaid = paid ? await tx.bankPaymentAttempt.findFirst({
        where: { orderId: attempt.orderId, outcome: 'paid', id: { not: attempt.id } },
        select: { id: true },
      }) : null;
      const late = paid && (attempt.outcome !== 'pending' || conflict);
      const duplicate = !!otherPaid;
      const retryable = finalOutcome === 'declined' || finalOutcome === 'cancelled';
      await tx.bankPaymentAttempt.update({
        where: { id: attempt.id },
        data: {
          ...(paid ? { outcome: 'paid', paidAt: now } : finalOutcome ? { outcome: finalOutcome } : {}),
          ...(source === 'inquiry' ? { lastReconciledAt: now } : {}),
          ...(finalOutcome ? { nextReconcileAt: null, reconcileLeaseUntil: null }
            // Unresolved browser return: ask the bank right away instead of waiting for the next slot.
            : source === 'callback' ? { nextReconcileAt: now } : {}),
          manualReviewRequired: attempt.manualReviewRequired || late || duplicate,
          ...(!attempt.customerMessage && customerMessage ? { customerMessage } : {}),
        },
      });
      if (finalOutcome) {
        // A confirmed cancel/decline reopens the reservation hold as the retry window, unless
        // no further attempt is possible (then hold expiry releases the stock).
        const reopenHold = retryable && attempt.order.paymentHoldExpiresAt !== null &&
          !attempt.order.paymentHoldExpiredAt && attempt.attemptNumber < MAX_BANK_PAYMENT_ATTEMPTS;
        const retryDeadline = new Date(Math.max(
          attempt.order.paymentHoldExpiresAt?.getTime() ?? 0, now.getTime() + PAYMENT_HOLD_DURATION_MS,
        ));
        await tx.order.update({
          where: { id: attempt.orderId },
          data: {
            version: { increment: 1 },
            ...(reopenHold ? { paymentHoldExpiresAt: retryDeadline } : {}),
            attentionCodes: [...new Set([
              ...attempt.order.attentionCodes,
              ...(late ? ['paid_stock_conflict_review_required'] : []),
              ...(duplicate ? ['duplicate_payment_review_required'] : []),
            ])],
          },
        });
        await tx.auditEvent.createMany({
          data: [{
            systemActor: 'borica',
            action: paid ? 'payment.verified'
              : finalOutcome === 'declined' ? 'payment.declined_verified' : 'payment.cancelled_verified',
            subjectType: 'Order', subjectId: attempt.orderId,
            eventKey: `bank-outcome:${attempt.id}:${finalOutcome}`,
            after: {
              bankVerified: true, attemptNumber: attempt.attemptNumber,
              staffReviewRequired: late || duplicate,
              ...(reopenHold ? { retryWindowUntil: retryDeadline.toISOString() } : {}),
            },
          }], skipDuplicates: true,
        });
      }
    });
    const current = await this.prisma.bankPaymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    if (current.outcome === 'paid') {
      try {
        await this.queueNotification(attemptId);
      } catch {
        this.logger.error('Verified payment persisted; notification preparation failed and will be retried');
      }
    }
  }

  async queueNotification(attemptId: string): Promise<void> {
    await this.transactions.serializable(async (tx) => {
      const identity = await tx.bankPaymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
      await this.transactions.lockOrders(tx, [identity.orderId]);
      const attempt = await tx.bankPaymentAttempt.findUniqueOrThrow({
        where: { id: attemptId }, include: { order: true },
      });
      if (attempt.outcome !== 'paid' || attempt.notificationQueuedAt) return;
      const customer = object(attempt.order.customer);
      if (typeof customer.email !== 'string' || !isEmail(customer.email)) {
        throw new Error('Payment notification customer snapshot is invalid');
      }
      const dedupeKey = `bank-payment:${attempt.id}`;
      if (!await tx.outboxMessage.findUnique({ where: { dedupeKey } })) {
        await enqueueCheckoutOrderMail(tx, this.outbox, this.config, {
          orderId: attempt.orderId, email: customer.email, locale: attempt.order.locale,
          kind: 'customer_payment_received', dedupeKey, paymentAttemptId: attempt.id,
        });
      }
      const recipients = parseMailRecipients(this.config.get<string>('MAIL_TO') ?? '');
      if (!recipients.length) throw new Error('Payment notification recipients are not configured');
      for (const recipient of recipients) {
        const recipientHash = createHash('sha256').update(recipient.toLowerCase()).digest('hex');
        await this.outbox.enqueue(tx, {
          dedupeKey: `bank-payment-staff:${attempt.id}:${recipientHash}`,
          kind: 'ops_payment_received',
          orderId: attempt.orderId,
          recipientSnapshot: recipient,
          locale: attempt.order.locale,
          templateVersion: 'verified-payment-staff-v1',
          payload: { order_id: attempt.orderId, payment_attempt_id: attempt.id },
        });
      }
      await tx.bankPaymentAttempt.update({
        where: { id: attempt.id }, data: { notificationQueuedAt: new Date() },
      });
    });
  }
}

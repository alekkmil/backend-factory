import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Prisma } from '../../../generated/prisma/client';
import type { OutboxService } from '../../common/outbox/outbox.service';
import type { TransactionService } from '../../common/transactions/transaction.service';
import type { PrismaService } from '../../database/prisma.service';
import { CheckoutReceivingDto } from './checkout.dto';
import { OrderAccessService } from './order-access.service';

function service(fulfilment: object) {
  const order = {
    number: 'SSG-000123', createdAt: new Date('2026-12-07T10:00:00Z'), locale: 'bg',
    paymentHoldExpiresAt: null, paymentHoldExpiredAt: null, currency: 'EUR',
    itemsTotal: new Prisma.Decimal('120.00'), deliveryFee: new Prisma.Decimal(0),
    total: new Prisma.Decimal('120.00'),
    customer: {
      firstName: 'Мария', lastName: 'Иванова', phone: '+359888123456', email: 'maria@example.test',
      cardholder: { name: 'MARIA IVANOVA', email: 'card@example.test', billingAddress: 'Sofia' },
    },
    fulfilment, from_OrderLine_orderId: [], bankPaymentAttempts: [],
  };
  const prisma = { order: { findFirst: async () => order } } as unknown as PrismaService;
  const config = { get: () => 'key' } as unknown as ConfigService;
  return new OrderAccessService(config, prisma, {} as TransactionService, {} as OutboxService);
}

describe('saved order view', () => {
  it('returns the submitted contact and the pickup note, never the cardholder', async () => {
    const view = await service({ method: 'store_pickup', country: 'BG', pickupNote: 'След 18:00' })
      .viewOwned('guest', 'order');
    assert.deepEqual(view.contact, {
      firstName: 'Мария', lastName: 'Иванова', phone: '+359888123456', email: 'maria@example.test',
    });
    assert.deepEqual(view.receiving, { method: 'store_pickup', country: 'BG', pickupNote: 'След 18:00' });
    assert.ok(!JSON.stringify(view).includes('card@example.test'));
  });

  it('omits the pickup note when none was saved', async () => {
    const view = await service({ method: 'store_pickup', country: 'BG' }).viewOwned('guest', 'order');
    assert.deepEqual(view.receiving, { method: 'store_pickup', country: 'BG' });
  });
});

describe('pickup note validation', () => {
  const errors = (pickupNote: unknown) => validateSync(
    plainToInstance(CheckoutReceivingDto, { method: 'store_pickup', country: 'BG', pickupNote }),
  ).map((error) => error.property);

  it('accepts an optional plain-text note of up to 1000 characters', () => {
    assert.deepEqual(errors(undefined), []);
    assert.deepEqual(errors(''), []);
    assert.deepEqual(errors('  След 18:00, моля.  '), []);
    assert.deepEqual(errors('а'.repeat(1000)), []);
  });

  it('rejects markup and over-long notes', () => {
    assert.deepEqual(errors('<b>x</b>'), ['pickupNote']);
    assert.deepEqual(errors('а'.repeat(1001)), ['pickupNote']);
  });
});

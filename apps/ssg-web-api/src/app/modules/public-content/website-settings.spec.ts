import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Prisma } from '../../../generated/prisma/client';
import type { OutboxService } from '../../common/outbox/outbox.service';
import type { TransactionService } from '../../common/transactions/transaction.service';
import type { PrismaService } from '../../database/prisma.service';
import type { PublicContentService } from './public-content.service';
import { WebsiteSettingsDto } from './website-admin.dto';
import { WebsiteAdminService } from './website-admin.service';

const REQUEST = '3f0c6c43-6f0e-4b8a-9a64-2b1f0d6f7a11';

function harness() {
  const row = {
    version: 7, currency: 'EUR', ready: false, allowedProductTypes: [] as string[],
    allowedJewelleryTypeCodes: [] as string[], maxOnlinePrice: null as Prisma.Decimal | null,
    siteContacts: {}, cookieConfig: {}, coordinatorEmails: ['staff@example.test'],
  };
  const tx = {
    $executeRaw: async () => 0,
    dictionaryEntry: {
      findMany: async ({ where }: { where: { code: { in: string[] } } }) =>
        ['ring', 'earrings', 'necklace'].filter((code) => where.code.in.includes(code)).map((code) => ({ code })),
    },
    shopSettings: {
      findUnique: async () => row,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        const { version, maxOnlinePrice, ...rest } = data;
        void version;
        Object.assign(row, rest);
        if (maxOnlinePrice !== undefined) {
          row.maxOnlinePrice = maxOnlinePrice === null ? null : new Prisma.Decimal(String(maxOnlinePrice));
        }
        row.version += 1;
      },
    },
    auditEvent: { create: async () => ({}) },
  };
  const transactions = {
    serializable: async <T>(work: (client: unknown) => Promise<T>) => work(tx),
    executeIdempotentAction: async (_: unknown, __: unknown, work: () => Promise<{ body: object }>) =>
      ({ ...(await work()), replayed: false }),
    lockSettings: async () => ({ id: 1, version: row.version }),
  } as unknown as TransactionService;
  const db = { $transaction: async <T>(work: (client: unknown) => Promise<T>) => work(tx) } as unknown as PrismaService;
  const service = new WebsiteAdminService(
    db, transactions, { assertWebsiteConfiguration: () => undefined } as unknown as PublicContentService,
    { enqueue: async () => undefined } as unknown as OutboxService,
  );
  return { row, service };
}

type Saved = { version: number; online_sales: object };
const dto = (body: object) => plainToInstance(WebsiteSettingsDto, { request_id: REQUEST, ...body });
const enable = {
  ready: true, allowed_product_types: ['jewellery'], allowed_jewellery_type_codes: ['ring', 'earrings'],
  max_online_price: '2000.00',
};

describe('online-sales settings', () => {
  it('reads the current configuration, enables it, and restores the saved value unchanged', async () => {
    const { row, service } = harness();
    const before = await service.settings();
    assert.deepEqual(before.online_sales, {
      ready: false, allowed_product_types: [], allowed_jewellery_type_codes: [], max_online_price: null,
    });
    const saved = await service.saveSettings('actor',
      dto({ expected_version: 7, online_sales: enable })) as unknown as Saved;
    assert.deepEqual({ version: saved.version, online_sales: saved.online_sales },
      { version: 8, online_sales: enable });
    assert.deepEqual(row.coordinatorEmails, ['staff@example.test'], 'other settings are untouched');
    const restored = await service.saveSettings('actor',
      dto({ expected_version: 8, online_sales: before.online_sales })) as unknown as Saved;
    assert.deepEqual({ version: restored.version, online_sales: restored.online_sales },
      { version: 9, online_sales: before.online_sales });
  });

  it('rejects a stale version, unknown type codes and readiness with nothing sellable', async () => {
    const { row, service } = harness();
    await assert.rejects(service.saveSettings('actor', dto({ expected_version: 6, online_sales: enable })),
      ConflictException);
    for (const online_sales of [
      { ...enable, allowed_jewellery_type_codes: ['ring', 'tiara'] },
      { ...enable, allowed_product_types: [] },
      { ...enable, allowed_jewellery_type_codes: [] },
      { ...enable, max_online_price: '0.00' },
    ]) {
      await assert.rejects(service.saveSettings('actor', dto({ expected_version: 7, online_sales })),
        BadRequestException);
    }
    assert.equal(row.version, 7);
    assert.equal(row.ready, false);
  });

  it('validates the body shape', () => {
    const fields = (online_sales: object) =>
      validateSync(dto({ expected_version: 7, online_sales }), { whitelist: true, forbidNonWhitelisted: true })
        .flatMap((error) => (error.children ?? []).map((child) => child.property));
    assert.deepEqual(fields(enable), []);
    assert.deepEqual(fields({ ...enable, max_online_price: null }), []);
    assert.deepEqual(fields({ ...enable, max_online_price: 2000 }), ['max_online_price']);
    assert.deepEqual(fields({ ...enable, max_online_price: '2000' }), ['max_online_price']);
    assert.deepEqual(fields({ ...enable, allowed_product_types: ['watch'] }), ['allowed_product_types']);
    assert.deepEqual(fields({ ready: true }).sort(),
      ['allowed_jewellery_type_codes', 'allowed_product_types', 'max_online_price']);
    assert.deepEqual(fields({ ...enable, cart_limit: 5000 }), ['cart_limit']);
  });
});

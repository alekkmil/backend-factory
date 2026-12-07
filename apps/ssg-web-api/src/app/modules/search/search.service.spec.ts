import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import type { ProductReadService } from '../products/product-read.service';
import { PublicContentService } from '../public-content/public-content.service';
import type { SearchQueryDto } from './search.dto';
import { SearchService } from './search.service';

const settings = new Map([['NODE_ENV', 'production'], ['PUBLIC_SITE_ORIGIN', 'https://ssg.bg']]);
const config = { get: (key: string) => settings.get(key) } as unknown as ConfigService;

interface PolicyRow { id: string; kind: string; locale: string; title: string; body: string; url: string }

function service(policies: PolicyRow[]) {
  const client = {
    product: { count: async () => 0, findMany: async () => [] },
    contentTranslation: { findMany: async () => [] },
    store: { findMany: async () => [] },
    policyVersion: {
      findMany: async ({ where }: { where: { locale: string } }) =>
        policies.filter((policy) => policy.locale === where.locale),
    },
    $transaction: async <T>(work: (transaction: unknown) => Promise<T>) => work(client),
  };
  const prisma = client as unknown as PrismaService;
  const products = { catalogCandidates: async () => [] } as unknown as ProductReadService;
  return new SearchService(prisma, products, config, new PublicContentService(prisma, config, products));
}

const query = (locale: 'bg' | 'en', q: string) =>
  ({ locale, q, page_size: 24, product_page: 1, content_page: 1 }) as SearchQueryDto;

describe('search policy links', () => {
  // PROD 2026-12-06: policy versions saved under an earlier site origin are immutable, and
  // every query matching their text ("earring", "ring", "обеци") returned 503 ROUTE_CONFLICT.
  it('returns the canonical URL for a policy version saved under an earlier origin', async () => {
    const search = service([
      { id: 'a', kind: 'terms', locale: 'en', title: 'Terms', body: 'Earrings cannot be returned.',
        url: 'https://staging.example.test/en/terms' },
      { id: 'b', kind: 'delivery_returns', locale: 'bg', title: 'Доставка', body: 'Обеци не се връщат.',
        url: 'https://staging.example.test/%D0%B4%D0%BE%D1%81%D1%82%D0%B0%D0%B2%D0%BA%D0%B0-%D0%B8-%D0%B2%D1%80%D1%8A%D1%89%D0%B0%D0%BD%D0%B5' },
    ]);
    const en = await search.search(query('en', 'earring'));
    assert.deepEqual(en.content.items.map((item) => [item.type, item.url]),
      [['policy', 'https://ssg.bg/en/terms']]);
    const bg = await search.search(query('bg', 'обеци'));
    assert.deepEqual(bg.content.items.map((item) => decodeURI(item.url)),
      ['https://ssg.bg/доставка-и-връщане']);
  });

  it('still refuses a policy whose stored path is not its canonical route', async () => {
    const search = service([
      { id: 'a', kind: 'terms', locale: 'en', title: 'Terms', body: 'Earrings', url: 'https://ssg.bg/en/privacy' },
    ]);
    await assert.rejects(search.search(query('en', 'earring')), ServiceUnavailableException);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import type { ProductReadService } from '../products/product-read.service';
import { PublicContentService } from './public-content.service';

const ORIGIN = 'https://ssg.bg';
const settings = new Map([['NODE_ENV', 'production'], ['PUBLIC_SITE_ORIGIN', ORIGIN]]);
const config = { get: (key: string) => settings.get(key) } as unknown as ConfigService;

function database(cmsPaths: { path: string; locale: string }[] = []) {
  const client = {
    publicRoute: {
      findMany: async () => [],
      findFirst: async ({ where }: { where: { path: string; locale: string } }) =>
        cmsPaths.find((route) => route.path === where.path && route.locale === where.locale) ? { id: 'x' } : null,
    },
    policyVersion: { findMany: async () => [] },
    store: { findMany: async () => [{ code: 'nesebar', publicData: {} }, { code: 'sofia', publicData: {} }] },
    shopSettings: { findUnique: async () => null },
    $transaction: async <T>(work: (transaction: unknown) => Promise<T>) => work(client),
  };
  return client as unknown as PrismaService;
}

const PAIRS: [string, string][] = [
  ['/бижута/пръстени', '/en/jewelry/rings'],
  ['/бижута/обеци', '/en/jewelry/earrings'],
  ['/бижута/гривни', '/en/jewelry/bracelets'],
  ['/бижута/колиета-и-медальони', '/en/jewelry/necklaces-and-pendants'],
  ['/бижута/брошки', '/en/jewelry/brooches'],
  ['/бижута/кръстове', '/en/jewelry/crosses'],
  ['/бижута', '/en/jewelry'],
  ['/скъпоценни-камъни', '/en/gemstones'],
  ['/светът-на-ssg/всички', '/en/world-of-ssg/all'],
];
const url = (path: string) => new URL(path, ORIGIN).toString();

describe('sitemap feed', () => {
  it('lists the 18 listing URLs once each, with matching BG/EN alternates', async () => {
    const service = new PublicContentService(database(), config, {} as ProductReadService);
    const { items } = await service.seoUrls({ limit: 1000 });
    for (const [bg, en] of PAIRS) {
      for (const [locale, path] of [['bg', bg], ['en', en]] as const) {
        const matches = items.filter((item) => item.url === url(path));
        assert.equal(matches.length, 1, `${path} appears once`);
        assert.equal(matches[0].locale, locale);
        assert.deepEqual(matches[0].alternates, { bg: url(bg), en: url(en) });
      }
    }
  });

  it('keeps the boutique lists and drops the standalone boutique pages', async () => {
    const service = new PublicContentService(database(), config, {} as ProductReadService);
    const urls = (await service.seoUrls({ limit: 1000 })).items.map((item) => decodeURI(item.url));
    assert.ok(urls.includes(`${ORIGIN}/бутици`));
    assert.ok(urls.includes(`${ORIGIN}/en/boutiques`));
    for (const path of ['/магазини/софия', '/магазини/несебър', '/en/boutiques/sofia', '/en/boutiques/nesebar',
      '/бутици/софия', '/бутици/несебър']) {
      assert.ok(!urls.includes(`${ORIGIN}${path}`), `${path} is not listed`);
    }
  });

  it('does not repeat a listing that already has a CMS route', async () => {
    const service = new PublicContentService(database([{ path: '/бижута', locale: 'bg' }]), config, {} as ProductReadService);
    const { items } = await service.seoUrls({ limit: 1000 });
    assert.equal(items.filter((item) => item.url === url('/бижута')).length, 0);
    assert.equal(items.filter((item) => item.url === url('/en/jewelry')).length, 1);
  });
});

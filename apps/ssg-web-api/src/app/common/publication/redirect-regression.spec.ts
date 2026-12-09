import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import { LEGACY_SITE_HOSTS, parseRedirectSource } from './redirect-url';
import { RedirectService } from './redirect.service';

// Exact rows from the reviewed redirect table (SSG-301-reviewed.csv). Keys are built with the
// same parser the importer uses, so these are the stored rules as they exist after import.
const RINGS = { bg: '/бижута/пръстени', en: '/en/jewelry/rings', id: 'R003' };
const NECKLACES = { bg: '/бижута/колиета-и-медальони', en: '/en/jewelry/necklaces-and-pendants', id: 'R004' };
const HOME = '/';
const HOME_ID = 'R001';
const BOUTIQUES = '/бутици';
const BOUTIQUES_ID = 'R063';
const SORTS = [
  'sort_by=popularity&sort_order=desc',
  'sort_by=position&sort_order=asc&layout=products_multicolumns',
  'sort_by=position&sort_order=desc&layout=products_without_options',
  'sort_by=price&sort_order=asc',
  'sort_by=price&sort_order=desc',
  'sort_by=product&sort_order=asc',
  'sort_by=product&sort_order=desc',
  'sort_by=timestamp&sort_order=desc',
];
const TABLE: [string, { bg: string; en: string; id: string }, 'bg' | 'en'][] = [];
for (const [legacy, page] of [['prusteni', RINGS], ['kolieta', NECKLACES]] as const) {
  TABLE.push([`https://ssg.bg/bg/${legacy}/`, page, 'bg']);
  TABLE.push([`https://ssg.bg/bg/${legacy}/?sl=en`, page, 'en']);
  for (const sort of SORTS) TABLE.push([`https://ssg.bg/bg/${legacy}/?${sort}`, page, 'bg']);
}

const rules = [
  ...TABLE.map(([oldUrl, page, locale]) => {
    const key = parseRedirectSource(oldUrl, [...LEGACY_SITE_HOSTS]);
    return {
      id: oldUrl, sourcePath: key.path, sourceQuery: key.query, sourceLang: key.lang,
      targetKind: 'registry', targetLocale: locale, targetRouteId: page.id,
      targetProductId: null, targetContentId: null, targetUrl: null,
    };
  }),
  ...([['/bg', HOME_ID], ['/bg/magazini', BOUTIQUES_ID]] as const).map(([sourcePath, routeId]) => ({
    id: sourcePath, sourcePath, sourceQuery: '', sourceLang: 'bg',
    targetKind: 'registry', targetLocale: 'bg', targetRouteId: routeId,
    targetProductId: null, targetContentId: null, targetUrl: null,
  })),
  {
    id: 'index-44', sourcePath: '/index.php', sourceQuery: 'dispatch=pages.view&page_id=44', sourceLang: '*',
    targetKind: 'registry', targetLocale: 'bg', targetRouteId: 'R064',
    targetProductId: null, targetContentId: null, targetUrl: null,
  },
];

const database = {
  publicRoute: { findMany: async () => [] },
  redirectRule: {
    findMany: async ({ where }: { where: { sourcePath: string; sourceLang: { in: string[] } } }) =>
      rules.filter((rule) => rule.sourcePath === where.sourcePath && where.sourceLang.in.includes(rule.sourceLang)),
  },
} as unknown as PrismaService;
const settings = new Map([['PUBLIC_SITE_ORIGIN', 'https://ssg.bg'], ['NODE_ENV', 'test']]);
const config = { get: (key: string) => settings.get(key) } as unknown as ConfigService;
const service = new RedirectService(database, config);
const site = (path: string) => new URL(path, 'https://ssg.bg').toString();

/**
 * One 301 to the expected page (carrying only the approved attribution parameters), and the
 * destination itself does not redirect again.
 */
async function assertSingleHop(oldUrl: string, expectedPath: string, forwarded = '') {
  const first = await service.lookup(oldUrl);
  assert.deepEqual(first,
    { status: 301, location: `${site(expectedPath)}${forwarded ? `?${forwarded}` : ''}` }, oldUrl);
  const destination = new URL((first as { location: string }).location);
  await assert.rejects(service.lookup(`${destination.pathname}${destination.search}`), NotFoundException,
    `${expectedPath} is served as a page, not redirected again`);
}

describe('legacy redirect regression', () => {
  for (const [legacy, page] of [['prusteni', RINGS], ['kolieta', NECKLACES]] as const) {
    it(`/bg/${legacy}/ and ?sl=en go to the BG and EN listing`, async () => {
      await assertSingleHop(`/bg/${legacy}/`, page.bg);
      await assertSingleHop(`/bg/${legacy}/?sl=en`, page.en);
    });

    it(`every /bg/${legacy}/ sorting URL in the table goes to the BG listing`, async () => {
      for (const sort of SORTS) await assertSingleHop(`/bg/${legacy}/?${sort}`, page.bg);
    });

    it(`every /bg/${legacy}/ sorting URL with sl=en goes to the EN listing`, async () => {
      for (const sort of SORTS) {
        await assertSingleHop(`/bg/${legacy}/?${sort}&sl=en`, page.en);
        await assertSingleHop(`/bg/${legacy}/?sl=EN&${sort}&utm_source=newsletter`, page.en,
          'utm_source=newsletter');
      }
    });
  }

  it('sorting URLs not in the table still resolve to their listing', async () => {
    await assertSingleHop('/bg/prusteni/?sort_by=bestsellers&sort_order=asc&items_per_page=48', RINGS.bg);
  });

  it('index.php?dispatch=pages.view&page_id=44 goes to /контакти, regardless of order or tracking', async () => {
    await assertSingleHop('/index.php?dispatch=pages.view&page_id=44', '/контакти');
    await assertSingleHop('/index.php?page_id=44&gclid=x&dispatch=pages.view', '/контакти', 'gclid=x');
  });

  // PROD 2026-12-09: ad clicks on legacy URLs lost gclid/utm on the 301, and gad_campaignid
  // (not recognised as tracking) turned the redirect into a 404.
  it('tracking parameters never change the match and approved attribution survives the 301', async () => {
    const ads = 'gclid=Abc-1_2&gbraid=g1&wbraid=w1&gad_source=1&gad_campaignid=99&utm_source=google&utm_medium=cpc';
    for (const [legacy, expected] of [
      ['/bg/', HOME], ['/bg/magazini/', BOUTIQUES], ['/bg/prusteni/', RINGS.bg],
    ] as const) {
      for (const name of ['gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid', 'utm_campaign', 'fbclid']) {
        const plain = await service.lookup(`${legacy}?${name}=x`);
        assert.equal(plain.status, 301, `${legacy}?${name}`);
      }
      const first = await service.lookup(`${legacy}?${ads}&fbclid=zzz&_ga=1`);
      assert.deepEqual(first, { status: 301, location: `${site(expected)}?${ads}` });
      // No loop: the destination with the forwarded parameters is a page, not another redirect.
      const destination = new URL((first as { location: string }).location);
      await assert.rejects(service.lookup(`${destination.pathname}${destination.search}`), NotFoundException);
    }
    assert.deepEqual(await service.lookup('/bg/prusteni/?utm_source=x&sl=en&sort_by=price&sort_order=asc'),
      { status: 301, location: `${site(RINGS.en)}?utm_source=x` });
  });

  it('unknown index.php links and unknown sorting paths are 404, not redirected', async () => {
    await assert.rejects(service.lookup('/index.php?dispatch=_no_page'), NotFoundException);
    await assert.rejects(service.lookup('/index.php?dispatch=pages.view&page_id=999'), NotFoundException);
    await assert.rejects(service.lookup('/bg/unknown-category/?sort_by=price&sort_order=asc'), NotFoundException);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import { parseRedirectSource } from './redirect-url';
import { RedirectService } from './redirect.service';

// ---- Minimal in-memory stand-in for the Prisma calls the redirect service makes ----

type Row = Record<string, unknown>;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((branch) => matches(row, branch));
    if (key === 'AND') return (condition as Row[]).every((branch) => matches(row, branch));
    const value = row[key];
    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
      const operators = condition as Row;
      if ('in' in operators && !(operators.in as unknown[]).includes(value)) return false;
      if ('not' in operators && value === operators.not) return false;
      return true;
    }
    return value === condition;
  });
}

function model(rows: Row[]) {
  return {
    findMany: async ({ where }: { where?: Row } = {}) => rows.filter((row) => matches(row, where)),
    findFirst: async ({ where }: { where?: Row } = {}) => rows.find((row) => matches(row, where)) ?? null,
  };
}

const HOME = 'c0000000-0000-4000-8000-000000000001';

function fakeDatabase(rules: Row[]) {
  const client = {
    publicRoute: model([
      { path: '/', locale: 'bg', state: 'current', productId: null, contentId: HOME },
      { path: '/en/', locale: 'en', state: 'current', productId: null, contentId: HOME },
    ]),
    contentTranslation: model([
      { contentId: HOME, locale: 'bg', published: true },
      { contentId: HOME, locale: 'en', published: true },
    ]),
    product: model([]),
    redirectRule: model(rules),
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    $transaction: async <T>(work: (transaction: unknown) => Promise<T>) => work(client),
  };
  return client as unknown as PrismaService;
}

const settings = new Map([
  ['PUBLIC_SITE_ORIGIN', 'https://dev.example.test'],
  ['MEDIA_CDN_BASE_URL', 'https://cdn.example.test/'],
  ['NODE_ENV', 'test'],
]);
const config = { get: (key: string) => settings.get(key) } as unknown as ConfigService;
const site = (path: string) => new URL(path, 'https://dev.example.test').toString();

function rule(sourcePath: string, sourceQuery: string, sourceLang: string, target: Row): Row {
  return {
    id: `${sourcePath}?${sourceQuery}#${sourceLang}`, sourcePath, sourceQuery, sourceLang,
    targetKind: 'registry', targetLocale: null, targetProductId: null, targetContentId: null,
    targetRouteId: null, targetUrl: null, ...target,
  };
}

const storedRules = [
  rule('/index.php', 'dispatch=pages.view&page_id=44', '*', { targetLocale: 'bg', targetRouteId: 'R064' }),
  rule('/en', 'sl=en', 'en', { targetKind: 'route', targetLocale: 'en', targetContentId: HOME }),
  rule('/bg/magazini', '', 'bg', { targetLocale: 'bg', targetRouteId: 'R063' }),
  rule('/bg/magazini', 'sl=en', 'en', { targetLocale: 'en', targetRouteId: 'R063' }),
];

describe('redirect source key', () => {
  it('keeps functional parameters, ignores tracking ones and reads sl first', () => {
    const hosts = ['ssg.bg', 'www.ssg.bg'];
    assert.deepEqual(
      parseRedirectSource('https://ssg.bg/index.php?page_id=44&utm_source=x&dispatch=pages.view&gclid=1&fbclid=2', hosts),
      { path: '/index.php', query: 'dispatch=pages.view&page_id=44', lang: '*', canonicalHost: true },
    );
    assert.equal(parseRedirectSource('/index.php?dispatch=_no_page', hosts).query, 'dispatch=_no_page');
    const english = parseRedirectSource('https://ssg.bg/bg/grivni/grivna-s-choveche/?sl=EN&utm_medium=y', hosts);
    assert.equal(english.lang, 'en');
    assert.equal(english.query, 'sl=en');
    assert.equal(english.path, '/bg/grivni/grivna-s-choveche');
    assert.equal(parseRedirectSource('http://www.ssg.bg/', hosts).canonicalHost, false);
  });
});

describe('redirect lookup', () => {
  const service = new RedirectService(fakeDatabase(storedRules), config);

  it('/index.php?dispatch=pages.view&page_id=44 returns 301 to /контакти', async () => {
    assert.deepEqual(await service.lookup('/index.php?dispatch=pages.view&page_id=44'),
      { status: 301, location: site('/контакти') });
  });

  it('matches regardless of parameter order and tracking parameters, forwarding attribution', async () => {
    assert.deepEqual(await service.lookup('/index.php?utm_source=news&page_id=44&gclid=abc&dispatch=pages.view'),
      { status: 301, location: `${site('/контакти')}?utm_source=news&gclid=abc` });
  });

  it('/index.php?dispatch=_no_page returns 404', async () => {
    await assert.rejects(service.lookup('/index.php?dispatch=_no_page'), NotFoundException);
  });

  it('/en/?sl=en returns one 301 to /en/, and /en/ itself returns 200', async () => {
    assert.deepEqual(await service.lookup('/en/?sl=en'), { status: 301, location: site('/en/') });
    assert.deepEqual(await service.lookup('/en/'), { status: 200, url: site('/en/') });
  });

  it('/bg/magazini/ and /bg/magazini/?sl=en resolve to their own boutique pages', async () => {
    assert.deepEqual(await service.lookup('/bg/magazini/'), { status: 301, location: site('/бутици') });
    assert.deepEqual(await service.lookup('/bg/magazini/?sl=en'), { status: 301, location: site('/en/boutiques') });
  });
});

describe('redirect preview', () => {
  const service = new RedirectService(fakeDatabase([]), config);
  const row = (old_url: string, new_url: string) => ({ old_url, new_url, http_status: '301' });

  it('recognises the crosses and boutiques targets', async () => {
    const report = await service.preview([
      row('https://ssg.bg/bg/medaloni/kryst-s-diamanti/', 'https://ssg.bg/бижута/кръстове'),
      row('https://ssg.bg/bg/medaloni/kryst-s-diamanti/?sl=en', 'https://ssg.bg/en/jewelry/crosses'),
      row('https://ssg.bg/bg/stores/', 'https://ssg.bg/бутици'),
    ]);
    assert.deepEqual((report.items ?? []).map((item) => [item.status, item.target?.location]), [
      ['new', site('/бижута/кръстове')],
      ['new', site('/en/jewelry/crosses')],
      ['new', site('/бутици')],
    ]);
  });

  it('classifies homepage, query and boutique rows', async () => {
    const report = await service.preview([
      row('http://www.ssg.bg/', 'https://ssg.bg/'),
      row('https://ssg.bg/en/?sl=en', 'https://ssg.bg/en/'),
      row('https://ssg.bg/en/', 'https://ssg.bg/en/'),
      row('https://ssg.bg/index.php?dispatch=pages.view&page_id=44', 'https://ssg.bg/контакти'),
      row('https://ssg.bg/index.php?dispatch=other', 'https://ssg.bg/en/contact'),
      row('https://ssg.bg/bg/magazini/', 'https://ssg.bg/бутици'),
      row('https://ssg.bg/bg/magazini/?sl=en', 'https://ssg.bg/en/boutiques'),
      row('http://ssg.bg/bg/magazini/', 'https://ssg.bg/бутици'),
      row('https://ssg.bg/bg/old-boutiques/', 'https://ssg.bg/магазини'),
    ]);
    const outcome = (report.items ?? []).map((item) => [item.status, item.code ?? null]);
    assert.deepEqual(outcome, [
      ['skipped', 'CANONICAL_HOST_RULE'],
      ['new', null],
      ['conflict', 'REDIRECT_LOOP'],
      ['new', null],
      ['new', null],
      ['new', null],
      ['new', null],
      ['duplicate', null],
      ['invalid', 'TARGET_NOT_FOUND'],
    ]);
    assert.equal(report.items?.[1].target?.location, site('/en/'));
    assert.equal(report.items?.[6].target?.location, site('/en/boutiques'));
    assert.equal(report.ready_to_import, false);
  });
});

import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../../generated/prisma/client';
import type { Locale, RedirectTargetKind } from '../../../generated/prisma/enums';
import { PrismaService } from '../../database/prisma.service';
import { configurationUrl } from '../../modules/products/product-read.service';
import { routeRegistry } from './route-registry';
import {
  attributionQuery, LEGACY_SITE_HOSTS, parseRedirectCsv, parseRedirectSource, parseRedirectTarget, pathCandidates,
  redundantLanguageFallback, RedirectUrlError, withoutPresentationParameters,
} from './redirect-url';
import type { RedirectRowInput, RedirectSource, SourceLang } from './redirect-url';

export type { RedirectRowInput } from './redirect-url';

/** Single-request limit; larger tables go through a chunked validation session. */
const MAX_ROWS = 20000;
const MAX_SESSION_ROWS = 50000;
const IMPORT_LOCK = 'redirect-rule-import';

type ItemStatus = 'new' | 'unchanged' | 'duplicate' | 'skipped' | 'invalid' | 'conflict';

type TargetIdentity =
  | { kind: 'route'; locale: Locale; productId: string | null; contentId: string | null }
  | { kind: 'registry'; locale: Locale; routeId: string }
  | { kind: 'media'; url: string };

interface ResolvedTarget {
  identity: TargetIdentity;
  /** Current absolute location the rule redirects to today. */
  location: string;
  /** Current site path (route/registry) for loop detection. */
  path: string | null;
}

/** Where a row came from in a chunked session (for the admin to find it in the file). */
interface RowRef {
  chunk_index: number;
  chunk_row: number;
}

type InputRow = RedirectRowInput & { ref?: RowRef };

export interface RedirectItemResult {
  row: number;
  ref?: RowRef;
  old_url: string;
  new_url: string;
  http_status: string;
  status: ItemStatus;
  code?: string;
  duplicate_of_row?: number;
  source?: { path: string; query: string; lang: SourceLang };
  target?: {
    kind: RedirectTargetKind;
    locale: Locale | null;
    entity_type: 'product' | 'content' | null;
    entity_id: string | null;
    route_id: string | null;
    location: string;
  };
  warnings?: string[];
}

interface Classification {
  items: RedirectItemResult[];
  create: { source: RedirectSource; target: TargetIdentity; sourceRef: string }[];
}

interface RouteRow {
  path: string;
  locale: Locale;
  state: 'current' | 'redirect' | 'gone';
  productId: string | null;
  contentId: string | null;
}

type RuleRecord = Prisma.RedirectRuleGetPayload<Record<string, never>>;

function ruleKey(path: string, query: string, lang: string): string {
  return `${path}\u0000${query}\u0000${lang}`;
}

function identityKey(identity: TargetIdentity): string {
  if (identity.kind === 'media') return `media:${identity.url}`;
  if (identity.kind === 'registry') return `registry:${identity.routeId}:${identity.locale}`;
  return `route:${identity.productId ?? ''}:${identity.contentId ?? ''}:${identity.locale}`;
}

function ruleIdentity(rule: {
  targetKind: RedirectTargetKind; targetLocale: Locale | null; targetProductId: string | null;
  targetContentId: string | null; targetRouteId: string | null; targetUrl: string | null;
}): TargetIdentity {
  if (rule.targetKind === 'media') return { kind: 'media', url: rule.targetUrl ?? '' };
  if (rule.targetKind === 'registry') {
    return { kind: 'registry', locale: rule.targetLocale ?? 'bg', routeId: rule.targetRouteId ?? '' };
  }
  return {
    kind: 'route', locale: rule.targetLocale ?? 'bg',
    productId: rule.targetProductId, contentId: rule.targetContentId,
  };
}

const staticRegistry = routeRegistry.filter((entry) => !entry.bg.includes('{') && !entry.en.includes('{'));

function registryMatch(path: string): { routeId: string; locale: Locale; path: string } | null {
  const candidates = pathCandidates(path);
  for (const entry of staticRegistry) {
    if (candidates.includes(entry.bg)) return { routeId: entry.id, locale: 'bg', path: entry.bg };
    if (candidates.includes(entry.en)) return { routeId: entry.id, locale: 'en', path: entry.en };
  }
  return null;
}

/**
 * Lookup order for a source: exact key, then a redundant ?sl= falling back to the plain path,
 * then the same two without sorting/layout parameters; each tried in the source language, then
 * the language-neutral key. Returns the first stored rule.
 */
function pickRule(rules: RuleRecord[], source: RedirectSource): RuleRecord | null {
  const queries = [source.query];
  const fallback = redundantLanguageFallback(source);
  if (fallback !== null) queries.push(fallback);
  // An unmapped sorting/layout variant (e.g. ?sort_by=price&sl=en) means the same listing.
  const plain = withoutPresentationParameters(source.query);
  if (plain !== source.query) {
    queries.push(plain);
    const plainFallback = redundantLanguageFallback({ ...source, query: plain });
    if (plainFallback !== null) queries.push(plainFallback);
  }
  for (const query of queries) {
    for (const lang of [source.lang, '*']) {
      const rule = rules.find((item) => item.sourceQuery === query && item.sourceLang === lang);
      if (rule) return rule;
    }
  }
  return null;
}

/**
 * Rejects publishing a page at a path that an imported redirect already claims
 * (live pages and mappings must never collide). Mappings that need a query (e.g. ?sl=en or
 * ?dispatch=...) never shadow the plain path and do not block it.
 */
export async function assertNoRedirectRuleAt(
  transaction: Prisma.TransactionClient,
  path: string,
  locale: Locale,
): Promise<void> {
  const rule = await transaction.redirectRule.findFirst({
    where: {
      sourcePath: { in: pathCandidates(path) }, sourceQuery: '', sourceLang: { in: [locale, '*'] },
    },
    select: { id: true },
  });
  if (rule) {
    throw new ConflictException({ code: 'ROUTE_REDIRECT_CONFLICT', message_key: 'errors.route_unavailable' });
  }
}

@Injectable()
export class RedirectService {
  private readonly logger = new Logger(RedirectService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  rowsFrom(input: { rows?: RedirectRowInput[]; csv?: string }, maxRows = MAX_ROWS): RedirectRowInput[] {
    if ((input.rows ? 1 : 0) + (input.csv !== undefined ? 1 : 0) !== 1) {
      throw new BadRequestException({ code: 'REDIRECT_ROWS_OR_CSV_REQUIRED', message_key: 'errors.validation' });
    }
    let rows: RedirectRowInput[];
    try {
      rows = input.rows ?? parseRedirectCsv(input.csv ?? '');
    } catch (error) {
      if (error instanceof RedirectUrlError) {
        throw new BadRequestException({ code: error.code, message_key: 'errors.validation' });
      }
      throw error;
    }
    if (rows.length === 0 || rows.length > maxRows) {
      throw new BadRequestException({ code: 'REDIRECT_ROW_COUNT_INVALID', message_key: 'errors.validation' });
    }
    return rows.map((row) => ({
      old_url: String(row.old_url ?? ''), new_url: String(row.new_url ?? ''), http_status: row.http_status,
    }));
  }

  async preview(rows: InputRow[], options: { includeItems?: boolean } = {}) {
    return this.prisma.$transaction(
      async (transaction) => this.report(await this.classify(transaction, rows), false, options.includeItems ?? true),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 120000 },
    );
  }

  /**
   * Saves approved 301 rows. Re-importing the same mapping is a no-op ("unchanged").
   * Without skip_invalid, any invalid or conflicting row rejects the whole batch.
   */
  async import(
    actorId: string, rows: InputRow[], skipInvalid: boolean,
    after?: (transaction: Prisma.TransactionClient, batchId: string) => Promise<void>,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${IMPORT_LOCK}))`;
      const classification = await this.classify(transaction, rows);
      const report = this.report(classification, true, rows.length <= 200);
      if (!skipInvalid && (report.summary.invalid > 0 || report.summary.conflict > 0)) {
        throw new ConflictException({
          code: 'REDIRECT_IMPORT_REJECTED', message_key: 'errors.validation',
          summary: report.summary, by_code: report.by_code, issues: report.issues.slice(0, 500),
        });
      }
      const batchId = randomUUID();
      const created = classification.create.length === 0 ? { count: 0 }
        : await transaction.redirectRule.createMany({
          data: classification.create.map(({ source, target, sourceRef }) => ({
            sourcePath: source.path, sourceQuery: source.query, sourceLang: source.lang, sourceRef,
            importBatchId: batchId, createdById: actorId, targetKind: target.kind,
            targetLocale: target.kind === 'media' ? null : target.locale,
            targetProductId: target.kind === 'route' ? target.productId : null,
            targetContentId: target.kind === 'route' ? target.contentId : null,
            targetRouteId: target.kind === 'registry' ? target.routeId : null,
            targetUrl: target.kind === 'media' ? target.url : null,
          })),
          skipDuplicates: true,
        });
      await transaction.auditEvent.create({
        data: {
          actorId, action: 'redirect_import', subjectType: 'RedirectRule', subjectId: batchId,
          eventKey: `redirect-import:${batchId}`,
          after: { ...report.summary, created: created.count, skip_invalid: skipInvalid },
        },
      });
      if (after) await after(transaction, batchId);
      this.logger.log(`Redirect import ${batchId}: ${created.count} created`);
      return { import_batch_id: batchId, created: created.count, ...report };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 300000 });
  }

  // ---- Chunked validation sessions (tables too large for one request) ----

  async createSession(actorId: string, label: string | undefined) {
    const session = await this.prisma.redirectImportSession.create({
      data: { createdById: actorId, label: label ?? null }, select: { id: true, createdAt: true },
    });
    return { session_id: session.id, created_at: session.createdAt.toISOString() };
  }

  /** Stores (or replaces, so retries are safe) one chunk of the table. */
  async putChunk(sessionId: string, chunkIndex: number, rows: RedirectRowInput[]) {
    return this.prisma.$transaction(async (transaction) => {
      const session = await this.lockedSession(transaction, sessionId);
      if (session.importedAt) {
        throw new ConflictException({ code: 'REDIRECT_SESSION_IMPORTED', message_key: 'errors.version_conflict' });
      }
      const others = await transaction.redirectImportChunk.aggregate({
        where: { sessionId, chunkIndex: { not: chunkIndex } }, _sum: { rowCount: true }, _count: true,
      });
      if ((others._sum.rowCount ?? 0) + rows.length > MAX_SESSION_ROWS) {
        throw new BadRequestException({ code: 'REDIRECT_ROW_COUNT_INVALID', message_key: 'errors.validation' });
      }
      const data = { rowCount: rows.length, rows: rows as unknown as Prisma.InputJsonValue };
      await transaction.redirectImportChunk.upsert({
        where: { sessionId_chunkIndex: { sessionId, chunkIndex } },
        create: { sessionId, chunkIndex, ...data },
        update: data,
      });
      return {
        session_id: sessionId, chunk_index: chunkIndex, rows: rows.length,
        chunks: others._count + 1, total_rows: (others._sum.rowCount ?? 0) + rows.length,
      };
    });
  }

  /** One consolidated report across every chunk: duplicates and conflicts across chunks included. */
  async sessionReport(sessionId: string) {
    const { session, rows, chunks } = await this.sessionRows(sessionId);
    return { session_id: session.id, label: session.label, chunks, ...(await this.preview(rows, { includeItems: false })) };
  }

  async sessionImport(actorId: string, sessionId: string, skipInvalid: boolean) {
    const { session, rows, chunks } = await this.sessionRows(sessionId);
    const result = await this.import(actorId, rows, skipInvalid, async (transaction, batchId) => {
      await transaction.redirectImportSession.update({
        where: { id: session.id }, data: { importedAt: new Date(), importBatchId: batchId },
      });
    });
    return { session_id: session.id, chunks, ...result };
  }

  private async lockedSession(transaction: Prisma.TransactionClient, sessionId: string) {
    await transaction.$executeRaw`SELECT 1 FROM "RedirectImportSession" WHERE id = ${sessionId}::uuid FOR UPDATE`;
    const session = await transaction.redirectImportSession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException();
    return session;
  }

  private async sessionRows(sessionId: string) {
    const session = await this.prisma.redirectImportSession.findUnique({
      where: { id: sessionId },
      include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
    });
    if (!session) throw new NotFoundException();
    if (session.chunks.length === 0) {
      throw new BadRequestException({ code: 'REDIRECT_SESSION_EMPTY', message_key: 'errors.validation' });
    }
    const rows: InputRow[] = [];
    for (const chunk of session.chunks) {
      const stored = Array.isArray(chunk.rows) ? chunk.rows : [];
      stored.forEach((value, index) => {
        const row = (value ?? {}) as Record<string, unknown>;
        rows.push({
          old_url: String(row.old_url ?? ''), new_url: String(row.new_url ?? ''),
          http_status: typeof row.http_status === 'number' ? row.http_status : String(row.http_status ?? ''),
          ref: { chunk_index: chunk.chunkIndex, chunk_row: index + 1 },
        });
      });
    }
    const chunks = session.chunks.map((chunk) => ({ chunk_index: chunk.chunkIndex, rows: chunk.rowCount }));
    return { session, rows, chunks };
  }

  // ---- Lookup ----

  /** Stored rule for an old URL (admin verification). */
  async describe(url: string) {
    const source = this.parseSourceOrThrow(url);
    const rule = pickRule(await this.rulesFor(source), source);
    if (!rule) throw new NotFoundException();
    const resolved = await this.lookup(url).catch(() => null);
    return {
      id: rule.id,
      source: { path: rule.sourcePath, query: rule.sourceQuery, lang: rule.sourceLang },
      source_ref: rule.sourceRef,
      target: {
        kind: rule.targetKind, locale: rule.targetLocale, product_id: rule.targetProductId,
        content_id: rule.targetContentId, route_id: rule.targetRouteId, url: rule.targetUrl,
      },
      import_batch_id: rule.importBatchId, created_at: rule.createdAt.toISOString(),
      resolves_to: resolved,
    };
  }

  /**
   * Public lookup for any requested URL (path + query): a live page (200), a previous URL of a
   * page (301 to its current URL) or an imported mapping (301). Every redirect is a single hop.
   * A request carrying functional or language parameters checks mappings first, so
   * /en/?sl=en can redirect to /en/ while /en/ itself stays a live page.
   * Tracking parameters never take part in matching; the approved attribution ones (gclid,
   * gbraid, wbraid, gad_source, gad_campaignid, utm_*) are carried over to a same-site Location.
   */
  async lookup(url: string): Promise<{ status: 200; url: string } | { status: 301; location: string }> {
    const result = await this.resolve(url);
    if (result.status !== 301) return result;
    const attribution = attributionQuery(url);
    const location = new URL(result.location);
    if (!attribution || location.origin !== this.siteOrigin().origin) return result;
    location.search = attribution;
    return { status: 301, location: location.toString() };
  }

  private async resolve(url: string): Promise<{ status: 200; url: string } | { status: 301; location: string }> {
    const source = this.parseSourceOrThrow(url);
    if (source.query !== '') {
      const mapped = await this.mappedLocation(source);
      if (mapped) return { status: 301, location: mapped };
    }
    const origin = this.siteOrigin();
    const routes = await this.prisma.publicRoute.findMany({
      where: { path: { in: pathCandidates(source.path) } },
      select: { path: true, locale: true, state: true, productId: true, contentId: true },
    });
    const route = routes.find((item) => item.path === source.path) ?? routes[0];
    if (route) {
      if (route.state === 'gone') throw new GoneException();
      const current = await this.currentRoute(route.productId, route.contentId, route.locale);
      if (current) {
        return current === route.path && route.state === 'current'
          ? { status: 200, url: new URL(current, origin).toString() }
          : { status: 301, location: new URL(current, origin).toString() };
      }
    }
    if (source.query === '') {
      const mapped = await this.mappedLocation(source);
      if (mapped) return { status: 301, location: mapped };
    }
    throw new NotFoundException();
  }

  private async rulesFor(source: RedirectSource): Promise<RuleRecord[]> {
    return this.prisma.redirectRule.findMany({
      where: { sourcePath: source.path, sourceLang: { in: [source.lang, '*'] } },
    });
  }

  private async mappedLocation(source: RedirectSource): Promise<string | null> {
    const rule = pickRule(await this.rulesFor(source), source);
    if (!rule) return null;
    const identity = ruleIdentity(rule);
    if (identity.kind === 'media') return identity.url;
    const origin = this.siteOrigin();
    if (identity.kind === 'registry') {
      const entry = routeRegistry.find((item) => item.id === identity.routeId);
      return entry ? new URL(entry[identity.locale], origin).toString() : null;
    }
    const current = await this.currentRoute(identity.productId, identity.contentId, identity.locale);
    return current ? new URL(current, origin).toString() : null;
  }

  private parseSourceOrThrow(url: string): RedirectSource {
    try {
      return parseRedirectSource(url, this.siteHosts());
    } catch (error) {
      if (error instanceof RedirectUrlError) {
        throw new BadRequestException({ code: error.code, message_key: 'errors.validation' });
      }
      throw error;
    }
  }

  /** Current path of a published owner in a locale, or null when it is not publicly live. */
  private async currentRoute(
    productId: string | null, contentId: string | null, locale: Locale,
  ): Promise<string | null> {
    const owners = await this.loadOwners(
      this.prisma, productId ? [productId] : [], contentId ? [contentId] : [],
    );
    return owners(productId, contentId, locale);
  }

  /**
   * Loads publication state and current routes for many owners in four queries and returns a
   * resolver: owner + locale → current path, or null when not publicly live.
   */
  private async loadOwners(
    client: Prisma.TransactionClient | PrismaService, productIds: string[], contentIds: string[],
  ) {
    const products = productIds.length === 0 ? [] : await client.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, publicationStatus: true, currentRevisionIdRelation: { select: { state: true } } },
    });
    const liveProducts = new Set(products
      .filter((product) => product.publicationStatus === 'published' &&
        product.currentRevisionIdRelation?.state === 'published')
      .map((product) => product.id));
    const translations = contentIds.length === 0 ? [] : await client.contentTranslation.findMany({
      where: { contentId: { in: contentIds }, published: true }, select: { contentId: true, locale: true },
    });
    const liveContent = new Set(translations.map((row) => `${row.contentId}:${row.locale}`));
    const ownerFilters: Prisma.PublicRouteWhereInput[] = [];
    if (productIds.length) ownerFilters.push({ productId: { in: productIds } });
    if (contentIds.length) ownerFilters.push({ contentId: { in: contentIds } });
    const currentRoutes = ownerFilters.length === 0 ? [] : await client.publicRoute.findMany({
      where: { state: 'current', OR: ownerFilters },
      select: { path: true, locale: true, productId: true, contentId: true },
    });
    const currentByOwner = new Map(currentRoutes.map((route) =>
      [`${route.productId ?? ''}:${route.contentId ?? ''}:${route.locale}`, route.path]));
    return (productId: string | null, contentId: string | null, locale: Locale): string | null => {
      if (productId ? !liveProducts.has(productId) : !contentId || !liveContent.has(`${contentId}:${locale}`)) {
        return null;
      }
      return currentByOwner.get(`${productId ?? ''}:${contentId ?? ''}:${locale}`) ?? null;
    };
  }

  private siteHosts(): string[] {
    const hosts = [...LEGACY_SITE_HOSTS];
    const configured = this.config.get<string>('PUBLIC_SITE_ORIGIN');
    if (configured) {
      try { hosts.push(new URL(configured).host.toLowerCase()); } catch { /* validated on use */ }
    }
    return hosts;
  }

  private siteOrigin(): URL {
    return configurationUrl(this.config, 'PUBLIC_SITE_ORIGIN', this.config.get<string>('NODE_ENV') === 'production');
  }

  private mediaBase(): URL | null {
    try {
      return configurationUrl(this.config, 'MEDIA_CDN_BASE_URL', this.config.get<string>('NODE_ENV') === 'production');
    } catch {
      return null;
    }
  }

  // ---- Classification ----

  private async classify(transaction: Prisma.TransactionClient, rows: InputRow[]): Promise<Classification> {
    const hosts = this.siteHosts();
    const media = this.mediaBase();
    const origin = this.siteOrigin();
    const parsed = rows.map((row, index) => {
      const base = {
        row: index + 1, ...(row.ref ? { ref: row.ref } : {}),
        old_url: String(row.old_url ?? ''), new_url: String(row.new_url ?? ''),
        http_status: String(row.http_status ?? '').trim(),
      };
      if (base.http_status !== '301') {
        return { base, error: { status: 'skipped' as const, code: 'STATUS_NOT_301' } };
      }
      try {
        const source = parseRedirectSource(base.old_url, hosts);
        const target = parseRedirectTarget(base.new_url, hosts, media);
        return { base, source, target };
      } catch (error) {
        if (error instanceof RedirectUrlError) {
          return { base, error: { status: 'invalid' as const, code: error.code } };
        }
        throw error;
      }
    });

    // Bulk prefetch everything the per-row checks need.
    const sitePaths = new Set<string>();
    const sourcePaths = new Set<string>();
    const objectKeys = new Set<string>();
    for (const item of parsed) {
      if (!('source' in item) || !item.source || !item.target) continue;
      pathCandidates(item.source.path).forEach((path) => sitePaths.add(path));
      sourcePaths.add(item.source.path);
      if (item.target.kind === 'site') {
        pathCandidates(item.target.path).forEach((path) => { sitePaths.add(path); sourcePaths.add(path); });
      } else objectKeys.add(item.target.objectKey);
    }
    const routeRows: RouteRow[] = sitePaths.size === 0 ? [] : await transaction.publicRoute.findMany({
      where: { path: { in: [...sitePaths] } },
      select: { path: true, locale: true, state: true, productId: true, contentId: true },
    });
    const routesByPath = new Map(routeRows.map((route) => [route.path, route]));
    const existingRules = sourcePaths.size === 0 ? [] : await transaction.redirectRule.findMany({
      where: { sourcePath: { in: [...sourcePaths] } },
    });
    const rulesByKey = new Map(existingRules.map((rule) =>
      [ruleKey(rule.sourcePath, rule.sourceQuery, rule.sourceLang), rule]));
    const approvedKeys = await this.approvedObjectKeys(transaction, [...objectKeys]);
    const productIds = new Set<string>();
    const contentIds = new Set<string>();
    for (const owner of [...routeRows, ...existingRules.map((rule) => ({
      productId: rule.targetProductId, contentId: rule.targetContentId,
    }))]) {
      if (owner.productId) productIds.add(owner.productId);
      if (owner.contentId) contentIds.add(owner.contentId);
    }
    const current = await this.loadOwners(transaction, [...productIds], [...contentIds]);

    const resolveIdentity = (identity: TargetIdentity): ResolvedTarget | string => {
      if (identity.kind === 'media') return { identity, location: identity.url, path: null };
      if (identity.kind === 'registry') {
        const entry = routeRegistry.find((item) => item.id === identity.routeId);
        if (!entry) return 'TARGET_NOT_FOUND';
        return { identity, location: new URL(entry[identity.locale], origin).toString(), path: entry[identity.locale] };
      }
      const path = current(identity.productId, identity.contentId, identity.locale);
      if (!path) return 'TARGET_NOT_PUBLISHED';
      return { identity, location: new URL(path, origin).toString(), path };
    };

    const resolveSite = (path: string): ResolvedTarget | string => {
      const route = pathCandidates(path).map((candidate) => routesByPath.get(candidate)).find(Boolean);
      if (route) {
        if (route.state === 'gone') return 'TARGET_GONE';
        return resolveIdentity({
          kind: 'route', locale: route.locale, productId: route.productId, contentId: route.contentId,
        });
      }
      const registry = registryMatch(path);
      if (registry) return resolveIdentity({ kind: 'registry', locale: registry.locale, routeId: registry.routeId });
      // Target is itself an imported old URL: collapse to its final destination (single hop).
      const asSource = parseRedirectSource(path, hosts);
      const rule = rulesByKey.get(ruleKey(asSource.path, '', asSource.lang)) ??
        rulesByKey.get(ruleKey(asSource.path, '', '*'));
      if (rule) return resolveIdentity(ruleIdentity(rule));
      return 'TARGET_NOT_FOUND';
    };

    const items: RedirectItemResult[] = [];
    const byKey = new Map<string, { item: RedirectItemResult; identity: string }>();
    const create = new Map<string, Classification['create'][number]>();
    for (const entry of parsed) {
      if (!('source' in entry) || !entry.source || !entry.target) {
        items.push({ ...entry.base, status: entry.error?.status ?? 'invalid', code: entry.error?.code });
        continue;
      }
      const { base, source, target } = entry;
      const item: RedirectItemResult = {
        ...base, status: 'new', source: { path: source.path, query: source.query, lang: source.lang },
      };
      items.push(item);
      const fail = (status: 'invalid' | 'conflict', code: string) => { item.status = status; item.code = code; };
      const plainSource = source.query === '';

      // http:// or www. variant of the same page: handled by the HTTPS/canonical-host rule,
      // not by a path mapping (it would otherwise be a self-redirect).
      if (plainSource && !source.canonicalHost && target.kind === 'site' &&
        pathCandidates(source.path).some((path) => pathCandidates(target.path).includes(path))) {
        item.status = 'skipped';
        item.code = 'CANONICAL_HOST_RULE';
        continue;
      }

      let resolved: ResolvedTarget | string;
      if (target.kind === 'media') {
        resolved = approvedKeys.has(target.objectKey)
          ? { identity: { kind: 'media', url: target.url }, location: target.url, path: null }
          : 'TARGET_MEDIA_NOT_APPROVED';
      } else resolved = resolveSite(target.path);
      if (typeof resolved === 'string') { fail('invalid', resolved); continue; }
      const identity = resolved.identity;
      item.target = {
        kind: identity.kind,
        locale: identity.kind === 'media' ? null : identity.locale,
        entity_type: identity.kind === 'route' ? (identity.productId ? 'product' : 'content') : null,
        entity_id: identity.kind === 'route' ? identity.productId ?? identity.contentId : null,
        route_id: identity.kind === 'registry' ? identity.routeId : null,
        location: resolved.location,
      };
      if (identity.kind !== 'media' && source.lang !== '*' && identity.locale !== source.lang) {
        item.warnings = ['LOCALE_MISMATCH'];
      }
      // A source with a query (?sl=en, ?dispatch=...) is a different URL from the plain path,
      // so it may point at the page living on that path: /en/?sl=en → /en/ is one hop, not a loop.
      if (plainSource) {
        if (resolved.path && pathCandidates(source.path).includes(resolved.path)) {
          fail('conflict', 'REDIRECT_LOOP');
          continue;
        }
        const live = pathCandidates(source.path).map((candidate) => routesByPath.get(candidate)).find(Boolean);
        if (live) {
          fail('conflict', live.state === 'current' ? 'SOURCE_IS_LIVE_PAGE' : 'SOURCE_IS_PAGE_ALIAS');
          continue;
        }
        if (registryMatch(source.path)) { fail('conflict', 'SOURCE_IS_LIVE_PAGE'); continue; }
      }

      const key = ruleKey(source.path, source.query, source.lang);
      const targetKey = identityKey(identity);
      const earlier = byKey.get(key);
      if (earlier) {
        if (earlier.identity === targetKey) {
          item.status = 'duplicate';
          item.duplicate_of_row = earlier.item.row;
        } else {
          fail('conflict', 'DUPLICATE_SOURCE_CONFLICT');
          item.duplicate_of_row = earlier.item.row;
          if (earlier.item.status === 'new' || earlier.item.status === 'unchanged') {
            earlier.item.status = 'conflict';
            earlier.item.code = 'DUPLICATE_SOURCE_CONFLICT';
          }
          create.delete(key);
        }
        continue;
      }
      byKey.set(key, { item, identity: targetKey });
      const stored = rulesByKey.get(key);
      if (stored) {
        if (identityKey(ruleIdentity(stored)) === targetKey) item.status = 'unchanged';
        else fail('conflict', 'EXISTING_MAPPING_DIFFERS');
        continue;
      }
      create.set(key, { source, target: identity, sourceRef: base.old_url.slice(0, 2000) });
    }
    // A conflicting duplicate later in the batch also invalidates an earlier "new" row.
    for (const [key, value] of byKey) {
      if (value.item.status === 'conflict') create.delete(key);
    }
    return { items, create: [...create.values()] };
  }

  private report(classification: Classification, saved: boolean, includeItems: boolean) {
    const summary = { total: 0, new: 0, unchanged: 0, duplicate: 0, skipped: 0, invalid: 0, conflict: 0 };
    const byCode: Record<string, number> = {};
    for (const item of classification.items) {
      summary.total += 1;
      summary[item.status] += 1;
      if (item.code) byCode[item.code] = (byCode[item.code] ?? 0) + 1;
    }
    const issues = classification.items.filter((item) =>
      item.status !== 'new' && item.status !== 'unchanged');
    return {
      saved,
      ready_to_import: summary.invalid === 0 && summary.conflict === 0,
      summary,
      by_code: byCode,
      issues,
      ...(includeItems
        ? { items: classification.items.slice(0, 200), items_truncated: classification.items.length > 200 }
        : {}),
    };
  }

  private async approvedObjectKeys(transaction: Prisma.TransactionClient, keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await transaction.$queryRaw<{ key: string }[]>`
      SELECT d->>'object_key' AS key
      FROM "MediaAsset" a
      JOIN "MediaRelease" r ON r.id = a."releaseId" AND r.approved
      CROSS JOIN LATERAL jsonb_array_elements(a.derivatives) d
      WHERE a."reviewStatus" = 'approved' AND d->>'object_key' = ANY(${keys})
      UNION
      SELECT d->>'object_key' AS key
      FROM "WebsiteMediaAsset" a
      JOIN "WebsiteMediaRelease" r ON r.id = a."releaseId" AND r.approved
      CROSS JOIN LATERAL jsonb_array_elements(a.derivatives) d
      WHERE a."reviewStatus" = 'approved' AND d->>'object_key' = ANY(${keys})
    `;
    return new Set(rows.map((row) => row.key));
  }
}

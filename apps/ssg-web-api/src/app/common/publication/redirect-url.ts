import type { Locale } from '../../../generated/prisma/enums';

/** Hosts of the legacy/production site whose URLs are accepted as same-site sources/targets. */
export const LEGACY_SITE_HOSTS = ['ssg.bg', 'www.ssg.bg'];

export interface RedirectRowInput {
  old_url: string;
  new_url: string;
  http_status: string | number;
}

export type SourceLang = Locale | '*';

export interface RedirectSource {
  /** Decoded, NFC, duplicate slashes collapsed, no trailing slash (except "/"), no query. */
  path: string;
  /** From ?sl= first, otherwise the /bg or /en prefix, otherwise language-neutral. */
  lang: SourceLang;
}

export type RedirectTarget =
  | { kind: 'site'; path: string }
  | { kind: 'media'; url: string; objectKey: string };

export class RedirectUrlError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

function splitUrl(raw: string, siteHosts: string[], errorPrefix: 'SOURCE' | 'TARGET') {
  const value = raw.trim();
  if (!value || value.length > 2000 || hasControlCharacters(value)) {
    throw new RedirectUrlError(`${errorPrefix}_URL_INVALID`);
  }
  let url: URL;
  try {
    url = new URL(value, 'https://ssg.bg');
  } catch {
    throw new RedirectUrlError(`${errorPrefix}_URL_INVALID`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new RedirectUrlError(`${errorPrefix}_URL_INVALID`);
  }
  const relative = value.startsWith('/') && !value.startsWith('//');
  const siteHost = relative || siteHosts.includes(url.host.toLowerCase());
  return { url, siteHost };
}

function decodePath(pathname: string, errorCode: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new RedirectUrlError(errorCode);
  }
  decoded = decoded.normalize('NFC').replace(/\/{2,}/g, '/');
  if (
    !decoded.startsWith('/') || decoded.length > 1000 || decoded.includes('\\') ||
    hasControlCharacters(decoded) || decoded.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new RedirectUrlError(errorCode);
  }
  return decoded;
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}

function pathLocale(path: string): Locale | null {
  if (path === '/en' || path.startsWith('/en/')) return 'en';
  if (path === '/bg' || path.startsWith('/bg/')) return 'bg';
  return null;
}

/**
 * Normalises an old (legacy) URL into the lookup key. The language parameter is read before
 * normalisation; every other query parameter (sort_by, layout, items_per_page, dispatch, ...)
 * is dropped. Used identically for import and for public lookup.
 */
export function parseRedirectSource(raw: string, siteHosts: string[]): RedirectSource {
  const { url, siteHost } = splitUrl(raw, siteHosts, 'SOURCE');
  if (!siteHost) throw new RedirectUrlError('SOURCE_HOST_INVALID');
  const sl = url.searchParams.get('sl');
  let lang: Locale | null = null;
  if (sl !== null) {
    const value = sl.trim().toLowerCase();
    if (value !== 'bg' && value !== 'en') throw new RedirectUrlError('SOURCE_LANGUAGE_INVALID');
    lang = value;
  }
  const path = stripTrailingSlash(decodePath(url.pathname, 'SOURCE_URL_INVALID'));
  return { path, lang: lang ?? pathLocale(path) ?? '*' };
}

/** A same-site page path or an absolute URL on the configured media CDN. */
export function parseRedirectTarget(
  raw: string,
  siteHosts: string[],
  mediaBase: URL | null,
): RedirectTarget {
  const { url, siteHost } = splitUrl(raw, siteHosts, 'TARGET');
  if (url.hash) throw new RedirectUrlError('TARGET_URL_INVALID');
  if (siteHost) {
    if (url.search) throw new RedirectUrlError('TARGET_QUERY_UNSUPPORTED');
    return { kind: 'site', path: decodePath(url.pathname, 'TARGET_URL_INVALID') };
  }
  if (!mediaBase || url.origin !== mediaBase.origin || url.search) {
    throw new RedirectUrlError('TARGET_HOST_INVALID');
  }
  const basePath = mediaBase.pathname.endsWith('/') ? mediaBase.pathname : `${mediaBase.pathname}/`;
  if (!url.pathname.startsWith(basePath)) throw new RedirectUrlError('TARGET_HOST_INVALID');
  const objectKey = decodePath(url.pathname, 'TARGET_URL_INVALID').slice(basePath.length);
  if (!objectKey) throw new RedirectUrlError('TARGET_URL_INVALID');
  return { kind: 'media', url: url.toString(), objectKey };
}

/** Path spellings that may identify the same page ("/en/" home vs "/x" without slash). */
export function pathCandidates(path: string): string[] {
  const trimmed = stripTrailingSlash(path);
  return [...new Set([path, trimmed, trimmed === '/' ? '/' : `${trimmed}/`])];
}

/** Minimal RFC 4180 parser (quoted fields, escaped quotes, CRLF, BOM). */
export function parseRedirectCsv(text: string): RedirectRowInput[] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') { field += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"' && field === '') quoted = true;
    else if (character === ',') { record.push(field); field = ''; }
    else if (character === '\n' || character === '\r') {
      if (character === '\r' && input[index + 1] === '\n') index += 1;
      record.push(field); field = '';
      if (record.some((value) => value.trim() !== '')) records.push(record);
      record = [];
    } else field += character;
  }
  if (quoted) throw new RedirectUrlError('CSV_INVALID');
  record.push(field);
  if (record.some((value) => value.trim() !== '')) records.push(record);
  const header = (records.shift() ?? []).map((value) => value.trim().toLowerCase());
  const columns = ['old_url', 'new_url', 'http_status'].map((name) => header.indexOf(name));
  if (columns.some((column) => column < 0)) {
    throw new RedirectUrlError('CSV_COLUMNS_REQUIRED');
  }
  return records.map((values) => ({
    old_url: values[columns[0]] ?? '',
    new_url: values[columns[1]] ?? '',
    http_status: values[columns[2]] ?? '',
  }));
}

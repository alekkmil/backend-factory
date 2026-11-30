#!/usr/bin/env node
/**
 * Validate (and, separately, import) a large redirect table through chunked sessions.
 * The full table never travels in one request, so proxy body limits (HTTP 413) don't apply,
 * and the server still produces ONE consolidated report: duplicate sources and conflicting
 * targets are detected across all chunks, and against mappings already saved.
 *
 *   node apps/ssg-web-api/tools/redirect-table.mjs report <table.csv> [--out report.json] [--chunk-size 1500] [--label text]
 *   node apps/ssg-web-api/tools/redirect-table.mjs import <session_id> [--skip-invalid]
 *
 * Environment:
 *   REDIRECT_API_BASE_URL   API origin, e.g. https://api.dev.example (no trailing /api)
 *   STAFF_TOKEN_HEADER      X-Dev-Staff-Token (default) or X-Prod-Staff-Token
 *   STAFF_TOKEN             staff token
 *   STAFF_CSRF_TOKEN        staff CSRF token
 *   STAFF_ORIGIN            an Origin listed in the API's CORS_ORIGINS
 *
 * "report" never saves mappings. "import" re-validates the whole session on the server and,
 * without --skip-invalid, saves nothing if any row is invalid or conflicting.
 */
import { readFileSync, writeFileSync } from 'node:fs';

function usage(message) {
  if (message) console.error(message);
  console.error('Usage: redirect-table.mjs report <table.csv> [--out file] [--chunk-size n] [--label text]');
  console.error('       redirect-table.mjs import <session_id> [--skip-invalid]');
  process.exit(2);
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

function env(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (!value) usage(`Missing environment variable ${name}`);
  return value;
}

/** RFC 4180 CSV (quoted fields, "" escapes, CRLF, BOM) → [{old_url,new_url,http_status}]. */
function parseCsv(text) {
  const records = [];
  let field = '';
  let record = [];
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
  if (quoted) throw new Error('CSV has an unterminated quoted field');
  record.push(field);
  if (record.some((value) => value.trim() !== '')) records.push(record);
  const header = (records.shift() ?? []).map((value) => value.trim().toLowerCase());
  const columns = ['old_url', 'new_url', 'http_status'].map((name) => header.indexOf(name));
  if (columns.some((column) => column < 0)) throw new Error('CSV header must contain old_url,new_url,http_status');
  return records.map((values) => ({
    old_url: values[columns[0]] ?? '', new_url: values[columns[1]] ?? '', http_status: values[columns[2]] ?? '',
  }));
}

async function api(method, path, body) {
  const base = env('REDIRECT_API_BASE_URL').replace(/\/+$/, '');
  const response = await fetch(`${base}/api/admin/redirects${path}`, {
    method,
    headers: {
      [env('STAFF_TOKEN_HEADER', 'X-Dev-Staff-Token')]: env('STAFF_TOKEN'),
      'X-CSRF-Token': env('STAFF_CSRF_TOKEN'),
      Origin: env('STAFF_ORIGIN'),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  if (!response.ok) {
    const error = new Error(`${method} ${path} → HTTP ${response.status}`);
    error.body = json;
    throw error;
  }
  return json;
}

function printSummary(result) {
  console.log(`session_id:      ${result.session_id}`);
  console.log(`chunks:          ${result.chunks.length} (${result.summary.total} rows)`);
  console.log(`summary:         ${JSON.stringify(result.summary)}`);
  console.log(`by_code:         ${JSON.stringify(result.by_code)}`);
  console.log(`ready_to_import: ${result.ready_to_import}`);
}

async function report(args) {
  const file = args[0];
  if (!file) usage('Missing CSV file');
  const chunkSize = Number(option(args, '--chunk-size', '1500'));
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 5000) usage('--chunk-size must be 1..5000');
  const rows = parseCsv(readFileSync(file, 'utf8'));
  if (rows.length === 0) usage('CSV has no data rows');
  const session = await api('POST', '/sessions', { label: option(args, '--label', file.split('/').pop()) });
  console.log(`Session ${session.session_id}: uploading ${rows.length} rows in chunks of ${chunkSize}`);
  for (let start = 0, index = 0; start < rows.length; start += chunkSize, index += 1) {
    const chunk = rows.slice(start, start + chunkSize);
    // PUT replaces the chunk, so retrying after a network error is safe.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await api('PUT', `/sessions/${session.session_id}/chunks/${index}`, { rows: chunk });
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
        console.warn(`Chunk ${index} failed (${error.message}); retrying`);
      }
    }
    console.log(`  chunk ${index}: rows ${start + 1}-${start + chunk.length}`);
  }
  const result = await api('GET', `/sessions/${session.session_id}/report`);
  const out = option(args, '--out', `redirect-report-${session.session_id}.json`);
  writeFileSync(out, JSON.stringify(result, null, 2));
  printSummary(result);
  console.log(`Full report (every issue with chunk_index/chunk_row and CSV row): ${out}`);
  if (!result.ready_to_import) process.exitCode = 1;
}

async function importSession(args) {
  const sessionId = args[0];
  if (!sessionId) usage('Missing session_id');
  try {
    const result = await api('POST', `/sessions/${sessionId}/import`, { skip_invalid: args.includes('--skip-invalid') });
    console.log(`Imported batch ${result.import_batch_id}: ${result.created} created`);
    printSummary(result);
  } catch (error) {
    console.error(error.message);
    if (error.body) console.error(JSON.stringify({ code: error.body.code, summary: error.body.summary, by_code: error.body.by_code }, null, 2));
    process.exitCode = 1;
  }
}

const [command, ...rest] = process.argv.slice(2);
const commands = { report, import: importSession };
if (!commands[command]) usage();
commands[command](rest).catch((error) => {
  console.error(error.message);
  if (error.body) console.error(JSON.stringify(error.body, null, 2).slice(0, 4000));
  process.exitCode = 1;
});

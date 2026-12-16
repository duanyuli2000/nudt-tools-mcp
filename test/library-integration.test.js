import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  batchDownloadLiterature,
  batchLookupLiterature,
  downloadLiterature,
  getLiteratureDetails,
} from '../src/library.js';
import { runWithRequestContext } from '../src/batch-context.js';
import { resolveVerificationReference } from '../src/verification-store.js';

const DISCOVERY = 'https://fx.gfkd.chaoxing.com';

function reply(body, url, { status = 200, contentType = 'text/html; charset=utf-8', headers = {} } = {}) {
  const response = new Response(body, { status, headers: { 'content-type': contentType, ...headers } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function searchCard(id, detailPath, title, authors = 'Alice Zhang', source = 'PDF') {
  return `<div class="zyList">
    <h3 class="fx-column-title" data-id="${id}"><span class="col6">[期刊]</span><a href="${detailPath}">${title}</a></h3>
    <ul><li><span class="col9">作者</span><div class="zylist_font">${authors}</div></li>
      <li><span class="col9">出处</span><div class="zylist_font">Journal 2025</div></li></ul>
    <div class="mountItems"><a href="/goread?id=${id}">${source}</a></div>
  </div>`;
}

function searchPage(cards) {
  return `<html><body>返回 ${cards.length} 条结果${cards.join('')}</body></html>`;
}

function detailHtml({ title, type = '期刊', authors = 'Alice Zhang', year = '2025', doi = '', fields = {}, links = [] }) {
  const dt = (label, value) => `<dl><dt>${label}：</dt><dd>${value}</dd></dl>`;
  return `<html><body><h3 class="fl">[${type}] ${title}</h3>
    ${dt('作者', authors)}${dt('年份', year)}${dt('出处', 'Journal 2025')}
    ${doi ? dt('DOI', doi) : ''}
    ${Object.entries(fields).map(([label, value]) => dt(label, value)).join('')}
    ${links.map((link) => `<a href="${link.href}">${link.source}</a>`).join('')}
  </body></html>`;
}

function validPdf(text = 'hello') {
  return Buffer.from(`%PDF-1.4\n1 0 obj\n<<>>\nendobj\n${text}\n%%EOF\n`, 'latin1');
}

async function setupLibrary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-library-integration-'));
  const previousDirectory = process.env.NUDT_MCP_DATA_DIR;
  const previousFetch = globalThis.fetch;
  const previousDownload = process.env.NUDT_MCP_DOWNLOAD_DIR;
  process.env.NUDT_MCP_DATA_DIR = directory;
  process.env.NUDT_MCP_DOWNLOAD_DIR = join(directory, 'downloads');
  await writeFile(join(directory, 'session.json'), JSON.stringify({
    cookies: [],
    origins: [],
    userAgent: 'test-agent',
  }));
  const state = { calls: [] };
  const details = {
    '/detail_ok1': detailHtml({
      title: 'Fields Paper',
      doi: '10.1000/fields',
      fields: { '分类号': 'TP391', 'WOS号': 'WOS:0001' },
      links: [
        { source: 'PDF', href: '/goread?id=ok' },
        { source: 'ScienceDirect期刊(包库)', href: '/goread?id=ok2' },
      ],
    }),
    '/detail_after': detailHtml({ title: 'Should Not Be Loaded' }),
    '/detail_a1': detailHtml({ title: 'Detail A1' }),
    '/detail_a2': detailHtml({ title: 'Detail A2' }),
    '/detail_d1': detailHtml({ title: 'DOI Check', authors: 'Alice Zhang' }),
    '/detail_d2': detailHtml({ title: 'DOI Check', authors: 'Alice Zhang', doi: '10.1000/right' }),
    '/detail_c1': detailHtml({ title: 'Conflict Title', authors: 'Alice Zhang', doi: '10.1000/a' }),
    '/detail_c2': detailHtml({ title: 'Conflict Title', authors: 'Alice Zhang', doi: '10.1000/b' }),
    '/detail_two': detailHtml({
      title: 'Two Sources',
      links: [
        { source: 'PDF', href: '/goread?id=fail' },
        { source: 'ScienceDirect期刊(包库)', href: '/goread?id=pdf' },
      ],
    }),
    '/detail_bad': detailHtml({
      title: 'Truncated Paper',
      links: [{ source: 'PDF', href: '/goread?id=truncated' }],
    }),
    '/detail_verify': detailHtml({
      title: 'Challenge Paper',
      links: [{ source: 'PDF', href: '/goread?id=challenge&token=secret-token' }],
    }),
  };
  const searches = {
    'DOI Check': searchPage([
      searchCard(1, '/detail_d1', 'DOI Check'),
      searchCard(2, '/detail_d2', 'DOI Check'),
    ]),
    'Conflict Title': searchPage([
      searchCard(3, '/detail_c1', 'Conflict Title'),
      searchCard(4, '/detail_c2', 'Conflict Title'),
    ]),
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const path = url.pathname;
    state.calls.push({ url: url.href, path, query: Object.fromEntries(url.searchParams), method: options.method || 'GET', signal: options.signal });
    if (path === '/s') {
      const sw = url.searchParams.get('sw') || '';
      const html = searches[sw];
      if (!html) return reply(searchPage([]), url.href);
      return reply(html, url.href);
    }
    if (path === '/detail_expired') {
      return reply('<html><body>没有权限请求该地址</body></html>', url.href, { status: 403 });
    }
    if (path === '/detail_slow') {
      return new Promise((resolve, reject) => {
        const signal = options.signal;
        const abort = () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (details[path]) return reply(details[path], url.href);
    if (path === '/goread') {
      const id = url.searchParams.get('id');
      if (id === 'fail') {
        const error = new Error('TLS certificate failure');
        error.code = 'ERR_TLS_CERT_ALTNAME_INVALID';
        throw error;
      }
      if (id === 'ok' || id === 'ok2' || id === 'pdf') {
        return reply(validPdf(`content-${id}`), url.href, { contentType: 'application/pdf' });
      }
      if (id === 'truncated') {
        return reply(Buffer.from('%PDF-1.4 truncated'), url.href, { contentType: 'application/pdf' });
      }
      if (id === 'challenge') {
        return reply('<html><head><title>Just a moment...</title></head><body>Verify you are human</body></html>', url.href);
      }
    }
    throw new Error(`unexpected request ${url.href}`);
  };
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDirectory;
    if (previousDownload === undefined) delete process.env.NUDT_MCP_DOWNLOAD_DIR;
    else process.env.NUDT_MCP_DOWNLOAD_DIR = previousDownload;
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, state };
}

test('batch lookup stops after session expiry, preserves external ids and reports resume metadata', async (t) => {
  const { state } = await setupLibrary(t);
  const items = [
    { detailPath: '/detail_ok1', clientId: 'c-ok', externalIds: { wos: 'WOS-1', cnki: 'CN-1' }, customExternalCode: 'EXT-9' },
    { detailPath: '/detail_expired', clientId: 'c-expired', externalIds: { wos: 'WOS-2' } },
    { detailPath: '/detail_after', clientId: 'c-skipped', externalIds: { wos: 'WOS-3' } },
  ];
  const result = await batchLookupLiterature({ items, fields: ['title', 'doi'] });
  assert.equal(result.total, 3);
  assert.equal(result.ok, 1);
  assert.equal(result.completed, 2);
  assert.equal(result.remaining, 1);
  assert.equal(result.resumeFrom, 2);
  assert.equal(result.cancelled, 0);
  assert.equal(result.errors, 2);
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].clientId, 'c-ok');
  assert.deepEqual(result.results[0].externalIds, { wos: 'WOS-1', cnki: 'CN-1' });
  assert.deepEqual(result.results[0].input, items[0]);
  assert.deepEqual(Object.keys(result.results[0].metadata).sort(), ['doi', 'title']);
  assert.equal(result.results[0].metadata.doi, '10.1000/fields');

  assert.equal(result.results[1].status, 'auth_error');
  assert.equal(result.results[1].errorCategory, 'auth');
  assert.equal(result.results[1].retryable, false);
  assert.equal(result.results[1].clientId, 'c-expired');
  assert.deepEqual(result.results[1].externalIds, { wos: 'WOS-2' });

  assert.equal(result.results[2].status, 'skipped');
  assert.equal(result.results[2].errorCategory, 'auth');
  assert.equal(result.results[2].retryable, false);
  assert.equal(result.results[2].clientId, 'c-skipped');
  assert.deepEqual(result.results[2].externalIds, { wos: 'WOS-3' });
  assert.ok(!state.calls.some((call) => call.path === '/detail_after'));
});

test('batch lookup resolves DOI strictly and rejects same-title DOI conflicts', async (t) => {
  const { state } = await setupLibrary(t);
  const items = [
    { title: 'DOI Check', doi: '10.1000/right', clientId: 'doi-ok' },
    { title: 'DOI Check', doi: '10.1000/missing', clientId: 'doi-missing' },
    { title: 'Conflict Title', clientId: 'conflict' },
    { title: 'Conflict Title', doi: '10.1000/b', clientId: 'conflict-doi' },
  ];
  const result = await batchLookupLiterature({ items });
  assert.equal(result.ok, 2);
  assert.equal(result.notFound, 2);

  const [ok, missing, conflict, conflictDoi] = result.results;
  assert.equal(ok.status, 'ok');
  assert.equal(ok.detailPath, '/detail_d2');
  assert.equal(ok.matchReason, 'doi_match');
  assert.equal(ok.confidence, 'high');

  assert.equal(missing.status, 'not_found');
  assert.equal(missing.reason, 'doi_mismatch');
  assert.equal(missing.detailPath, undefined);

  assert.equal(conflict.status, 'not_found');
  assert.equal(conflict.reason, 'ambiguous_conflict');
  assert.equal(conflict.conflict.reason, 'doi_conflict');
  assert.deepEqual(conflict.conflict.detailPaths.sort(), ['/detail_c1', '/detail_c2']);

  assert.equal(conflictDoi.status, 'ok');
  assert.equal(conflictDoi.detailPath, '/detail_c2');
  assert.equal(conflictDoi.matchReason, 'doi_match');
  assert.ok(state.calls.some((call) => call.path === '/detail_c2'));
});

test('literature details trim fields but always expose metadata and sanitized availableSources', async (t) => {
  await setupLibrary(t);
  const detail = await getLiteratureDetails({
    detailPath: '/detail_ok1',
    fields: ['title', 'authors', 'doi', 'classification', 'wos'],
  });
  assert.equal(detail.detailPath, '/detail_ok1');
  assert.equal(detail.title, 'Fields Paper');
  assert.equal(detail.abstract, undefined);
  assert.deepEqual(detail.availableSources, ['PDF', 'ScienceDirect期刊(包库)']);
  assert.ok(detail.fullText.every((link) => !link.url.includes('?')));
  assert.equal(detail.metadata.doi, '10.1000/fields');
  assert.equal(detail.metadata.classification, 'TP391');
  assert.equal(detail.metadata.wos, 'WOS:0001');
  assert.equal('indexes' in detail.metadata, false);
});

test('batch cancellation stops remaining items and emits resume progress', async (t) => {
  const { state } = await setupLibrary(t);
  const controller = new AbortController();
  const events = [];
  const result = await runWithRequestContext({
    signal: controller.signal,
    onProgress: (event) => {
      events.push(event);
      if (event.completed === 1) controller.abort();
    },
  }, () => batchLookupLiterature({
    items: [
      { detailPath: '/detail_ok1', clientId: 'one' },
      { detailPath: '/detail_ok1', clientId: 'two' },
      { detailPath: '/detail_ok1', clientId: 'three' },
    ],
  }));
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[1].status, 'cancelled');
  assert.equal(result.results[1].errorCategory, 'cancelled');
  assert.equal(result.results[1].retryable, false);
  assert.equal(result.results[2].status, 'cancelled');
  assert.equal(result.completed, 1);
  assert.equal(result.remaining, 2);
  assert.equal(result.resumeFrom, 1);
  assert.equal(result.cancelled, 2);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((event) => event.status), ['ok', 'cancelled', 'cancelled']);
  assert.equal(state.calls.filter((call) => call.path === '/detail_ok1').length, 1);
});

test('batch per-item timeout budget classifies one item and continues the next', async (t) => {
  await setupLibrary(t);
  const previousTimeout = process.env.NUDT_MCP_BATCH_ITEM_TIMEOUT_MS;
  process.env.NUDT_MCP_BATCH_ITEM_TIMEOUT_MS = '1000';
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.NUDT_MCP_BATCH_ITEM_TIMEOUT_MS;
    else process.env.NUDT_MCP_BATCH_ITEM_TIMEOUT_MS = previousTimeout;
  });
  const result = await batchLookupLiterature({
    items: [
      { detailPath: '/detail_slow', clientId: 'slow' },
      { detailPath: '/detail_ok1', clientId: 'fast' },
    ],
  });
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].errorCategory, 'timeout');
  assert.equal(result.results[0].retryable, false);
  assert.equal(result.results[0].clientId, 'slow');
  assert.equal(result.results[1].status, 'ok');
  assert.equal(result.results[1].clientId, 'fast');
});

test('download continues to the next source after a network failure and rejects invalid PDFs', async (t) => {
  const { directory, state } = await setupLibrary(t);
  const downloaded = await downloadLiterature({ detailPath: '/detail_two' });
  assert.equal(downloaded.status, 'downloaded');
  assert.equal(downloaded.fileType, 'application/pdf');
  assert.match(await readFile(downloaded.path, 'utf8'), /content-pdf/);
  assert.ok(state.calls.some((call) => call.path === '/goread' && call.query.id === 'fail'));
  assert.ok(state.calls.some((call) => call.path === '/goread' && call.query.id === 'pdf'));

  const bad = await downloadLiterature({ detailPath: '/detail_bad' });
  assert.equal(bad.status, 'manual_action_required');
  assert.equal(bad.reason, 'not_pdf');
  assert.equal(bad.fileError, 'incomplete_pdf');
  const files = await readdir(join(directory, 'downloads'));
  assert.equal(files.includes('Truncated Paper.pdf'), false);
  assert.deepEqual(files.filter((name) => name.endsWith('.part')), []);
});

test('download verification results expose a sanitized landing URL and temporary verificationId', async (t) => {
  await setupLibrary(t);
  const result = await downloadLiterature({ detailPath: '/detail_verify' });
  assert.equal(result.status, 'manual_action_required');
  assert.equal(result.reason, 'verification_required');
  assert.match(result.verificationId, /^[a-f0-9]{32}$/);
  assert.equal(result.verificationTool, 'human_verify');
  assert.ok(!JSON.stringify(result).includes('secret-token'));
  assert.equal(result.landingUrl, `${DISCOVERY}/goread`);
  const raw = await resolveVerificationReference(result.verificationId);
  assert.equal(raw, `${DISCOVERY}/goread?id=challenge&token=secret-token`);
});

test('batch download refuses ambiguous same-title DOI conflicts without downloading', async (t) => {
  const { state } = await setupLibrary(t);
  const result = await batchDownloadLiterature({
    items: [
      { title: 'Conflict Title', clientId: 'conflict-dl', externalIds: { wos: 'W-9' } },
      { title: 'Conflict Title', doi: '10.1000/missing', clientId: 'conflict-doi-dl' },
    ],
  });
  assert.equal(result.total, 2);
  assert.equal(result.notFound, 2);
  assert.equal(result.downloaded, 0);
  assert.equal(result.results[0].status, 'not_found');
  assert.equal(result.results[0].reason, 'ambiguous_conflict');
  assert.equal(result.results[0].clientId, 'conflict-dl');
  assert.deepEqual(result.results[0].externalIds, { wos: 'W-9' });
  assert.equal(result.results[1].status, 'not_found');
  assert.equal(result.results[1].reason, 'doi_mismatch');
  assert.ok(!state.calls.some((call) => call.path === '/goread' && ['ok', 'ok2', 'pdf'].includes(call.query.id)));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpSession } from '../src/library.js';
import {
  hostMatches,
  isSafeExternalUrl,
  sanitizeUrlForLog,
  scrubCrossOriginHeaders,
  validateRequestUrl,
} from '../src/http-policy.js';
import { findHiddenFormSubmission } from '../src/forms.js';
import {
  contentDispositionFilename,
  isValidPdfBuffer,
  savePdfResponse,
  unusedDestination,
} from '../src/download.js';
import {
  BudgetExceededError,
  CancelledError,
  abortableDelay,
  classifyError,
  currentDeadline,
  currentSignal,
  currentSingleAttempt,
  reportProgress,
  runWithRequestContext,
  throwIfCancelled,
  withItemBudget,
} from '../src/batch-context.js';

test('HTTP policy validates hosts, origins, schemes, credentials and safe public addresses', () => {
  assert.equal(hostMatches('ieeexplore.ieee.org', ['ieee.org']), true);
  assert.equal(hostMatches('evil-ieee.org', ['ieee.org']), false);
  assert.equal(isSafeExternalUrl('https://ieeexplore.ieee.org/document/1'), true);
  assert.equal(isSafeExternalUrl('http://localhost/a'), false);
  assert.equal(isSafeExternalUrl('http://127.0.0.1/a'), false);
  assert.equal(isSafeExternalUrl('http://10.0.0.1/a'), false);
  assert.equal(isSafeExternalUrl('http://[::1]/a'), false);
  assert.equal(isSafeExternalUrl('http://example.com:8080/a'), false);
  assert.equal(isSafeExternalUrl('https://user:pass@example.com/a'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('https://example.com/a', { allowHttp: true }), true);
  assert.equal(isSafeExternalUrl('http://example.com/a', { allowHttp: false }), false);

  assert.equal(validateRequestUrl('https://a.nudt.edu.cn/x', { allowedHosts: ['nudt.edu.cn'] }).hostname, 'a.nudt.edu.cn');
  assert.throws(() => validateRequestUrl('https://evil.example.com/x', { allowedHosts: ['nudt.edu.cn'] }), /允许的域名/);
  assert.throws(() => validateRequestUrl('https://b.nudt.edu.cn/x', { allowedOrigins: ['https://a.nudt.edu.cn'] }), /允许的来源/);
  assert.throws(() => validateRequestUrl('https://user:pass@a.nudt.edu.cn/x', {}), /用户名或密码/);
  assert.throws(() => validateRequestUrl('ftp://a.nudt.edu.cn/x', {}), /HTTP/);
  assert.equal(sanitizeUrlForLog('https://a.nudt.edu.cn/path?token=secret#x'), 'https://a.nudt.edu.cn/path');
  assert.equal(sanitizeUrlForLog('not a url'), '');
});

test('cross-origin redirects drop sensitive headers while same-origin redirects keep them', () => {
  const headers = new Headers({
    Authorization: 'Bearer secret',
    Cookie: 'a=b',
    Origin: 'https://a.example.com',
    Referer: 'https://a.example.com/',
    'X-API-KAY': 'key',
    'X-Sig': 'sig',
    'X-Sig-Ts': '123',
    'X-Sig-Nonce': 'nonce',
    Accept: 'application/json',
  });
  assert.equal(scrubCrossOriginHeaders(headers, 'https://a.example.com/1', 'https://a.example.com/2'), false);
  assert.equal(headers.get('authorization'), 'Bearer secret');
  assert.equal(scrubCrossOriginHeaders(headers, 'https://a.example.com/1', 'https://b.example.com/2'), true);
  for (const name of ['authorization', 'cookie', 'origin', 'referer', 'x-api-kay', 'x-sig', 'x-sig-ts', 'x-sig-nonce']) {
    assert.equal(headers.get(name), null, name);
  }
  assert.equal(headers.get('accept'), 'application/json');
});

test('HttpSession enforces redirect policy, scrubs cross-origin headers and avoids retrying POST', async (t) => {
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(String(url));
    const headers = Object.fromEntries(new Headers(options.headers).entries());
    requests.push({ url: target.href, method: options.method || 'GET', headers });
    if (target.href === 'https://a.example.com/start') {
      return new Response(null, { status: 302, headers: { location: 'https://b.example.com/next' } });
    }
    if (target.href === 'https://b.example.com/next') {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (target.href === 'https://a.example.com/retry') {
      return new Response('busy', { status: 503 });
    }
    if (target.href === 'https://a.example.com/post') {
      throw new TypeError('fetch failed');
    }
    if (target.href === 'https://evil.example.com/escape') {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x' } });
    }
    throw new Error(`unexpected ${target.href}`);
  };
  const session = await new HttpSession({
    cookies: [
      { name: 'src', value: '1', domain: 'a.example.com', path: '/', hostOnly: true, expires: -1 },
      { name: 'shared', value: '2', domain: 'example.com', path: '/', hostOnly: false, expires: -1 },
    ],
  }, { policy: { allowedHosts: ['a.example.com', 'b.example.com'] } }).initialize();

  const response = await session.request('https://a.example.com/start', {
    headers: { Authorization: 'Bearer secret', 'X-API-KAY': 'k', Accept: 'application/json' },
  });
  assert.equal(response.status, 200);
  assert.equal(requests.length, 2);
  assert.match(requests[0].headers.cookie, /src=1/);
  assert.equal(requests[0].headers.authorization, 'Bearer secret');
  assert.equal(requests[1].headers.authorization, undefined);
  assert.equal(requests[1].headers['x-api-kay'], undefined);
  assert.equal(requests[1].headers.cookie, 'shared=2');
  await response.body.cancel().catch(() => {});

  await assert.rejects(session.request('https://evil.example.com/escape', { allowedHosts: ['a.example.com', 'b.example.com'] }), /允许的域名/);

  const started = Date.now();
  const retryResponse = await session.request('https://a.example.com/retry', { maxAttempts: 1 });
  assert.equal(retryResponse.status, 503);
  await retryResponse.body.cancel().catch(() => {});

  const postCallsBefore = requests.length;
  await assert.rejects(session.request('https://a.example.com/post', {
    method: 'POST',
    body: 'x',
    maxAttempts: 5,
    retryDelayMs: 1,
  }), /失败/);
  const postCalls = requests.slice(postCallsBefore).filter((item) => item.url === 'https://a.example.com/post');
  assert.equal(postCalls.length, 1);
  assert.ok(Date.now() - started < 5000);
});

test('hidden-form policy accepts trusted hidden auth/download forms and rejects visible or untrusted forms', () => {
  const saml = `<form action="https://idp.nudt.edu.cn/idp/profile/SAML2/POST/SSO" method="post">
    <input type="hidden" name="SAMLResponse" value="abc"><input type="hidden" name="RelayState" value="r">
  </form>`;
  const auth = findHiddenFormSubmission(saml, 'https://login.openathens.net/login', {
    trustedHosts: ['nudt.edu.cn', 'openathens.net'],
    requireHttps: true,
  });
  assert.equal(auth.kind, 'auth');
  assert.equal(auth.method, 'POST');
  assert.match(auth.body, /SAMLResponse=abc/);

  const download = findHiddenFormSubmission(`<form action="/Download/Pdf" method="post">
    <input type="hidden" name="id" value="1"><button type="submit">Download PDF</button>
  </form>`, 'https://ebooks.iospress.nl/DOI/1', { trustedHosts: ['iospress.nl'], requireHttps: true });
  assert.equal(download.kind, 'download');
  assert.equal(download.url.href, 'https://ebooks.iospress.nl/Download/Pdf');

  const visible = `<form action="/Download/Pdf" method="post"><input name="id" value="1"></form>`;
  assert.equal(findHiddenFormSubmission(visible, 'https://ebooks.iospress.nl/DOI/1', { trustedHosts: ['iospress.nl'] }), null);
  const checkbox = `<form action="/Download/Pdf" method="post"><input type="hidden" name="id" value="1"><input type="checkbox" name="x"></form>`;
  assert.equal(findHiddenFormSubmission(checkbox, 'https://ebooks.iospress.nl/DOI/1', { trustedHosts: ['iospress.nl'] }), null);
  const password = `<form action="https://idp.nudt.edu.cn/login" method="post"><input type="password" name="password"><input type="hidden" name="x" value="1"></form>`;
  assert.equal(findHiddenFormSubmission(password, 'https://idp.nudt.edu.cn/login', { trustedHosts: ['nudt.edu.cn'] }), null);
  const untrusted = `<form action="https://evil.example.com/Download/Pdf" method="post"><input type="hidden" name="id" value="1"></form>`;
  assert.equal(findHiddenFormSubmission(untrusted, 'https://ebooks.iospress.nl/DOI/1', { trustedHosts: ['iospress.nl'] }), null);
  const unrelated = `<form action="https://www.sciencedirect.com/search" method="get"><input type="hidden" name="q" value="x"></form>`;
  assert.equal(findHiddenFormSubmission(unrelated, 'https://www.sciencedirect.com/article/1', { trustedHosts: ['sciencedirect.com'] }), null);
});

function pdfBytes(extra = '') {
  return Buffer.from(`%PDF-1.4\n1 0 obj\n<<>>\nendobj\n${extra}\n%%EOF\n`, 'latin1');
}

test('savePdfResponse streams to a private temp file, validates PDFs and never overwrites existing files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const valid = await savePdfResponse(new Response(pdfBytes('payload'), { status: 200 }), {
    directory,
    suggestedName: 'paper.pdf',
  });
  assert.equal(valid.status, 'saved');
  assert.equal(valid.filename, 'paper.pdf');
  assert.equal((await readFile(valid.path, 'utf8')).startsWith('%PDF-1.4'), true);
  const second = await savePdfResponse(new Response(pdfBytes('second'), { status: 200 }), {
    directory,
    suggestedName: 'paper.pdf',
  });
  assert.equal(second.filename, 'paper-2.pdf');
  assert.match(await readFile(valid.path, 'utf8'), /payload/);
  assert.match(await readFile(second.path, 'utf8'), /second/);

  const empty = await savePdfResponse(new Response(null, { status: 200 }), { directory, suggestedName: 'empty.pdf' });
  assert.equal(empty.status, 'invalid');
  assert.equal(empty.reason, 'empty_file');

  const html = await savePdfResponse(new Response('<html>not a pdf</html>', { status: 200 }), { directory });
  assert.equal(html.status, 'invalid');
  assert.equal(html.reason, 'not_pdf');

  const fake = await savePdfResponse(new Response(Buffer.from('%PDF-1.4 but truncated'), { status: 200 }), { directory });
  assert.equal(fake.status, 'invalid');
  assert.equal(fake.reason, 'incomplete_pdf');

  const truncated = new Response(pdfBytes(), { status: 200, headers: { 'content-length': '9999' } });
  const truncatedResult = await savePdfResponse(truncated, { directory });
  assert.equal(truncatedResult.status, 'invalid');
  assert.equal(truncatedResult.reason, 'incomplete_pdf');

  await assert.rejects(savePdfResponse(new Response(pdfBytes('x'.repeat(2048)), { status: 200 }), {
    directory,
    maxBytes: 256,
  }), (error) => error.code === 'FILE_TOO_LARGE' && error.retryable === false);

  const brokenStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('%PDF-1.4\n'));
      controller.error(new Error('stream interrupted'));
    },
  });
  await assert.rejects(savePdfResponse(new Response(brokenStream, { status: 200 }), { directory }), /interrupted/);

  const leftovers = (await readdir(directory)).filter((name) => name.endsWith('.part') || name.startsWith('.nudt-'));
  assert.deepEqual(leftovers, []);
  assert.equal(isValidPdfBuffer(pdfBytes()), true);
  assert.equal(isValidPdfBuffer(Buffer.from('nope')), false);
  assert.equal(contentDispositionFilename('attachment; filename="a.pdf"'), 'a.pdf');
  assert.equal(contentDispositionFilename("attachment; filename*=UTF-8''%E8%AE%BA%E6%96%87.pdf"), '论文.pdf');
  assert.match(await unusedDestination('paper.pdf', directory), /paper-3\.pdf$/);
});

test('batch context propagates cancellation, item budget, progress and error categories', async () => {
  const events = [];
  const controller = new AbortController();
  await runWithRequestContext({ signal: controller.signal, onProgress: (event) => events.push(event) }, async () => {
    assert.equal(currentSignal(), controller.signal);
    assert.equal(currentSingleAttempt(), false);
    reportProgress({ phase: 'test', completed: 1, total: 2, status: 'ok' });
    assert.equal(events.length, 1);

    await assert.rejects(withItemBudget(1000, async () => {
      assert.equal(currentSingleAttempt(), true);
      assert.ok(currentDeadline() > Date.now());
      throw new Error('inside');
    }), /inside/);
    assert.equal(currentSingleAttempt(), false);

    const inside = await withItemBudget(50, async () => {
      assert.ok(currentDeadline() <= Date.now() + 60);
      await assert.rejects(abortableDelay(500), (error) => error instanceof BudgetExceededError);
      return 'ok';
    });
    assert.equal(inside, 'ok');

    controller.abort();
    await assert.rejects(abortableDelay(100), (error) => error instanceof CancelledError);
    assert.throws(() => throwIfCancelled(controller.signal), (error) => error.category === 'cancelled' && error.retryable === false);
  });

  assert.equal(classifyError(new CancelledError()), 'cancelled');
  assert.equal(classifyError(Object.assign(new Error('auth'), { name: 'AuthenticationError', category: 'auth' })), 'auth');
  assert.equal(classifyError(Object.assign(new Error('slow'), { name: 'TimeoutError', category: 'timeout' })), 'timeout');
  assert.equal(classifyError(Object.assign(new Error('net'), { name: 'HttpRequestError' })), 'network');
  assert.equal(classifyError(Object.assign(new Error('parse'), { name: 'DetailParseError' })), 'parse');
  assert.equal(classifyError(new Error('other')), 'unknown');
});

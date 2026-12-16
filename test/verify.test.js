import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectInjectCookies,
  computeVerificationCookieDelta,
  filterVerificationCookies,
  findBrowserExecutable,
  normalizeInjectedCookie,
  openVerificationWindow,
  validateVerificationUrl,
} from '../src/verify.js';

test('verification window only accepts trusted literature and authentication hosts', () => {
  assert.equal(validateVerificationUrl('https://ieeexplore.ieee.org/document/10672345').hostname, 'ieeexplore.ieee.org');
  assert.equal(validateVerificationUrl('https://www.sciencedirect.com/science/article/pii/S123').hostname, 'www.sciencedirect.com');
  assert.equal(validateVerificationUrl('https://link.springer.com/chapter/1').hostname, 'link.springer.com');
  assert.equal(validateVerificationUrl('https://ojs.aaai.org/index.php/AAAI/article/download/1/2').hostname, 'ojs.aaai.org');
  assert.equal(validateVerificationUrl('https://ebooks.iospress.nl/DOI/10.3233/FAIA240708').hostname, 'ebooks.iospress.nl');
  assert.equal(validateVerificationUrl('https://pmc.ncbi.nlm.nih.gov/articles/PMC9382357/pdf/').hostname, 'pmc.ncbi.nlm.nih.gov');
  assert.throws(() => validateVerificationUrl('https://evil.example.com/verify'), /受信任/);
  assert.throws(() => validateVerificationUrl('javascript:alert(1)'), /不是有效|HTTP/);
  assert.throws(() => validateVerificationUrl('https://user:pass@ieeexplore.ieee.org/'), /用户名或密码/);
  assert.throws(() => validateVerificationUrl(''), /verificationUrl/);
});

test('verification cookie filter keeps only trusted domains and unexpired entries', () => {
  const filtered = filterVerificationCookies([
    { name: 'cf_clearance', value: 'v', domain: '.sciencedirect.com', path: '/', expires: -1, secure: true, httpOnly: false, sameSite: 'Lax' },
    { name: 'old', value: 'v', domain: '.sciencedirect.com', path: '/', expires: 1, secure: true, httpOnly: false, sameSite: 'Lax' },
    { name: 'tracker', value: 'v', domain: '.doubleclick.net', path: '/', expires: -1, secure: true, httpOnly: false, sameSite: 'Lax' },
    { name: 'ieee', value: 'v', domain: '.ieee.org', path: '/', expires: -1, secure: true, httpOnly: true, sameSite: 'None' },
  ]);
  assert.deepEqual(filtered.map((cookie) => cookie.name).sort(), ['cf_clearance', 'ieee']);
});

const browserAvailable = Boolean(findBrowserExecutable());
test('opens a compact verification window, merges cookies after the page leaves the challenge, and closes itself', {
  skip: browserAvailable ? false : '未找到 Chrome/Chromium，跳过本地窗口集成测试',
  timeout: 40_000,
}, async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nudt-verify-data-'));
  const previousDataDirectory = process.env.NUDT_MCP_DATA_DIR;
  process.env.NUDT_MCP_DATA_DIR = dataDirectory;
  await writeFile(join(dataDirectory, 'session.json'), JSON.stringify({
    cookies: [], userAgent: 'saved-agent', origins: [],
  }));
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<html><head><title>Just a moment...</title></head><body>
      <h1>Checking your browser</h1><p>Verify you are human</p>
      <script>
        setTimeout(() => {
          document.title = 'Article Ready';
          document.body.innerHTML = '<h1>Article</h1><p>Content.</p>';
          document.cookie = 'cf_clearance=test-token; Path=/; Max-Age=3600';
        }, 1200);
      </script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    server.close();
    if (previousDataDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDataDirectory;
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const result = await openVerificationWindow({
    url: `http://127.0.0.1:${port}/challenge`,
    session: 'library',
    allowedHosts: ['127.0.0.1'],
    headless: true,
    timeoutMs: 20_000,
    pollIntervalMs: 250,
    settleDelayMs: 250,
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.sawChallenge, true);
  assert.ok(result.cookiesUpdated >= 1);
  assert.deepEqual(result.sessionsUpdated, ['library']);
  const saved = JSON.parse(await readFile(join(dataDirectory, 'session.json'), 'utf8'));
  const cookie = saved.cookies.find((item) => item.name === 'cf_clearance');
  assert.equal(cookie?.value, 'test-token');
  assert.match(saved.userAgent, /Chrome/);
});

test('verification window times out and closes when the challenge is never completed', {
  skip: browserAvailable ? false : '未找到 Chrome/Chromium，跳过本地窗口集成测试',
  timeout: 40_000,
}, async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nudt-verify-timeout-'));
  const previousDataDirectory = process.env.NUDT_MCP_DATA_DIR;
  process.env.NUDT_MCP_DATA_DIR = dataDirectory;
  await writeFile(join(dataDirectory, 'session.json'), JSON.stringify({
    cookies: [], userAgent: 'saved-agent', origins: [],
  }));
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<html><head><title>Client Challenge</title></head><body>Checking your browser</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    server.close();
    if (previousDataDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDataDirectory;
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const result = await openVerificationWindow({
    url: `http://127.0.0.1:${port}/challenge`,
    session: 'library',
    allowedHosts: ['127.0.0.1'],
    headless: true,
    timeoutMs: 1800,
    pollIntervalMs: 200,
    settleDelayMs: 100,
  });
  assert.equal(result.status, 'timeout');
  assert.equal(result.sawChallenge, true);
  assert.match(result.message, /超时/);
});


test('verification cookie collection is isolated per explicit session and delta preserves hostOnly', () => {
  const cookie = (name, value, domain, hostOnly, extra = {}) => ({
    name, value, domain, path: '/', expires: -1, hostOnly, httpOnly: false, secure: true, sameSite: 'Lax', ...extra,
  });
  const libraryState = {
    cookies: [
      cookie('lib', '1', 'ieeexplore.ieee.org', true),
      cookie('shared', 'library', 'ieee.org', false),
    ],
  };
  const gatewayState = {
    cookies: [
      cookie('gw', '2', 'ieeexplore.ieee.org', true),
      cookie('shared', 'gateway', 'ieee.org', false),
      cookie('outside', '3', 'example.com', true),
    ],
  };
  const libraryOnly = collectInjectCookies(libraryState, gatewayState, ['library']);
  assert.deepEqual(libraryOnly.map((item) => item.name).sort(), ['lib', 'shared']);
  assert.equal(libraryOnly.find((item) => item.name === 'shared').value, 'library');
  assert.equal(libraryOnly.find((item) => item.name === 'lib').hostOnly, true);
  const gatewayOnly = collectInjectCookies(libraryState, gatewayState, ['gateway']);
  assert.deepEqual(gatewayOnly.map((item) => item.name).sort(), ['gw', 'shared']);
  assert.equal(gatewayOnly.find((item) => item.name === 'shared').value, 'gateway');
  assert.ok(!gatewayOnly.some((item) => item.name === 'outside'));
  const both = collectInjectCookies(libraryState, gatewayState, ['library', 'gateway']);
  assert.equal(both.find((item) => item.name === 'shared').value, 'library');

  assert.equal(normalizeInjectedCookie(cookie('a', 'v', '.example.org', undefined)).hostOnly, false);
  assert.equal(normalizeInjectedCookie(cookie('a', 'v', 'example.org', undefined)).hostOnly, true);
  assert.equal(normalizeInjectedCookie({ name: 'old', value: 'v', domain: '.example.org', path: '/', expires: 1 }), null);

  const baseline = [
    cookie('keep', 'v', 'ieeexplore.ieee.org', true),
    cookie('changed', 'old', 'ieeexplore.ieee.org', true),
    cookie('removed', 'v', 'ieeexplore.ieee.org', true),
    cookie('hostonly-change', 'v', '.ieee.org', false),
  ];
  const final = [
    cookie('keep', 'v', 'ieeexplore.ieee.org', true),
    cookie('changed', 'new', 'ieeexplore.ieee.org', true),
    cookie('hostonly-change', 'v', 'ieee.org', true),
    cookie('added', 'v', 'ieeexplore.ieee.org', true),
  ];
  const delta = computeVerificationCookieDelta(baseline, final);
  assert.deepEqual(delta.changes.map((item) => item.name).sort(), ['added', 'changed', 'hostonly-change']);
  assert.equal(delta.changes.find((item) => item.name === 'hostonly-change').hostOnly, true);
  assert.equal(delta.changes.find((item) => item.name === 'changed').value, 'new');
  assert.equal(delta.removeKeys.length, 2);
  assert.ok(delta.removeKeys.some((key) => /\|removed$/.test(key)));
  assert.ok(delta.removeKeys.some((key) => /\|hostonly-change$/.test(key) && key.startsWith('.')));
});

const browserAvailableIsolation = Boolean(findBrowserExecutable());
test('verification window with explicit library session never injects or modifies gateway cookies', {
  skip: browserAvailableIsolation ? false : '未找到 Chrome/Chromium，跳过本地窗口集成测试',
  timeout: 40_000,
}, async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nudt-verify-isolation-'));
  const previousDataDirectory = process.env.NUDT_MCP_DATA_DIR;
  process.env.NUDT_MCP_DATA_DIR = dataDirectory;
  const librarySession = {
    cookies: [
      { name: 'libcookie', value: 'library-secret', domain: '127.0.0.1', path: '/', expires: -1, hostOnly: true, httpOnly: false, secure: false, sameSite: 'Lax' },
    ],
    userAgent: 'saved-agent',
    origins: [],
  };
  const gatewaySession = {
    cookies: [
      { name: 'gwcookie', value: 'gateway-secret', domain: '127.0.0.1', path: '/', expires: -1, hostOnly: true, httpOnly: false, secure: false, sameSite: 'Lax' },
    ],
    token: 'gateway-token',
    userAgent: 'gateway-agent',
  };
  await writeFile(join(dataDirectory, 'session.json'), JSON.stringify(librarySession));
  const gatewayPath = join(dataDirectory, 'gateway-session.json');
  await writeFile(gatewayPath, JSON.stringify(gatewaySession));
  const seenCookies = [];
  const server = http.createServer((request, response) => {
    seenCookies.push(request.headers.cookie || '');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<html><head><title>Please wait</title></head><body>Checking your browser</body>
      <script>setTimeout(() => {
        document.title = 'Done';
        document.body.innerHTML = '<p>Ready</p>';
        document.cookie = 'newcookie=1; Path=/; Max-Age=3600';
      }, 900);</script></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    server.close();
    if (previousDataDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDataDirectory;
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const result = await openVerificationWindow({
    url: `http://127.0.0.1:${port}/challenge`,
    session: 'library',
    allowedHosts: ['127.0.0.1'],
    headless: true,
    timeoutMs: 20_000,
    pollIntervalMs: 250,
    settleDelayMs: 250,
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.sessionsUpdated, ['library']);
  assert.ok(result.cookiesUpdated >= 1);
  assert.ok(seenCookies.every((header) => header.includes('libcookie=library-secret')));
  assert.ok(seenCookies.every((header) => !header.includes('gwcookie')));
  const savedLibrary = JSON.parse(await readFile(join(dataDirectory, 'session.json'), 'utf8'));
  assert.equal(savedLibrary.cookies.find((item) => item.name === 'newcookie')?.value, '1');
  assert.equal(savedLibrary.cookies.find((item) => item.name === 'libcookie')?.hostOnly, true);
  const savedGateway = JSON.parse(await readFile(gatewayPath, 'utf8'));
  assert.deepEqual(savedGateway, gatewaySession);
});

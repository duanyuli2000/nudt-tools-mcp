import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyGatewayAccessState,
  gatewayAuthStatus,
  gatewayListDatabases,
  gatewayOpenService,
  gatewaySearchIeee,
} from '../src/gateway.js';
import { mergeCookieLists } from '../src/library.js';

const GATEWAY = 'https://libyc.nudt.edu.cn';
const IEEE = 'https://ieeexplore.ieee.org';

async function setupGateway(t) {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-gateway-safety-'));
  const previousDirectory = process.env.NUDT_MCP_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.NUDT_MCP_DATA_DIR = directory;
  delete process.env.NUDT_GATEWAY_USERNAME;
  delete process.env.NUDT_GATEWAY_PASSWORD;
  const keyPair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const privateJwk = await webcrypto.subtle.exportKey('jwk', keyPair.privateKey);
  const sessionPath = join(directory, 'gateway-session.json');
  await writeFile(sessionPath, JSON.stringify({
    version: 1,
    token: 'test-token',
    privateJwk,
    clockOffset: 0,
    cookies: [{ name: 'x-yit-token', value: 'test-token', domain: 'libyc.nudt.edu.cn', path: '/', hostOnly: true, expires: -1, secure: true, httpOnly: false, sameSite: 'Lax' }],
    origins: [],
  }));
  const state = { calls: [] };
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, sessionPath, state };
}

function reply(body, url, { status = 200, contentType = 'application/json' } = {}) {
  const response = new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

const DB_DETAILS = {
  code: 200,
  data: {
    id: 9959,
    customName: 'IEL',
    name: 'IEEE Electronic Library',
    tenantServiceList: [{
      id: 1,
      serviceName: 'IEL',
      serviceUrl: `/go?url=${encodeURIComponent(`${IEEE}/`)}`,
    }],
  },
};

function installGatewayMock(state, handlers = {}) {
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const body = options.body ? JSON.parse(options.body) : null;
    state.calls.push({ url: url.href, path: url.pathname, method: options.method || 'GET', body });
    if (url.pathname === '/api/sig/bindKey') {
      return reply({ code: 200, data: { bound: true, serverTime: Math.floor(Date.now() / 1000) } }, url.href);
    }
    if (url.pathname === '/api/user/logIn') {
      return reply({ code: 500, message: 'unexpected login' }, url.href);
    }
    if (url.pathname === '/api/user/profile') {
      return handlers.profile ? handlers.profile(url, options) : reply({ code: 200, data: { id: 'u1' } }, url.href);
    }
    if (url.pathname === '/api/dbs/9959') return reply(DB_DETAILS, url.href);
    if (url.pathname === '/api/dbs/navigation/all') {
      return handlers.databases ? handlers.databases(url, options) : reply({ code: 200, data: { searchAll: { total: 0, results: [] } } }, url.href);
    }
    if (url.pathname === '/go') {
      return handlers.go ? handlers.go(url, options) : reply('<html><title>IEEE Xplore</title><body>Welcome</body></html>', url.href, { contentType: 'text/html' });
    }
    if (url.pathname === '/yit_static/getSWFCookie') {
      return reply('ok', url.href, { contentType: 'text/plain' });
    }
    if (url.origin === IEEE && url.pathname === '/rest/search') {
      return handlers.search ? handlers.search(url, options) : reply({ totalRecords: 1, records: [{ articleNumber: '10672345', articleTitle: 'A paper' }] }, url.href);
    }
    throw new Error(`unexpected request ${url.href}`);
  };
}

test('classifyGatewayAccessState distinguishes all gateway auth states', () => {
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html><title>IEEE Xplore</title><body>Article</body></html>', finalUrl: 'https://ieeexplore.ieee.org/document/1',
  }).authState, 'authenticated');
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html><title>Just a moment...</title><body>Verify you are human</body></html>', finalUrl: 'https://ieeexplore.ieee.org/',
  }).authState, 'verification_required');
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html><title>OpenAthens / Please wait...</title></html>', finalUrl: 'https://go.openathens.net/redirector/nudt.edu.cn',
  }).authState, 'verification_required');
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html><title>Sign In</title><body><input type="password" name="pw"></body></html>', finalUrl: 'https://idp.nudt.edu.cn/idp/login',
  }).authState, 'session_expired');
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html></html>', finalUrl: `${GATEWAY}/gologin`,
  }).authState, 'session_expired');
  assert.equal(classifyGatewayAccessState({
    status: 401, html: '', finalUrl: 'https://ieeexplore.ieee.org/rest/search',
  }).authState, 'session_expired');
  assert.equal(classifyGatewayAccessState({
    status: 403, html: '<html><title>Access Denied</title></html>', finalUrl: 'https://ieeexplore.ieee.org/document/1',
  }).authState, 'access_denied');
  assert.equal(classifyGatewayAccessState({
    status: 200, html: '<html><title>Access Denied</title><body>Not subscribed</body></html>', finalUrl: 'https://www.sciencedirect.com/science/article/pii/S1',
  }).authState, 'access_denied');
  assert.equal(classifyGatewayAccessState({
    status: 500, html: '<html><title>Error</title></html>', finalUrl: 'https://ieeexplore.ieee.org/',
  }).authState, 'unexpected_response');
  assert.equal(classifyGatewayAccessState({ finalUrl: 'not a url' }).authState, 'unexpected_response');
});

test('gateway auth status rejects HTTP 200 non-JSON verification/login pages instead of caching success', async (t) => {
  const { sessionPath, state } = await setupGateway(t);
  installGatewayMock(state, {
    profile: (url) => reply('<html><title>Just a moment...</title><body>Verify you are human</body></html>', url.href, { contentType: 'text/html' }),
  });
  const status = await gatewayAuthStatus();
  assert.equal(status.authenticated, false);
  assert.equal(status.authState, 'unexpected_response');
  assert.ok(!state.calls.some((call) => call.path === '/api/user/logIn'));
  assert.equal(state.calls.filter((call) => call.path === '/api/user/profile').length, 1);

  installGatewayMock(state, {
    profile: (url) => reply({ status: 'ok' }, url.href),
  });
  const missingCode = await gatewayAuthStatus();
  assert.equal(missingCode.authenticated, false);
  assert.equal(missingCode.authState, 'unexpected_response');

  installGatewayMock(state, {
    profile: (url) => reply('not json at all', url.href, { contentType: 'text/plain' }),
  });
  const plain = await gatewayAuthStatus();
  assert.equal(plain.authenticated, false);
  assert.equal(plain.authState, 'unexpected_response');

  const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.equal(saved.ieeeAuthenticatedAt, undefined);
  assert.equal(saved.token, 'test-token');
});

test('gateway list API rejects HTTP 200 non-JSON responses and never fabricates code=200', async (t) => {
  const { state } = await setupGateway(t);
  installGatewayMock(state, {
    databases: (url) => reply('<html><title>OpenAthens</title><body>Verify</body></html>', url.href, { contentType: 'text/html' }),
  });
  await assert.rejects(gatewayListDatabases({ query: 'IEEE', limit: 5 }), /非 JSON|非对象|非预期/);
  assert.ok(!state.calls.some((call) => call.url.includes('code=200')));
});

test('IEEE search does not cache or reauthenticate when open service returns an HTTP 200 verification page', async (t) => {
  const { sessionPath, state } = await setupGateway(t);
  installGatewayMock(state, {
    go: (url) => reply('<html><title>Just a moment...</title><body>Verify you are human</body></html>', `${IEEE}/`, { contentType: 'text/html' }),
  });
  await assert.rejects(gatewaySearchIeee({ query: 'clustering', limit: 5 }), (error) => {
    assert.equal(error.authState, 'verification_required');
    return true;
  });
  assert.equal(state.calls.filter((call) => call.path === '/go').length, 1);
  assert.equal(state.calls.filter((call) => call.path === '/api/user/logIn').length, 0);
  assert.equal(state.calls.filter((call) => call.path === '/rest/search').length, 0);
  const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.equal(saved.ieeeAuthenticatedAt, undefined);
});

test('IEEE search retries exactly once after an explicit 401 and caches only authenticated sessions', async (t) => {
  const { sessionPath, state } = await setupGateway(t);
  let searchCount = 0;
  installGatewayMock(state, {
    search: (url) => {
      searchCount += 1;
      if (searchCount === 1) return reply('<html>login</html>', url.href, { status: 401, contentType: 'text/html' });
      return reply({ totalRecords: 1, records: [{ articleNumber: '10672345', articleTitle: 'A paper' }] }, url.href);
    },
  });
  const result = await gatewaySearchIeee({ query: 'clustering', limit: 5 });
  assert.equal(result.total, 1);
  assert.equal(result.results[0].documentId, '10672345');
  assert.equal(state.calls.filter((call) => call.path === '/go').length, 2);
  assert.equal(state.calls.filter((call) => call.path === '/rest/search').length, 2);
  const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.equal(typeof saved.ieeeAuthenticatedAt, 'number');

  // A 403 is access_denied, not an authentication failure, so no reauthentication is attempted.
  const fresh = await setupGateway(t);
  installGatewayMock(fresh.state, {
    search: (url) => reply('<html>Access Denied</html>', url.href, { status: 403, contentType: 'text/html' }),
  });
  await assert.rejects(gatewaySearchIeee({ query: 'clustering', limit: 5 }), (error) => error.authState === 'access_denied');
  assert.equal(fresh.state.calls.filter((call) => call.path === '/go').length, 1);
  assert.equal(fresh.state.calls.filter((call) => call.path === '/api/user/logIn').length, 0);
});

test('gateway open service classifies access_denied without caching IEEE authentication', async (t) => {
  const { sessionPath, state } = await setupGateway(t);
  installGatewayMock(state, {
    go: (url) => reply('<html><title>Access Denied</title><body>No permission</body></html>', `${IEEE}/`, { status: 403, contentType: 'text/html' }),
  });
  const result = await gatewayOpenService({ databaseId: '9959' });
  assert.equal(result.authenticated, false);
  assert.equal(result.authState, 'access_denied');
  assert.equal(state.calls.filter((call) => call.path === '/api/user/logIn').length, 0);
  const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.equal(saved.ieeeAuthenticatedAt, undefined);
});

test('cookie merges preserve hostOnly and distinguish host-only from domain cookies', () => {
  const merged = mergeCookieLists([
    { name: 'host', value: '1', domain: '.example.org', path: '/', hostOnly: false, expires: -1 },
  ], [
    { name: 'host', value: '2', domain: 'example.org', path: '/', hostOnly: true, expires: -1 },
  ]);
  assert.equal(merged.updated, 1);
  assert.equal(merged.cookies.length, 2);
  assert.equal(merged.cookies.find((cookie) => cookie.hostOnly === true).value, '2');
  assert.equal(merged.cookies.find((cookie) => cookie.hostOnly === false).value, '1');
});

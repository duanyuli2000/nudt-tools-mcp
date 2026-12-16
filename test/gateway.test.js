import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalGatewayQuery,
  mergeGatewayVerificationCookies,
  normalizeDatabaseResults,
  normalizeIeeeSearchPayload,
  rsaEncrypt,
} from '../src/gateway.js';
import { proxyUrlFor } from '../src/proxy.js';

test('canonicalizes gateway query parameters using sorted RFC 3986 encoding', () => {
  const url = new URL('https://libyc.nudt.edu.cn/api/test?z=last&a=!*()&space=a+b');
  assert.equal(canonicalGatewayQuery(url), 'a=%21%2A%28%29&space=a%20b&z=last');
});

test('encrypts gateway values with RSA PKCS#1 v1.5 without exposing plaintext', () => {
  const first = rsaEncrypt('example/123456');
  const second = rsaEncrypt('example/123456');
  assert.match(first, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(first, 'base64').length, 128);
  assert.notEqual(first, second);
  assert.ok(!first.includes('example'));
});

test('normalizes database search results and access services', () => {
  const result = normalizeDatabaseResults({
    searchAll: {
      total: 2,
      results: [{
        tableEntityId: 9959,
        customName: 'IEL',
        title: 'IEEE Electronic Library',
        desc: 'Engineering literature',
        tenantServiceList: [{
          id: 7519,
          serviceName: 'IEL full text',
          serviceUrl: '/go?url=https://ieeexplore.ieee.org/',
          serviceType: '全文',
          proxyType: 'Direct',
          statusName: '已激活',
        }],
      }],
    },
  });
  assert.equal(result.total, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.databases, [{
    id: '9959',
    name: 'IEL',
    description: 'Engineering literature',
    services: [{
      id: '7519',
      name: 'IEL full text',
      url: '/go?url=https://ieeexplore.ieee.org/',
      type: '全文',
      proxyType: 'Direct',
      status: '已激活',
    }],
  }]);
  assert.deepEqual(normalizeDatabaseResults(null), { total: 0, databases: [], truncated: false });
});

test('normalizes IEEE search payloads including legitimate zero results', () => {
  assert.deepEqual(normalizeIeeeSearchPayload({ totalRecords: 0 }, 'ReForker'), {
    query: 'ReForker', total: 0, results: [],
  });
  assert.deepEqual(normalizeIeeeSearchPayload({ records: [] }, 'ReForker'), {
    query: 'ReForker', total: 0, results: [],
  });
  assert.throws(() => normalizeIeeeSearchPayload({ totalRecords: 2 }, 'broken'), /缺少 records/);
  assert.throws(() => normalizeIeeeSearchPayload(null, 'broken'), /未返回预期结果/);

  const normalized = normalizeIeeeSearchPayload({
    totalRecords: 1,
    records: [{
      articleNumber: '10672345',
      articleTitle: 'A [::paper::]',
      authors: [{ name: 'Alice' }, { normalizedName: 'Bob' }],
      publicationTitle: 'IEEE Transactions',
      publicationYear: '2024',
      doi: '10.1109/EXAMPLE',
      abstract: 'An [::abstract::].',
    }],
  }, 'paper');
  assert.equal(normalized.total, 1);
  assert.deepEqual(normalized.results[0], {
    documentId: '10672345',
    title: 'A paper',
    authors: ['Alice', 'Bob'],
    publication: 'IEEE Transactions',
    year: '2024',
    doi: '10.1109/EXAMPLE',
    abstract: 'An abstract.',
    documentUrl: 'https://ieeexplore.ieee.org/document/10672345',
  });
});

test('routes campus domains direct and external databases through the proxy', () => {
  const names = ['NUDT_MCP_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7897';
    assert.equal(proxyUrlFor('https://libyc.nudt.edu.cn/api/config'), '');
    assert.equal(proxyUrlFor('https://library.nudt.edu.cn/'), '');
    assert.equal(proxyUrlFor('https://fx.gfkd.chaoxing.com/s'), '');
    assert.equal(proxyUrlFor('https://ieeexplore.ieee.org/rest/search'), 'http://127.0.0.1:7897');
    process.env.NUDT_MCP_PROXY = 'direct';
    assert.equal(proxyUrlFor('https://ieeexplore.ieee.org/rest/search'), '');
    process.env.NUDT_MCP_PROXY = 'http://proxy.local:8080';
    assert.equal(proxyUrlFor('https://libyc.nudt.edu.cn/api/config'), 'http://proxy.local:8080');
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test('merges verification cookies into the gateway session without touching its token', async () => {
  const previous = process.env.NUDT_MCP_DATA_DIR;
  const directory = await mkdtemp(join(tmpdir(), 'nudt-gateway-'));
  try {
    process.env.NUDT_MCP_DATA_DIR = directory;
    const sessionPath = join(directory, 'gateway-session.json');
    await writeFile(sessionPath, JSON.stringify({
      version: 1,
      token: 'gateway-token',
      privateJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
      cookies: [{ name: 'x-yit-token', value: 'gateway-token', domain: 'libyc.nudt.edu.cn', path: '/', expires: -1 }],
      origins: [],
    }));
    const result = await mergeGatewayVerificationCookies([
      { name: 'cf_clearance', value: 'ieee-clearance', domain: '.ieee.org', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
    ], { userAgent: 'verify-agent' });
    assert.equal(result.updated, 1);
    const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(saved.token, 'gateway-token');
    assert.equal(saved.privateJwk.d, 'd');
    assert.equal(saved.userAgent, 'verify-agent');
    assert.equal(saved.cookies.find((cookie) => cookie.name === 'cf_clearance').value, 'ieee-clearance');
    assert.equal(saved.cookies.find((cookie) => cookie.name === 'x-yit-token').value, 'gateway-token');
  } finally {
    if (previous === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

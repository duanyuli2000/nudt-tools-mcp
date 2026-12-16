import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalGatewayQuery, normalizeDatabaseResults, rsaEncrypt } from '../src/gateway.js';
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

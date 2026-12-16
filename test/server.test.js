import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNudtServer } from '../src/server.js';

test('MCP exposes the library and gateway tools over the protocol', async (t) => {
  const server = createNudtServer();
  const client = new Client({ name: 'nudt-mcp-test', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'gateway_auth_status',
    'gateway_download_ieee',
    'gateway_list_databases',
    'gateway_open_service',
    'gateway_search_ieee',
    'library_auth_status',
    'library_download',
    'library_get_details',
    'library_search',
  ]);
  assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
});

test('invalid tool input is rejected before any HTTP request', async (t) => {
  const server = createNudtServer();
  const client = new Client({ name: 'nudt-mcp-test', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const result = await client.callTool({ name: 'library_search', arguments: { query: '', limit: 100 } });
  assert.equal(result.isError, true);
  const invalidDownload = await client.callTool({ name: 'gateway_download_ieee', arguments: { documentId: '../../secret' } });
  assert.equal(invalidDownload.isError, true);
});

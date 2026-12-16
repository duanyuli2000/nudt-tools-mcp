import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNudtServer } from '../src/server.js';

test('MCP exposes the library and gateway tools over the protocol', async (t) => {
  const server = createNudtServer();
  const client = new Client({ name: 'nudt-tools-mcp-test', version: '0.1.0' });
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
    'human_verify',
    'library_auth_status',
    'library_batch_download',
    'library_batch_lookup',
    'library_download',
    'library_get_details',
    'library_search',
    'mail_auth_status',
    'mail_list_folders',
    'mail_list_messages',
    'mail_prepare_message',
    'mail_read_message',
    'mail_search',
    'mail_send_message',
  ]);
  assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
  const sendTool = tools.find((tool) => tool.name === 'mail_send_message');
  assert.equal(sendTool.annotations?.readOnlyHint, false);
  assert.equal(sendTool.annotations?.destructiveHint, true);
});

test('invalid tool input is rejected before any HTTP request', async (t) => {
  const server = createNudtServer();
  const client = new Client({ name: 'nudt-tools-mcp-test', version: '0.1.0' });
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
  const invalidVerify = await client.callTool({ name: 'human_verify', arguments: { url: 'https://evil.example.com/' } });
  assert.equal(invalidVerify.isError, true);
  const invalidMailList = await client.callTool({ name: 'mail_list_messages', arguments: { folderId: 1, limit: 100 } });
  assert.equal(invalidMailList.isError, true);
  const invalidMailSend = await client.callTool({
    name: 'mail_send_message',
    arguments: { draftId: 'not-a-draft-id', confirmSend: true },
  });
  assert.equal(invalidMailSend.isError, true);
  const invalidMailPrepare = await client.callTool({
    name: 'mail_prepare_message',
    arguments: { to: ['not-an-address'], subject: '测试', text: '正文' },
  });
  assert.equal(invalidMailPrepare.isError, true);
  const invalidBatchLookup = await client.callTool({
    name: 'library_batch_lookup',
    arguments: { items: Array.from({ length: 31 }, (_, index) => `paper ${index}`) },
  });
  assert.equal(invalidBatchLookup.isError, true);
  const invalidBatchDownload = await client.callTool({
    name: 'library_batch_download',
    arguments: { items: Array.from({ length: 16 }, (_, index) => `/detail_${index}`) },
  });
  assert.equal(invalidBatchDownload.isError, true);
});

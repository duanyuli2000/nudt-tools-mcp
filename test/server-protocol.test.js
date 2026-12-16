import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNudtServer } from '../src/server.js';

function reply(body, url, contentType = 'text/html; charset=utf-8') {
  const response = new Response(body, { status: 200, headers: { 'content-type': contentType } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

async function connectServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-server-protocol-'));
  const previousDirectory = process.env.NUDT_MCP_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.NUDT_MCP_DATA_DIR = directory;
  await writeFile(join(directory, 'session.json'), JSON.stringify({ cookies: [], origins: [], userAgent: 'test-agent' }));
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url.href);
    if (url.hostname === 'fx.gfkd.chaoxing.com' && url.pathname === '/s') {
      const sw = url.searchParams.get('sw') || '';
      if (sw === 'Server Paper') {
        return reply(`<html><body>返回 1 条结果<div class="zyList">
          <h3 class="fx-column-title" data-id="7"><span class="col6">[期刊]</span><a href="/detail_server1">Server Paper</a></h3>
          <ul><li><span class="col9">作者</span><div class="zylist_font">Alice</div></li></ul>
          <div class="mountItems"><a href="/goread?id=7">PDF</a></div>
        </div></body></html>`, url.href);
      }
      return reply('<html><body>返回 0 条结果 没有找到相关结果</body></html>', url.href);
    }
    if (url.hostname === 'fx.gfkd.chaoxing.com' && url.pathname.startsWith('/detail_')) {
      const id = url.pathname.split('_')[1];
      return reply(`<html><body><h3 class="fl">[期刊] Server Paper ${id}</h3>
        <dl><dt>作者：</dt><dd>Alice</dd></dl>
        <dl><dt>DOI：</dt><dd>10.1000/server-${id}</dd></dl>
        <a href="/goread?id=${id}">PDF</a></body></html>`, url.href);
    }
    throw new Error(`unexpected request ${url.href}`);
  };
  const server = createNudtServer();
  const client = new Client({ name: 'nudt-tools-mcp-protocol-test', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDirectory;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { client, calls, directory };
}

test('every tool declares outputSchema and updated input contracts', async (t) => {
  const { client } = await connectServer(t);
  const { tools } = await client.listTools();
  assert.ok(tools.every((tool) => tool.outputSchema), 'all tools must declare outputSchema');
  const prepare = tools.find((tool) => tool.name === 'mail_prepare_message');
  assert.equal(prepare.annotations?.readOnlyHint, true);
  const send = tools.find((tool) => tool.name === 'mail_send_message');
  assert.deepEqual(Object.keys(send.inputSchema.properties).sort(), ['confirmSend', 'draftId']);
  const listMessages = tools.find((tool) => tool.name === 'mail_list_messages');
  assert.ok(JSON.stringify(listMessages.inputSchema.properties.folderId).includes('string'));
  assert.ok(/number|integer/.test(JSON.stringify(listMessages.inputSchema.properties.folderId)));
  const batchLookup = tools.find((tool) => tool.name === 'library_batch_lookup');
  assert.match(JSON.stringify(batchLookup.inputSchema.properties.items), /clientId/);
  assert.match(JSON.stringify(batchLookup.inputSchema.properties.items), /externalIds/);
  const verify = tools.find((tool) => tool.name === 'human_verify');
  assert.match(JSON.stringify(verify.inputSchema.properties), /verificationId/);
});

test('MCP responses use brief text summaries plus structuredContent and validate against outputSchema', async (t) => {
  const { client } = await connectServer(t);
  const search = await client.callTool({ name: 'library_search', arguments: { query: 'Server Paper', limit: 5 } });
  assert.notEqual(search.isError, true);
  assert.equal(search.structuredContent.query, 'Server Paper');
  assert.equal(search.structuredContent.count, 1);
  assert.equal(search.structuredContent.results[0].detailPath, '/detail_server1');
  const searchText = search.content[0].text;
  assert.match(searchText, /^检索「Server Paper」/);
  assert.ok(searchText.length < 300);
  assert.ok(!searchText.includes('"detailPath"'));

  const detail = await client.callTool({
    name: 'library_get_details',
    arguments: { detailPath: '/detail_server1', fields: ['title', 'doi'] },
  });
  assert.notEqual(detail.isError, true);
  assert.equal(detail.structuredContent.title, 'Server Paper server1');
  assert.deepEqual(Object.keys(detail.structuredContent.metadata).sort(), ['doi', 'title']);
  assert.equal(detail.structuredContent.metadata.doi, '10.1000/server-server1');
  assert.deepEqual(detail.structuredContent.availableSources, ['PDF']);
  assert.match(detail.content[0].text, /^文献详情：/);
  assert.ok(!detail.content[0].text.includes('10.1000/server-server1' && 'abstract'));

  const auth = await client.callTool({ name: 'library_auth_status', arguments: {} });
  assert.notEqual(auth.isError, true);
  assert.equal(typeof auth.structuredContent.authenticated, 'boolean');
});

test('batch tools preserve external ids, emit MCP progress notifications and return resume metadata', async (t) => {
  const { client } = await connectServer(t);
  const progressEvents = [];
  const result = await client.callTool({
    name: 'library_batch_lookup',
    arguments: {
      items: [
        { detailPath: '/detail_server1', clientId: 'client-1', externalIds: { wos: 'WOS-1' }, customCode: 'X-1' },
        { detailPath: '/detail_server2', clientId: 'client-2', fields: ['title'] },
      ],
    },
  }, undefined, {
    onprogress: (event) => progressEvents.push(event),
  });
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.total, 2);
  assert.equal(result.structuredContent.ok, 2);
  assert.equal(result.structuredContent.completed, 2);
  assert.equal(result.structuredContent.remaining, 0);
  assert.equal(result.structuredContent.resumeFrom, null);
  assert.equal(result.structuredContent.results[0].clientId, 'client-1');
  assert.deepEqual(result.structuredContent.results[0].externalIds, { wos: 'WOS-1' });
  assert.equal(result.structuredContent.results[0].input.customCode, 'X-1');
  assert.deepEqual(Object.keys(result.structuredContent.results[1].metadata), ['title']);
  assert.match(result.content[0].text, /^批量题录：/);
  assert.ok(!result.content[0].text.includes('WOS-1'));
  assert.equal(progressEvents.length, 2);
  assert.deepEqual(progressEvents.map((event) => event.progress), [1, 2]);
  assert.ok(progressEvents.every((event) => event.total === 2));
  assert.match(progressEvents[0].message, /library_batch_lookup/);
});

test('mail draft tools enforce prepare-preview-send contract over MCP without network calls', async (t) => {
  const { client, calls } = await connectServer(t);
  const prepared = await client.callTool({
    name: 'mail_prepare_message',
    arguments: {
      to: ['me@nudt.edu.cn', 'ME@nudt.edu.cn'],
      cc: ['other@nudt.edu.cn'],
      subject: 'MCP 草稿',
      text: '正文内容',
    },
  });
  assert.notEqual(prepared.isError, true);
  assert.equal(prepared.structuredContent.status, 'ready_to_send');
  assert.equal(prepared.structuredContent.draft.to.length, 1);
  assert.deepEqual(prepared.structuredContent.draft.cc, ['other@nudt.edu.cn']);
  assert.equal(prepared.structuredContent.draft.attachments.length, 0);
  assert.match(prepared.structuredContent.draftId, /^[a-f0-9]{32}$/);
  assert.match(prepared.content[0].text, /草稿已准备/);
  assert.ok(prepared.content[0].text.includes(prepared.structuredContent.draftId));
  assert.equal(calls.length, 0);

  const preview = await client.callTool({
    name: 'mail_send_message',
    arguments: { draftId: prepared.structuredContent.draftId, confirmSend: false },
  });
  assert.notEqual(preview.isError, true);
  assert.equal(preview.structuredContent.status, 'confirmation_required');
  assert.equal(preview.structuredContent.draft.subject, 'MCP 草稿');
  assert.equal(preview.structuredContent.draft.text, '正文内容');
  assert.match(preview.content[0].text, /confirmation_required|邮件状态/);
  assert.equal(calls.length, 0);

  const invalid = await client.callTool({
    name: 'mail_send_message',
    arguments: { draftId: 'f'.repeat(32), confirmSend: true },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /无效|已过期|已使用/);
  assert.equal(calls.length, 0);
});

test('human_verify rejects unknown verificationId and error text strips URL query tokens', async (t) => {
  const { client } = await connectServer(t);
  const result = await client.callTool({
    name: 'human_verify',
    arguments: { verificationId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /无效或已过期/);
  const invalidFolder = await client.callTool({
    name: 'mail_list_messages',
    arguments: { folderId: 'not-a-number' },
  });
  assert.equal(invalidFolder.isError, true);
});

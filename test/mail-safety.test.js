import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mailAuthStatus,
  mailFilePaths,
  mailListFolders,
  mailPrepareMessage,
  mailSendMessage,
} from '../src/mail.js';

async function setupMailEnvironment(t, { sid = 'SID_AUTHTEST' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-mail-safety-'));
  const previousDirectory = process.env.NUDT_MCP_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.NUDT_MCP_DATA_DIR = directory;
  delete process.env.NUDT_MAIL_USERNAME;
  delete process.env.NUDT_MAIL_PASSWORD;
  await writeFile(join(directory, 'mail-session.json'), JSON.stringify({
    version: 1,
    sid,
    cookies: [{ name: 'Coremail.sid', value: sid, domain: 'mail.nudt.edu.cn', path: '/', hostOnly: true, expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' }],
  }));
  const state = { calls: [] };
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, state };
}

function jsonResponse(value, status = 200, contentType = 'text/x-json;charset=UTF-8') {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    status,
    headers: { 'content-type': contentType },
  });
}

test('mail delivery is single-shot, surfaces delivery_unknown and never replays the draft', async (t) => {
  const { state } = await setupMailEnvironment(t);
  let deliverMode = 'network-error';
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const func = url.searchParams.get('func');
    const body = options.body ? JSON.parse(options.body) : {};
    state.calls.push({ url: url.href, func, method: options.method, body });
    if (func === 'mbox:compose' && body.action !== 'deliver') {
      return jsonResponse({ code: 'S_OK', var: { id: 'compose-99', account: 'me <me@nudt.edu.cn>' } });
    }
    if (func === 'mbox:compose' && body.action === 'deliver') {
      if (deliverMode === 'network-error') throw new TypeError('fetch failed');
      if (deliverMode === 'empty') return jsonResponse('', 200);
      if (deliverMode === 'invalid-json') return jsonResponse('<html>gateway timeout</html>', 200, 'text/html');
      if (deliverMode === 'missing-code') return jsonResponse({ var: { id: 'compose-99' } });
      if (deliverMode === 'missing-message-id') return jsonResponse({ code: 'S_OK', var: {}, savedSent: null });
      if (deliverMode === 'non-s-ok') return jsonResponse({ code: 'FA_FAILED' });
    }
    throw new Error(`unexpected ${func}`);
  };

  const draft = await mailPrepareMessage({
    to: ['me@nudt.edu.cn'],
    cc: ['ME@nudt.edu.cn', 'other@nudt.edu.cn'],
    bcc: ['third@nudt.edu.cn', 'other@nudt.edu.cn'],
    subject: '安全测试',
    text: '正文',
  });
  assert.deepEqual(draft.draft.to, ['me@nudt.edu.cn']);
  assert.deepEqual(draft.draft.cc, ['other@nudt.edu.cn']);
  assert.deepEqual(draft.draft.bcc, ['third@nudt.edu.cn']);

  const outcome = await mailSendMessage({ draftId: draft.draftId, confirmSend: true });
  assert.equal(outcome.status, 'delivery_unknown');
  assert.equal(outcome.draftId, draft.draftId);
  assert.equal(outcome.composeId, 'compose-99');
  assert.notEqual(outcome.messageId, 'compose-99');
  assert.equal(outcome.errorCategory, 'network');
  const deliverCalls = () => state.calls.filter((call) => call.func === 'mbox:compose' && call.body.action === 'deliver');
  assert.equal(deliverCalls().length, 1);
  const composeCalls = state.calls.filter((call) => call.func === 'mbox:compose');
  assert.equal(composeCalls.length, 2);
  assert.equal(composeCalls[1].body.attrs.isHtml, false);
  assert.equal(composeCalls[1].body.attrs.saveSentCopy, true);
  await assert.rejects(mailSendMessage({ draftId: draft.draftId, confirmSend: true }), /无效、已过期或已使用/);
  assert.equal(composeCalls.length, 2);
  assert.equal(state.calls.filter((call) => call.func === 'mbox:compose').length, 2);

  for (const mode of ['empty', 'invalid-json', 'missing-code', 'missing-message-id', 'non-s-ok']) {
    deliverMode = mode;
    const modeDraft = await mailPrepareMessage({ to: ['me@nudt.edu.cn'], subject: `模式 ${mode}`, text: '正文' });
    const before = state.calls.filter((call) => call.func === 'mbox:compose').length;
    const result = await mailSendMessage({ draftId: modeDraft.draftId, confirmSend: true });
    assert.equal(result.status, 'delivery_unknown', mode);
    const after = state.calls.filter((call) => call.func === 'mbox:compose').length;
    assert.equal(after - before, 2, mode);
    assert.equal(state.calls.filter((call) => call.func === 'mbox:compose' && call.body.action === 'deliver').length > 0, true);
  }
});

test('expired, tampered, unknown or unconfirmed drafts never cause network requests', async (t) => {
  const { state } = await setupMailEnvironment(t);
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    state.calls.push(url.href);
    return jsonResponse({ code: 'S_OK', var: { id: 'compose', account: 'me <me@nudt.edu.cn>' } });
  };
  const prepared = await mailPrepareMessage({ to: ['me@nudt.edu.cn'], subject: 'tamper', text: 'body' });
  const preview = await mailSendMessage({ draftId: prepared.draftId, confirmSend: false });
  assert.equal(preview.status, 'confirmation_required');
  assert.equal(state.calls.length, 0);

  await assert.rejects(mailSendMessage({ draftId: 'a'.repeat(32), confirmSend: true }), /无效、已过期或已使用/);
  assert.equal(state.calls.length, 0);

  const storePath = mailFilePaths().draftsFile;
  const store = JSON.parse(await readFile(storePath, 'utf8'));
  store.drafts[prepared.draftId].draft.subject = 'tampered';
  await writeFile(storePath, JSON.stringify(store));
  await assert.rejects(mailSendMessage({ draftId: prepared.draftId, confirmSend: false }), /无效、已过期或已使用/);

  const expiring = await mailPrepareMessage({ to: ['me@nudt.edu.cn'], subject: 'expire', text: 'body' });
  const store2 = JSON.parse(await readFile(storePath, 'utf8'));
  store2.drafts[expiring.draftId].expiresAt = Date.now() - 1000;
  await writeFile(storePath, JSON.stringify(store2));
  await assert.rejects(mailSendMessage({ draftId: expiring.draftId, confirmSend: true }), /无效、已过期或已使用/);
  assert.equal(state.calls.length, 0);
});

test('send does not automatically reauthenticate or replay after session expiry', async (t) => {
  const { state } = await setupMailEnvironment(t);
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const func = url.searchParams.get('func');
    state.calls.push({ func, url: url.href, body: options.body });
    if (url.pathname === '/' || url.pathname === '/coremail/index.jsp') {
      throw new Error('login must not be attempted for confirmSend');
    }
    if (func === 'mbox:compose') {
      return jsonResponse({ code: 'FA_INVALID_SESSION' });
    }
    throw new Error(`unexpected ${func}`);
  };
  const prepared = await mailPrepareMessage({ to: ['me@nudt.edu.cn'], subject: 'auth', text: 'body' });
  await assert.rejects(mailSendMessage({ draftId: prepared.draftId, confirmSend: true }), /邮箱会话|登录/);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].func, 'mbox:compose');
});

test('mail RPC strictness rejects non-JSON and malformed payloads instead of reporting success', async (t) => {
  const { state } = await setupMailEnvironment(t);
  let mode = 'array';
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    state.calls.push({ url: url.href, func: url.searchParams.get('func') });
    if (url.pathname === '/' || url.pathname === '/coremail/index.jsp') {
      throw new Error('login must not be attempted for strict parse test');
    }
    if (mode === 'array') return jsonResponse([]);
    if (mode === 'missing-code') return jsonResponse({ var: [] });
    if (mode === 'html') return jsonResponse('<!DOCTYPE html><html><title>Maintenance</title></html>', 200, 'text/html');
    if (mode === 'non-ok') return jsonResponse({ code: 'S_OK', var: [] }, 500);
    return jsonResponse({ code: 'S_OK', var: [] });
  };
  for (const value of ['array', 'missing-code', 'html', 'non-ok']) {
    mode = value;
    await assert.rejects(mailListFolders(), /非对象|缺少 code|无法解析|请求失败|非预期/, value);
  }

  // JSON that merely contains the login page phrase inside mail data must not be misclassified.
  mode = 'ok-with-phrase';
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    state.calls.push({ url: url.href, func: url.searchParams.get('func') });
    return jsonResponse({ code: 'S_OK', var: [{ id: '1', name: '国防科技大学电子邮件系统 通知', stats: { messageCount: 1, unreadMessageCount: 0 } }] });
  };
  const folders = await mailListFolders();
  assert.equal(folders.folders[0].name, '国防科技大学电子邮件系统 通知');
  assert.ok(!state.calls.some((call) => call.url.includes('/coremail/index.jsp')));
});

test('mail auth status reports unauthenticated on malformed API responses', async (t) => {
  const { state } = await setupMailEnvironment(t);
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    state.calls.push(url.href);
    return jsonResponse('<html><title>Just a moment</title></html>', 200, 'text/html');
  };
  const status = await mailAuthStatus();
  assert.equal(status.authenticated, false);
  assert.equal(status.reason, 'unavailable');
  assert.ok(!state.calls.some((call) => call.includes('/coremail/index.jsp')));
});

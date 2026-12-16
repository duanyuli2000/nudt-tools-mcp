import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectLoginChallenge,
  loginMail,
  mailAuthStatus,
  mailFilePaths,
  mailListFolders,
  mailListMessages,
  mailLogout,
  mailPrepareMessage,
  mailReadMessage,
  mailSearchMessages,
  mailSendMessage,
  normalizeFolders,
  normalizeMessageDetail,
  normalizeMessages,
  normalizeUsername,
  parseLoginForm,
} from '../src/mail.js';

const INDEX_HTML = (verification = 'f-dn') => `<html><head><title>国防科技大学电子邮件系统</title></head><body>
<script>SYS_CONST = { primaryDomain: "nudt.edu.cn", loginResultCode: null, error_other: null, secondAuthMeta: {needToAuth:false} };</script>
<form action="/coremail/index.jsp?cus=1&sid=TEMPSESSION123" method="post" class="j-login-form u-form">
<input type="hidden" name="locale" value="zh_CN"/>
<input type="hidden" name="nodetect" value="false"/>
<input type="hidden" name="password" id="password"/>
<input type="hidden" name="action:login"/>
<div class="u-form-item securityCode j-verify-code-wrapper ${verification}"><input class="u-input" name="verifyCode"></div>
<input class="u-input" type="text" name="uid" id="uid"/>
</form></body></html>`;

const G = '04'
  + '32c4ae2c1f1981195f9904466a39c9948fe30bbff2660be1715a4589334c74c7'
  + 'bc3736a2f4f6779c59bdcee36b692153d0a9877cc62a474002df32e52139f0a0';

function jsonResponse(value, url) {
  const response = new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'text/x-json;charset=UTF-8' },
  });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function htmlResponse(html, url) {
  const response = new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

function redirectResponse(location, url) {
  const response = new Response(null, { status: 302, headers: { location } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('normalizes school mailbox usernames only', () => {
  assert.deepEqual(normalizeUsername('zhangsan'), { local: 'zhangsan', address: 'zhangsan@nudt.edu.cn' });
  assert.deepEqual(normalizeUsername('Zhang.San@nudt.edu.cn'), { local: 'Zhang.San', address: 'Zhang.San@nudt.edu.cn' });
  assert.throws(() => normalizeUsername('someone@gmail.com'), /只支持国防科技大学校园邮箱/);
  assert.throws(() => normalizeUsername('bad name/../'), /格式不正确/);
});

test('parses hidden login fields and refuses visible human verification', () => {
  const form = parseLoginForm(INDEX_HTML());
  assert.equal(form.sid, 'TEMPSESSION123');
  assert.equal(form.fields.locale, 'zh_CN');
  assert.equal(form.fields.password, '');
  assert.equal(form.hasDomainField, false);
  assert.equal(detectLoginChallenge(INDEX_HTML()), null);
  assert.equal(detectLoginChallenge(INDEX_HTML('')), 'captcha');
  assert.equal(detectLoginChallenge(INDEX_HTML().replace('needToAuth:false', 'needToAuth:true')), 'second_auth');
  assert.equal(detectLoginChallenge(INDEX_HTML().replace('loginResultCode: null', 'loginResultCode: "ERR"')), 'login_error');
});

test('normalizes folders, message lists and single message details', () => {
  assert.deepEqual(normalizeFolders([{ id: 1, name: '收件箱', stats: { messageCount: 12, unreadMessageCount: 3 } }]),
    [{ id: '1', name: '收件箱', messageCount: 12, unreadCount: 3 }]);
  const messages = normalizeMessages([
    { id: 'm1', fid: 1, subject: '通知', from: { name: '教务处', addr: 'office@nudt.edu.cn' },
      receivedDate: '2026-12-16 09:00:00', flags: { read: false, attached: true }, summary: '摘要' },
    { id: 'm2', fid: 1, subject: '已读', flags: { read: true } },
  ], 5);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].from, '教务处 <office@nudt.edu.cn>');
  assert.equal(messages[0].unread, true);
  assert.equal(messages[0].hasAttachment, true);
  assert.equal(messages[1].unread, false);

  const detail = normalizeMessageDetail({
    id: 'm1', subject: '通知', from: '"教务处" <office@nudt.edu.cn>', to: ['me@nudt.edu.cn'],
    sentDate: '2026-12-16 09:00:00',
    html: { content: '<html><body><script>alert(1)</script><p>请于周五提交论文&nbsp;。</p></body></html>' },
    attachments: [{ id: 'a1', filename: 'notice.pdf', contentType: 'application/pdf', estimateSize: 1234 }],
  }, 'm1');
  assert.equal(detail.text, '请于周五提交论文 。');
  assert.equal(detail.truncated, false);
  assert.deepEqual(detail.attachments, [{ id: 'a1', filename: 'notice.pdf', contentType: 'application/pdf', size: 1234 }]);
  const long = normalizeMessageDetail({ text: { content: 'x'.repeat(13_000) } }, 'm2');
  assert.equal(long.text.length, 12_000);
  assert.equal(long.truncated, true);
});

test('logs in over HTTP with encrypted credentials and offers bounded mailbox tools', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-mail-test-'));
  const previousDirectory = process.env.NUDT_MCP_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.NUDT_MCP_DATA_DIR = directory;
  delete process.env.NUDT_MAIL_USERNAME;
  delete process.env.NUDT_MAIL_PASSWORD;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousDirectory === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previousDirectory;
    await rm(directory, { recursive: true, force: true });
  });

  const calls = [];
  let logins = 0;
  let expireOnce = false;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const func = url.searchParams.get('func') || '';
    calls.push({ url: url.href, method: options.method || 'GET', body: options.body, func });
    if (url.pathname === '/') return htmlResponse(INDEX_HTML(), url.href);
    if (url.pathname === '/coremail/index.jsp') {
      logins += 1;
      return redirectResponse('/coremail/main.jsp?sid=AUTHSESSION456', url.href);
    }
    if (url.pathname === '/coremail/main.jsp') return htmlResponse('<html><body>mail</body></html>', url.href);
    if (url.pathname !== '/coremail/s/json') throw new Error(`unexpected path ${url.pathname}`);
    if (func === 'user:passKey') {
      return jsonResponse({ code: 'S_OK', var: { sid: 'TEMPSESSION123', key: { type: 'SM2', q: G } } }, url.href);
    }
    if (func === 'mbox:getAllFolders') {
      if (expireOnce) {
        expireOnce = false;
        return jsonResponse({ code: 'FA_INVALID_SESSION' }, url.href);
      }
      return jsonResponse({ code: 'S_OK', var: [{ id: 1, name: '收件箱', stats: { messageCount: 12, unreadMessageCount: 3 } },
        { id: 3, name: '已发送', stats: { messageCount: 5, unreadMessageCount: 0 } }] }, url.href);
    }
    if (func === 'mbox:getFolderStats') {
      if (expireOnce) {
        expireOnce = false;
        return jsonResponse({ code: 'FA_INVALID_SESSION' }, url.href);
      }
      return jsonResponse({ code: 'S_OK', var: { 1: { messageCount: 12, unreadMessageCount: 3 } } }, url.href);
    }
    if (func === 'mbox:listMessages') {
      return jsonResponse({ code: 'S_OK', total: 2, var: [
        { id: 'mid1', fid: 1, subject: '答辩通知', from: '"教务处" <office@nudt.edu.cn>',
          receivedDate: '2026-12-16 09:00:00', flags: { read: false, attached: true }, summary: '请按时提交' },
        { id: 'mid2', fid: 1, subject: '会议纪要', flags: { read: true } },
      ] }, url.href);
    }
    if (func === 'mbox:searchMessages') {
      return jsonResponse({ code: 'S_OK', total: 1, var: [
        { id: 'mid1', fid: 1, subject: '答辩通知', flags: { read: false } },
      ] }, url.href);
    }
    if (func === 'mbox:readMessage') {
      return jsonResponse({ code: 'S_OK', var: {
        id: 'mid1', subject: '答辩通知', from: '"教务处" <office@nudt.edu.cn>', sentDate: '2026-12-16 09:00:00',
        text: { content: '请于周五提交论文。' },
        attachments: [{ id: 'a1', filename: 'notice.pdf' }],
      } }, url.href);
    }
    if (func === 'mbox:compose') {
      const body = JSON.parse(options.body || '{}');
      if (body.action === 'deliver') {
        return jsonResponse({ code: 'S_OK', var: { id: 'compose-1' }, savedSent: { mid: 'sent-mid-1' } }, url.href);
      }
      return jsonResponse({ code: 'S_OK', var: {
        id: 'compose-1', account: '张三 <zhangsan@nudt.edu.cn>', subject: '', content: '', isHtml: true,
      } }, url.href);
    }
    throw new Error(`unexpected func ${func}`);
  };

  const result = await loginMail({ username: 'zhangsan', password: 'super-secret', saveCredentials: true });
  assert.equal(result.authenticated, true);
  assert.equal(result.credentialsSaved, true);
  assert.equal(logins, 1);
  const paths = mailFilePaths();
  assert.equal((await stat(paths.sessionFile)).mode & 0o777, 0o600);
  assert.equal((await stat(paths.credentialsFile)).mode & 0o777, 0o600);
  const session = JSON.parse(await readFile(paths.sessionFile, 'utf8'));
  assert.equal(session.sid, 'AUTHSESSION456');
  assert.ok(!JSON.stringify(session).includes('super-secret'));
  assert.equal(JSON.parse(await readFile(paths.credentialsFile, 'utf8')).username, 'zhangsan');

  const loginCall = calls.find((call) => call.url.includes('/coremail/index.jsp'));
  const fields = new URLSearchParams(loginCall.body);
  assert.equal(fields.get('uid'), 'zhangsan');
  assert.equal(fields.get('locale'), 'zh_CN');
  assert.match(fields.get('password'), /^[0-9a-f]{128}[0-9a-f]{64}[0-9a-f]+$/);
  assert.ok(!loginCall.body.includes('super-secret'));

  // One expired session triggers exactly one automatic reauthentication.
  expireOnce = true;
  const status = await mailAuthStatus();
  assert.equal(status.authenticated, true);
  assert.equal(logins, 2);
  assert.ok(!JSON.stringify(status).includes('super-secret'));

  const folders = await mailListFolders();
  assert.deepEqual(folders.folders.map((folder) => folder.name), ['收件箱', '已发送']);
  const list = await mailListMessages({ folderId: 1, limit: 2, unreadOnly: true });
  assert.equal(list.count, 1);
  assert.equal(list.messages[0].id, 'mid1');
  assert.equal(list.messages[0].unread, true);
  const search = await mailSearchMessages({ query: '答辩', limit: 10 });
  assert.equal(search.total, 1);
  assert.equal(search.messages[0].subject, '答辩通知');
  const detail = await mailReadMessage({ messageId: 'mid1' });
  assert.equal(detail.text, '请于周五提交论文。');
  assert.equal(detail.attachments[0].filename, 'notice.pdf');
  assert.equal(JSON.parse(calls.find((call) => call.func === 'mbox:readMessage').body).markRead, false);
  assert.ok(!calls.some((call) => /compose|deliver|delete|markSeen/i.test(call.func)));

  // Sending requires prepare -> preview -> explicit confirmation with the same one-time draftId.
  await assert.rejects(mailSendMessage({ to: ['zhangsan@nudt.edu.cn'], subject: '自测', text: '正文内容', confirmSend: true }), /draftId/);
  const prepared = await mailPrepareMessage({
    to: ['zhangsan@nudt.edu.cn', 'ZhangSan@nudt.edu.cn'],
    cc: ['zhangsan@nudt.edu.cn'],
    subject: '自测',
    text: '正文内容',
  });
  assert.equal(prepared.status, 'ready_to_send');
  assert.equal(prepared.requiresConfirmation, true);
  assert.equal(prepared.draft.to.length, 1);
  assert.deepEqual(prepared.draft.cc, []);
  assert.equal(prepared.draft.text, '正文内容');
  assert.equal((await stat(paths.draftsFile)).mode & 0o777, 0o600);
  assert.ok(!calls.some((call) => call.func === 'mbox:compose'));

  const preview = await mailSendMessage({ draftId: prepared.draftId, confirmSend: false });
  assert.equal(preview.status, 'confirmation_required');
  assert.equal(preview.draft.subject, '自测');
  assert.deepEqual(preview.draft.attachments, []);
  assert.ok(!calls.some((call) => call.func === 'mbox:compose'));
  await assert.rejects(mailPrepareMessage({
    to: ['not-an-address'], subject: 'x', text: 'y',
  }), /邮箱地址/);
  await assert.rejects(mailPrepareMessage({
    to: Array.from({ length: 10 }, (_, i) => `a${i}@nudt.edu.cn`),
    cc: ['extra@nudt.edu.cn'], subject: 'x', text: 'y',
  }), /最多 10/);

  const sent = await mailSendMessage({ draftId: prepared.draftId, confirmSend: true });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.messageId, 'sent-mid-1');
  assert.equal(sent.savedSentCopy, true);
  const composeCalls = calls.filter((call) => call.func === 'mbox:compose');
  assert.equal(composeCalls.length, 2);
  const deliverBody = JSON.parse(composeCalls[1].body);
  assert.equal(deliverBody.action, 'deliver');
  assert.deepEqual(deliverBody.attrs.to, ['zhangsan@nudt.edu.cn']);
  assert.equal(deliverBody.attrs.subject, '自测');
  assert.equal(deliverBody.attrs.content, '正文内容');
  assert.equal(deliverBody.attrs.isHtml, false);
  assert.equal(deliverBody.attrs.saveSentCopy, true);
  assert.ok(!('attachments' in deliverBody.attrs));
  // One-time draftId cannot be previewed or sent again.
  await assert.rejects(mailSendMessage({ draftId: prepared.draftId, confirmSend: false }), /无效|已过期|已使用/);
  await assert.rejects(mailSendMessage({ draftId: prepared.draftId, confirmSend: true }), /无效|已过期|已使用/);
  assert.equal(calls.filter((call) => call.func === 'mbox:compose').length, 2);

  assert.equal((await mailLogout({ clearCredentials: true })).credentialsCleared, true);
  await assert.rejects(stat(paths.sessionFile));
  await assert.rejects(stat(paths.credentialsFile));
});

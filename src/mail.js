import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as cheerio from 'cheerio';
import { dataDirectory, MAIL_ORIGIN } from './config.js';
import { HttpSession } from './library.js';
import { MAIL_ALLOWED_HOSTS } from './http-policy.js';
import { mailDispatcher } from './mail-tls.js';
import { sm2Encrypt } from './sm2.js';
import { classifyError } from './batch-context.js';

const SESSION_FILE = 'mail-session.json';
const CREDENTIALS_FILE = 'mail-credentials.json';
const DRAFTS_FILE = 'mail-drafts.json';
const RPC_PATH = '/coremail/s/json';
const MAX_MESSAGES = 25;
const MAX_START = 500;
const MAX_BODY_CHARS = 12_000;
const MAX_SHORT_TEXT = 300;
const MAX_RECIPIENTS_TOTAL = 10;
const MAX_DRAFTS = 50;
const DEFAULT_DRAFT_TTL_MS = 15 * 60 * 1000;
const SESSION_CODES = /^(?:FA_INVALID_SESSION|S_SESSION_EXPIRED|FA_NOT_LOGIN|.*_INVALID_SESSION)$/i;
const IDEMPOTENT_RPC = new Set([
  'user:passKey',
  'mbox:getAllFolders',
  'mbox:getFolderStats',
  'mbox:listMessages',
  'mbox:searchMessages',
  'mbox:readMessage',
]);

export class MailAuthError extends Error {
  constructor(message = '学校邮箱登录状态不可用，请重新配置账号密码。', { retryable = false } = {}) {
    super(message);
    this.name = 'MailAuthError';
    this.mailAuth = retryable;
    this.category = 'auth';
    this.retryable = false;
  }
}

export class MailResponseError extends Error {
  constructor(message = '学校邮箱接口返回了非预期响应。', details = {}) {
    super(message);
    this.name = 'MailResponseError';
    this.category = details.category || 'unexpected_response';
    this.retryable = false;
    this.ambiguous = Boolean(details.ambiguous);
    Object.assign(this, details);
  }
}

function sessionPath() {
  return join(dataDirectory(), SESSION_FILE);
}

function credentialsPath() {
  return join(dataDirectory(), CREDENTIALS_FILE);
}

function draftsPath() {
  return join(dataDirectory(), DRAFTS_FILE);
}

export function mailFilePaths() {
  return { sessionFile: sessionPath(), credentialsFile: credentialsPath(), draftsFile: draftsPath() };
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`无法读取邮箱配置：${path}；请检查文件格式和权限。`);
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const short = (value, length = MAX_SHORT_TEXT) => clean(value).slice(0, length);

function address(value) {
  if (!value) return '';
  if (Array.isArray(value)) return value.map(address).filter(Boolean).join('; ');
  if (typeof value === 'object') {
    const name = clean(value.name || value.nickname || value.personal);
    const email = clean(value.addr || value.address || value.email);
    return name && email ? `${name} <${email}>` : name || email;
  }
  return clean(value);
}

/** Accept either the mailbox name or the full school address. */
export function normalizeUsername(value) {
  const username = clean(value);
  if (!username || username.length > 160 || !/^[A-Za-z0-9._%+'-]+(?:@[A-Za-z0-9.-]+)?$/.test(username)) {
    throw new Error('邮箱账号格式不正确，请使用学校邮箱用户名或完整的 @nudt.edu.cn 地址。');
  }
  const [local, domain] = username.split('@');
  if (domain && domain.toLowerCase() !== 'nudt.edu.cn') {
    throw new Error('只支持国防科技大学校园邮箱（@nudt.edu.cn）。');
  }
  return { local, address: `${local}@nudt.edu.cn` };
}

/** Coremail XT5 ships the login form as a JS template string, not DOM. */
function loginFormSource(html) {
  const start = html.search(/<form[^>]*j-login-form/i);
  if (start < 0) return html;
  const end = html.indexOf('</form>', start);
  return html.slice(start, end < 0 ? html.length : end + 7)
    .replace(/\\n/g, '\n')
    .replace(/\\'/g, "'");
}

export function parseLoginForm(html) {
  const $ = cheerio.load(loginFormSource(html));
  const form = $('form.j-login-form').first();
  if (!form.length) throw new Error('学校邮箱登录页结构已变化，未能找到登录表单。');
  const action = form.attr('action') || '';
  const fields = {};
  form.find('input[name]').each((_, input) => {
    const element = $(input);
    if ((element.attr('type') || '').toLowerCase() === 'hidden') {
      fields[element.attr('name')] = element.attr('value') || '';
    }
  });
  let sid = null;
  try { sid = new URL(action, MAIL_ORIGIN).searchParams.get('sid'); } catch {}
  return { action, fields, hasDomainField: form.find('#domain').length > 0, sid };
}

/** Never try to solve or skip human verification; report it to the user instead. */
export function detectLoginChallenge(html) {
  // The template string is plain text to an HTML parser, so check class
  // attributes in the raw page as well as the parsed DOM.
  const captchaClass = html.match(/class=["']?([^"'>\n]*securityCode[^"'>\n]*)/i)?.[1] || '';
  if (/securityCode/.test(captchaClass) && !/\bf-dn\b/.test(captchaClass)) return 'captcha';
  const $ = cheerio.load(loginFormSource(html));
  const visible = (selector) => $(selector).filter((_, element) => !$(element).hasClass('f-dn')).length > 0;
  if (visible('.securityCode.j-verify-code-wrapper')) return 'captcha';
  if (/needToAuth\s*:\s*true/.test(html) || visible('.j-second-auth-wrap')) return 'second_auth';
  const result = html.match(/loginResultCode\s*:\s*([^,\n]+)/)?.[1]?.trim();
  const error = html.match(/error_other\s*:\s*([^,\n]+)/)?.[1]?.trim();
  const present = (value) => value && !/^(?:null|undefined|0|''|""|false)$/i.test(value);
  if (present(result) || present(error)) return 'login_error';
  return null;
}

function challengeMessage(kind) {
  if (kind === 'captcha' || kind === 'second_auth') {
    return '学校邮箱当前要求验证码或二次验证，请在浏览器中按页面完成；本工具不会绕过人工验证。';
  }
  return '学校邮箱未接受本次账号密码登录，请检查凭据，或在浏览器中确认是否需要人工验证/修改密码。';
}

function sidFrom(value) {
  if (!value) return null;
  const text = String(value);
  return text.match(/[?&]sid=([A-Za-z0-9_-]{8,128})/)?.[1]
    || text.match(/\bs:\s*'([A-Za-z0-9_-]{8,128})'/)?.[1]
    || null;
}

function loginResponseSid(html, url, cookies) {
  // On success Coremail returns a JS redirect page with the authenticated sid
  // in `mainUrl` / `var sid = ...`; the URL still holds the temporary sid.
  return sidFrom(html)
    || cookies.find((cookie) => cookie.key === 'Coremail.sid')?.value
    || (/\/index\.jsp/.test(String(url)) ? null : sidFrom(url))
    || null;
}

function isSessionCode(code) {
  return typeof code === 'string' && SESSION_CODES.test(code);
}

function rpcUrl(sid, func) {
  const url = new URL(RPC_PATH, MAIL_ORIGIN);
  url.searchParams.set('sid', sid || '');
  url.searchParams.set('func', func);
  return url;
}

async function jsonRpc(session, sid, func, payload, { retry = IDEMPOTENT_RPC.has(func), operation = 'rpc' } = {}) {
  const response = await session.request(rpcUrl(sid, func), {
    method: 'POST',
    headers: {
      Accept: 'text/x-json',
      'Content-Type': 'text/x-json; tz=""',
      Origin: MAIL_ORIGIN,
      Referer: `${MAIL_ORIGIN}/coremail/main.jsp?sid=${encodeURIComponent(sid || '')}`,
    },
    body: JSON.stringify(payload),
    allowedOrigins: [MAIL_ORIGIN],
    retry: retry === true,
    maxAttempts: retry === true ? 3 : 1,
  });
  const text = await response.text();
  const responseContentType = response.headers.get('content-type') || '';
  const looksLikeHtml = /text\/html|application\/xhtml/i.test(responseContentType) || /^\s*</.test(text);
  if (looksLikeHtml && /j-login-form|index_cmxt50\.jsp|国防科技大学电子邮件系统/.test(text.slice(0, 20_000))) {
    throw new MailAuthError('邮箱会话已失效，正在重新认证。', { retryable: true });
  }
  if (response.status === 401 || response.status === 403) {
    throw new MailAuthError(`学校邮箱会话已失效（HTTP ${response.status}）。`, { retryable: true });
  }
  if (!text || !text.trim()) {
    throw new MailResponseError(`学校邮箱接口返回了空响应（HTTP ${response.status}）。`, { operation, ambiguous: true });
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw new MailResponseError(`学校邮箱接口返回了无法解析的内容（HTTP ${response.status}）。`, { operation, ambiguous: true });
  }
  if (typeof parsed === 'string' || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MailResponseError('学校邮箱接口返回了非对象响应，未确认操作结果。', { operation, ambiguous: true });
  }
  if (typeof parsed.code !== 'string' || !parsed.code.trim()) {
    throw new MailResponseError('学校邮箱接口响应缺少 code 字段，未确认操作结果。', { operation, ambiguous: true });
  }
  if (isSessionCode(parsed.code)) throw new MailAuthError(undefined, { retryable: true });
  if (parsed.code !== 'S_OK') {
    const error = new MailResponseError(`学校邮箱接口返回 ${short(String(parsed.code), 80)}。`, {
      code: parsed.code,
      operation,
      category: 'mail_rpc',
      ambiguous: false,
    });
    throw error;
  }
  if (!response.ok) {
    throw new MailResponseError(`学校邮箱接口请求失败（HTTP ${response.status}）。`, { operation, ambiguous: true });
  }
  return parsed;
}

async function createMailSession(state = {}) {
  return new HttpSession({
    cookies: Array.isArray(state.cookies) ? state.cookies : [],
    origins: [],
    userAgent: state.userAgent,
  }, {
    dispatcher: await mailDispatcher(),
    policy: { allowedHosts: MAIL_ALLOWED_HOSTS, requireSafeExternal: true },
  }).initialize();
}

async function saveSession(session, sid) {
  const storageState = await session.toStorageState();
  await writeJson(sessionPath(), {
    version: 1,
    sid,
    cookies: storageState.cookies,
    updatedAt: new Date().toISOString(),
  });
}

async function storedCredentials() {
  const saved = await readJson(credentialsPath());
  const username = process.env.NUDT_MAIL_USERNAME || saved?.username;
  const password = process.env.NUDT_MAIL_PASSWORD || saved?.password;
  if (!username || !password) {
    throw new MailAuthError('尚未配置学校邮箱账号密码，请运行 nudt-tools-mcp mail-login 或在 MCP 配置中设置 NUDT_MAIL_USERNAME / NUDT_MAIL_PASSWORD。');
  }
  return { username, password };
}

async function performLogin(username, password, { saveCredentials = false } = {}) {
  const { local } = normalizeUsername(username);
  if (!password) throw new Error('邮箱密码不能为空。');
  const session = await createMailSession();
  const index = await session.request(`${MAIL_ORIGIN}/`, {
    headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  if (!index.ok) throw new Error(`学校邮箱首页返回 HTTP ${index.status}。`);
  const indexHtml = await index.text();
  const initialChallenge = detectLoginChallenge(indexHtml);
  if (initialChallenge) throw new MailAuthError(challengeMessage(initialChallenge));
  const form = parseLoginForm(indexHtml);
  const action = new URL(form.action, MAIL_ORIGIN);
  if (action.origin !== MAIL_ORIGIN) throw new Error('学校邮箱登录表单指向了不受信任的地址。');

  const passKey = await jsonRpc(session, form.sid || sidFrom(action), 'user:passKey', {});
  const key = passKey.var?.key;
  if (passKey.code !== 'S_OK' || key?.type !== 'SM2' || !key?.q) {
    throw new Error('学校邮箱登录密钥不可用，请稍后重试或在浏览器中登录。');
  }
  const sid = passKey.var?.sid || form.sid;
  action.searchParams.set('sid', sid || '');

  const fields = new URLSearchParams(form.fields);
  fields.set('uid', local);
  if (form.hasDomainField) fields.set('domain', 'nudt.edu.cn');
  fields.set('password', sm2Encrypt(password, key.q));
  fields.set('action:login', '');
  const login = await session.request(action, {
    method: 'POST',
    headers: {
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: MAIL_ORIGIN,
      Referer: `${MAIL_ORIGIN}/`,
    },
    body: fields.toString(),
  });
  const html = await login.text();
  // Main app pages can carry similar SYS_CONST config; only the login form
  // signals a captcha, second factor or rejected credentials.
  const challenge = /j-login-form|index_cmxt50/.test(html) ? detectLoginChallenge(html) : null;
  if (challenge) throw new MailAuthError(challengeMessage(challenge));
  const cookies = await session.jar.getCookies(MAIL_ORIGIN);
  const newSid = loginResponseSid(html, login.url, cookies);
  if (!newSid) throw new MailAuthError('学校邮箱未返回登录会话，请确认账号密码或稍后重试。');

  // A login redirect alone does not prove authentication: verify with a normal read.
  try {
    await jsonRpc(session, newSid, 'mbox:getAllFolders', { stats: true });
  } catch (error) {
    if (error.mailAuth) throw new MailAuthError(challengeMessage('login_error'));
    throw error;
  }
  await saveSession(session, newSid);
  if (saveCredentials) await writeJson(credentialsPath(), { username, password });
  return { authenticated: true, sessionFile: sessionPath(), credentialsSaved: saveCredentials };
}

export async function loginMail({ username, password, saveCredentials = true } = {}) {
  if (!username || !password) {
    const saved = await storedCredentials();
    username ||= saved.username;
    password ||= saved.password;
  }
  return performLogin(username, password, { saveCredentials });
}

let mailQueue = Promise.resolve();

function serializeMail(operation) {
  const result = mailQueue.then(operation, operation);
  mailQueue = result.then(() => {}, () => {});
  return result;
}

async function withMail(operation, { reauthenticate = true } = {}) {
  return serializeMail(async () => {
    let state = await readJson(sessionPath());
    let session;
    if (!state?.sid || !Array.isArray(state.cookies)) {
      if (!reauthenticate) {
        throw new MailAuthError('尚未登录学校邮箱；投递操作不会自动重放，请先运行 mail-login 或确认已有会话。');
      }
      const credentials = await storedCredentials();
      await performLogin(credentials.username, credentials.password);
      state = await readJson(sessionPath());
    }
    session = await createMailSession(state);
    try {
      const result = await operation(session, state);
      await saveSession(session, state.sid);
      return result;
    } catch (error) {
      if (!error.mailAuth || !reauthenticate) throw error;
      const credentials = await storedCredentials();
      await performLogin(credentials.username, credentials.password);
      state = await readJson(sessionPath());
      session = await createMailSession(state);
      const result = await operation(session, state);
      await saveSession(session, state.sid);
      return result;
    }
  });
}

export async function mailAuthStatus() {
  try {
    return await withMail(async (session, state) => {
      await jsonRpc(session, state.sid, 'mbox:getAllFolders', { stats: true });
      return {
        authenticated: true,
        transport: 'http',
        automaticReauthentication: true,
        sessionFile: sessionPath(),
      };
    });
  } catch (error) {
    return {
      authenticated: false,
      transport: 'http',
      reason: error instanceof MailAuthError ? 'credentials_or_session' : 'unavailable',
      message: short(error?.message || '学校邮箱不可用', MAX_SHORT_TEXT),
    };
  }
}

export function normalizeFolders(value) {
  const folders = Array.isArray(value) ? value
    : Array.isArray(value?.folders) ? value.folders
      : Array.isArray(value?.var) ? value.var : [];
  return folders.slice(0, 50).map((folder) => ({
    id: String(folder.id ?? folder.fid ?? ''),
    name: short(folder.name || folder.displayName || folder.title, 120),
    messageCount: Number(folder.stats?.messageCount ?? folder.messageCount ?? 0) || 0,
    unreadCount: Number(folder.stats?.unreadMessageCount ?? folder.unreadMessageCount ?? folder.unreadCount ?? 0) || 0,
  })).filter((folder) => folder.id && folder.name);
}

export function normalizeMessages(variable, limit = MAX_MESSAGES) {
  const list = Array.isArray(variable) ? variable
    : Array.isArray(variable?.messages) ? variable.messages
      : Array.isArray(variable?.var) ? variable.var : [];
  return list.slice(0, limit).map((message) => {
    const flags = message.flags || {};
    const read = flags.read ?? message.read ?? message.isRead;
    const attached = flags.attached ?? flags.realAttached ?? message.hasAttachment;
    return {
      id: String(message.id ?? message.mid ?? ''),
      folderId: String(message.fid ?? message.folderId ?? ''),
      subject: short(message.subject || '(无主题)', 300),
      from: short(address(message.from), 300),
      to: short(address(message.to), 300),
      date: short(message.receivedDate || message.sentDate || message.date, 40),
      unread: read === false || read === 0 || read === 'false',
      hasAttachment: attached === true || attached === 1 || attached === 'true',
      summary: short(message.summary || message.abstract, MAX_SHORT_TEXT),
    };
  }).filter((message) => message.id);
}

function htmlToText(html) {
  const $ = cheerio.load(html);
  $('script, style, head, noscript, iframe').remove();
  return clean($('body').text() || $.root().text());
}

export function normalizeMessageDetail(variable, messageId) {
  const detail = variable && typeof variable === 'object' ? variable : {};
  const rawHtml = detail.html?.content || detail.htmlContent || detail.content || '';
  const rawText = detail.text?.content || detail.textContent || '';
  const text = clean(rawText) || (typeof rawHtml === 'string' ? htmlToText(rawHtml) : '');
  const attachments = Array.isArray(detail.attachments) ? detail.attachments : [];
  return {
    id: String(detail.id || messageId),
    subject: short(detail.subject || '(无主题)', 300),
    from: short(address(detail.from), 300),
    to: short(address(detail.to), 500),
    cc: short(address(detail.cc), 500),
    date: short(detail.sentDate || detail.receivedDate || detail.date, 40),
    text: text.slice(0, MAX_BODY_CHARS),
    truncated: text.length > MAX_BODY_CHARS,
    attachments: attachments.slice(0, 20).map((attachment) => ({
      id: String(attachment.id ?? attachment.part ?? ''),
      filename: short(attachment.filename || attachment.name, 160),
      contentType: short(attachment.contentType || attachment.type, 80),
      size: Number(attachment.estimateSize ?? attachment.size ?? 0) || 0,
    })),
  };
}

function validFolderId(value) {
  const folderId = String(value ?? 1);
  if (!/^-?\d{1,9}$/.test(folderId)) throw new Error('folderId 必须是邮件文件夹返回的数字 ID。');
  return Number(folderId);
}

function bounded(value, fallback, max) {
  return Math.max(0, Math.min(max, Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback));
}

export async function mailListFolders() {
  return withMail(async (session, state) => {
    const payload = await jsonRpc(session, state.sid, 'mbox:getAllFolders', {
      stats: true,
      order: 'custom_virtual',
      mboxa: '',
    });
    return { folders: normalizeFolders(payload.var) };
  });
}

export async function mailListMessages({ folderId = 1, limit = 20, start = 0, unreadOnly = false } = {}) {
  const fid = validFolderId(folderId);
  const pageSize = Math.max(1, bounded(limit, 20, MAX_MESSAGES));
  const offset = bounded(start, 0, MAX_START);
  return withMail(async (session, state) => {
    const payload = await jsonRpc(session, state.sid, 'mbox:listMessages', {
      fid,
      start: offset,
      limit: pageSize,
      order: 'date',
      desc: true,
      returnTotal: true,
      returnTag: false,
      returnAttachments: true,
      summaryWindowSize: pageSize,
      skipLockedFolders: false,
      topFlag: 'top',
      filter: {},
    });
    const messages = normalizeMessages(payload.var, pageSize);
    const shown = unreadOnly ? messages.filter((message) => message.unread) : messages;
    return {
      folderId: fid,
      start: offset,
      limit: pageSize,
      unreadOnly: Boolean(unreadOnly),
      total: Number(payload.total ?? payload.var?.total ?? 0) || 0,
      count: shown.length,
      messages: shown,
    };
  });
}

export async function mailSearchMessages({ query, limit = 10 } = {}) {
  const pattern = clean(query).slice(0, 200);
  if (!pattern) throw new Error('query 不能为空。');
  const pageSize = Math.max(1, bounded(limit, 10, MAX_MESSAGES));
  return withMail(async (session, state) => {
    const payload = await jsonRpc(session, state.sid, 'mbox:searchMessages', {
      pattern,
      'fts.ext': true,
      'fts.fields': 'from,to,subj,cont,aname',
      conditions: [],
      operator: 'and',
      order: 'date',
      desc: true,
      start: 0,
      windowSize: pageSize,
      summaryWindowSize: pageSize,
      returnAttachments: true,
      returnTotal: true,
      returnTag: false,
      fids: [],
      groupings: {},
    });
    const messages = normalizeMessages(payload.var, pageSize);
    return {
      query: pattern,
      // This endpoint does not return a total; do not report a misleading 0.
      total: Number(payload.total ?? payload.var?.total) || null,
      count: messages.length,
      messages,
    };
  });
}

export async function mailReadMessage({ messageId }) {
  const id = clean(messageId);
  if (!/^[A-Za-z0-9_.@:+=,-]{1,200}$/.test(id)) {
    throw new Error('messageId 必须是邮件列表返回的 id。');
  }
  return withMail(async (session, state) => {
    const payload = await jsonRpc(session, state.sid, 'mbox:readMessage', {
      id,
      mode: 'both',
      markRead: false,
      filterStylesheets: false,
      returnImageInfo: true,
      supportTNEF: true,
      autoName: true,
    });
    return normalizeMessageDetail(payload.var, id);
  });
}

function normalizeRecipients(value, label) {
  const recipients = (Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]))
    .map(clean)
    .filter(Boolean);
  if (recipients.length > MAX_RECIPIENTS_TOTAL) {
    throw new Error(`${label} 最多 ${MAX_RECIPIENTS_TOTAL} 个地址，不提供群发能力。`);
  }
  for (const recipient of recipients) {
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(recipient) || recipient.length > 200) {
      throw new Error(`${label} 必须是单独的邮箱地址。`);
    }
  }
  return recipients;
}

function normalizeEnvelope({ to, cc = [], bcc = [] } = {}) {
  const lists = {
    to: normalizeRecipients(to, 'to'),
    cc: normalizeRecipients(cc, 'cc'),
    bcc: normalizeRecipients(bcc, 'bcc'),
  };
  const seen = new Set();
  const deduped = { to: [], cc: [], bcc: [] };
  for (const field of ['to', 'cc', 'bcc']) {
    for (const raw of lists[field]) {
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      deduped[field].push(raw);
    }
  }
  const total = deduped.to.length + deduped.cc.length + deduped.bcc.length;
  if (total > MAX_RECIPIENTS_TOTAL) {
    throw new Error(`收件人（to/cc/bcc 合计去重后）最多 ${MAX_RECIPIENTS_TOTAL} 个地址，不提供群发能力。`);
  }
  if (!deduped.to.length) throw new Error('to 至少需要一个收件人。');
  return deduped;
}

function draftTtlMs() {
  const value = Number(process.env.NUDT_MCP_MAIL_DRAFT_TTL_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_DRAFT_TTL_MS;
  return Math.min(2 * 60 * 60 * 1000, Math.max(60_000, Math.trunc(value)));
}

function draftHash(draft) {
  return createHash('sha256').update(JSON.stringify({
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    text: draft.text,
    attachments: [],
  })).digest('hex');
}

let draftQueue = Promise.resolve();
function serializeDrafts(operation) {
  const result = draftQueue.then(operation, operation);
  draftQueue = result.then(() => {}, () => {});
  return result;
}

async function readDraftStore() {
  try {
    const parsed = JSON.parse(await readFile(draftsPath(), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.drafts || typeof parsed.drafts !== 'object') {
      return { version: 1, drafts: {} };
    }
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, drafts: {} };
    throw new Error(`无法读取邮件草稿存储 ${draftsPath()}：${error.message}`);
  }
}

function pruneDrafts(store) {
  const now = Date.now();
  let changed = false;
  for (const [id, entry] of Object.entries(store.drafts)) {
    if (!entry || !entry.draft || !entry.contentHash || !entry.expiresAt || entry.expiresAt <= now) {
      delete store.drafts[id];
      changed = true;
    }
  }
  const entries = Object.entries(store.drafts);
  if (entries.length > MAX_DRAFTS) {
    entries.sort((left, right) => Number(left[1].createdAt) - Number(right[1].createdAt));
    for (const [id] of entries.slice(0, entries.length - MAX_DRAFTS)) {
      delete store.drafts[id];
      changed = true;
    }
  }
  return changed;
}

function validStoredDraft(id, entry) {
  return Boolean(entry && entry.draftId === id && entry.draft
    && typeof entry.contentHash === 'string'
    && entry.contentHash === draftHash(entry.draft));
}

function draftPreview(id, entry) {
  return {
    draftId: id,
    draft: {
      to: [...entry.draft.to],
      cc: [...entry.draft.cc],
      bcc: [...entry.draft.bcc],
      subject: entry.draft.subject,
      text: entry.draft.text,
      attachments: [],
    },
    contentHash: entry.contentHash,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  };
}

export async function mailPrepareMessage({ to, cc = [], bcc = [], subject, text } = {}) {
  const envelope = normalizeEnvelope({ to, cc, bcc });
  const mailSubject = clean(subject).slice(0, 200);
  const content = String(text ?? '').trim().slice(0, 10_000);
  if (!mailSubject) throw new Error('主题不能为空。');
  if (!content) throw new Error('正文不能为空。');
  const draft = { ...envelope, subject: mailSubject, text: content, attachments: [] };
  const contentHash = draftHash(draft);
  return serializeDrafts(async () => {
    const store = await readDraftStore();
    pruneDrafts(store);
    const draftId = randomBytes(16).toString('hex');
    const now = Date.now();
    const expiresAt = now + draftTtlMs();
    store.drafts[draftId] = {
      draftId,
      draft,
      contentHash,
      createdAt: now,
      expiresAt,
    };
    pruneDrafts(store);
    await writeJson(draftsPath(), store);
    return {
      status: 'ready_to_send',
      draftId,
      draft: { ...draft, to: [...draft.to], cc: [...draft.cc], bcc: [...draft.bcc] },
      contentHash,
      expiresAt: new Date(expiresAt).toISOString(),
      requiresConfirmation: true,
      message: '草稿已绑定到一次性短期 draftId。请向用户展示完整的收件人、抄送、密送、主题和正文，获得明确确认后再调用 mail_send_message，并传同一个 draftId 和 confirmSend=true。',
    };
  });
}

async function readDraftForPreview(draftId) {
  return serializeDrafts(async () => {
    const store = await readDraftStore();
    const pruned = pruneDrafts(store);
    if (pruned) await writeJson(draftsPath(), store);
    const entry = store.drafts[draftId];
    if (!validStoredDraft(draftId, entry)) return null;
    return draftPreview(draftId, entry);
  });
}

async function consumeDraft(draftId) {
  return serializeDrafts(async () => {
    const store = await readDraftStore();
    pruneDrafts(store);
    const entry = store.drafts[draftId];
    if (!validStoredDraft(draftId, entry)) {
      await writeJson(draftsPath(), store);
      return null;
    }
    delete store.drafts[draftId];
    await writeJson(draftsPath(), store);
    return draftPreview(draftId, entry);
  });
}

/**
 * Sends a previously prepared, one-time draft. Without `confirmSend: true` it
 * only re-displays the stored preview and makes no network request. Delivery
 * itself is never retried or automatically replayed after authentication or
 * network failures; ambiguous outcomes return `delivery_unknown`.
 */
export async function mailSendMessage({ draftId, confirmSend = false } = {}) {
  const id = clean(draftId);
  if (!/^[a-f0-9]{16,64}$/i.test(id)) {
    throw new Error('需要邮件草稿返回的有效 draftId；请先调用 mail_prepare_message 准备草稿。');
  }
  if (confirmSend !== true) {
    const preview = await readDraftForPreview(id);
    if (!preview) throw new Error('draftId 无效、已过期或已使用；请重新调用 mail_prepare_message 准备草稿。');
    return {
      status: 'confirmation_required',
      ...preview,
      message: '请核对收件人、主题和正文；确认后使用同一 draftId 并显式设置 confirmSend=true 发送一次。',
    };
  }
  const consumed = await consumeDraft(id);
  if (!consumed) throw new Error('draftId 无效、已过期或已使用；请重新调用 mail_prepare_message 准备草稿。');
  const { draft } = consumed;
  return withMail(async (session, state) => {
    let initial;
    try {
      initial = await jsonRpc(session, state.sid, 'mbox:compose', { returnInfo: true }, {
        retry: false,
        operation: 'compose-create',
      });
    } catch (error) {
      if (error?.mailAuth || error instanceof MailAuthError) throw error;
      throw new MailResponseError(`创建写信会话失败，邮件未发送：${error?.message || String(error)}`, {
        operation: 'compose-create',
        ambiguous: false,
      });
    }
    const composeId = initial.var?.id;
    const account = initial.var?.account;
    if (!composeId || !account) {
      throw new MailResponseError('学校邮箱未返回写信会话，邮件未发送。', {
        operation: 'compose-create',
        ambiguous: false,
      });
    }
    let delivered;
    try {
      delivered = await jsonRpc(session, state.sid, 'mbox:compose', {
        id: composeId,
        returnInfo: true,
        action: 'deliver',
        attrs: {
          account,
          to: draft.to,
          cc: draft.cc,
          bcc: draft.bcc,
          subject: draft.subject,
          content: draft.text,
          isHtml: false,
          saveSentCopy: true,
        },
      }, { retry: false, operation: 'deliver' });
    } catch (error) {
      return {
        status: 'delivery_unknown',
        draftId: id,
        to: draft.to,
        subject: draft.subject,
        composeId: String(composeId),
        errorCategory: classifyError(error),
        message: '投递请求已发出但未收到可确认的成功响应，邮件可能已经发送或未发送；请先在“已发送”中核对，不要直接重发。需要重试时请重新准备一份新草稿。',
      };
    }
    const savedSentMid = delivered.savedSent && typeof delivered.savedSent === 'object'
      ? clean(delivered.savedSent.mid || delivered.savedSent.id)
      : '';
    const varIdRaw = delivered.var && typeof delivered.var === 'object'
      ? (delivered.var.id ?? delivered.var.mid)
      : '';
    const varId = (typeof varIdRaw === 'string' || typeof varIdRaw === 'number') ? clean(varIdRaw) : '';
    if (!savedSentMid && !varId) {
      return {
        status: 'delivery_unknown',
        draftId: id,
        to: draft.to,
        subject: draft.subject,
        composeId: String(composeId),
        errorCategory: 'unexpected_response',
        message: '学校邮箱返回成功状态但缺少可信的消息标识，无法确认投递结果；请先在“已发送”中核对，不要直接重发。',
      };
    }
    return {
      status: 'sent',
      draftId: id,
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      messageId: savedSentMid || varId,
      savedSentCopy: Boolean(savedSentMid || delivered.savedSent),
      composeId: String(composeId),
    };
  }, { reauthenticate: false });
}

export async function mailLogout({ clearCredentials = false } = {}) {
  await serializeMail(async () => {
    await rm(sessionPath(), { force: true });
    if (clearCredentials) await rm(credentialsPath(), { force: true });
  });
  return {
    loggedOut: true,
    sessionFile: sessionPath(),
    credentialsCleared: Boolean(clearCredentials),
    credentialsFile: credentialsPath(),
  };
}

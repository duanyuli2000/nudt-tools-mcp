import { constants, createHash, publicEncrypt, randomBytes, webcrypto } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Cookie } from 'tough-cookie';
import * as cheerio from 'cheerio';
import { dataDirectory, downloadDirectory, GATEWAY_ORIGIN } from './config.js';
import {
  HttpSession,
  mergeCookieLists,
  pageLooksLikeChallenge,
  retryTransient,
  runStage,
} from './library.js';
import {
  hostMatches,
  IEEE_ALLOWED_HOSTS,
  isSafeExternalUrl,
  TRUSTED_FLOW_HOSTS,
  validateRequestUrl,
} from './http-policy.js';
import { findHiddenFormSubmission } from './forms.js';
import { contentDispositionFilename, savePdfResponse } from './download.js';
import { displayUrl, presentDownloadResult, sanitizeTextUrls } from './sanitize.js';
import { proxyDispatcherFor } from './proxy.js';

const { subtle } = webcrypto;
const SESSION_FILE = 'gateway-session.json';
const CREDENTIALS_FILE = 'gateway-credentials.json';
const IEEE_SESSION_TTL_MS = 20 * 60 * 1000;
const RSA_PUBLIC_KEY_BASE64 = Buffer.from(
  'TUlHZk1BMEdDU3FHU0liM0RRRUJBUVVBQTRHTkFEQ0JpUUtCZ1FDRnFuTndxYzkrQ0Zwa1JCNWU1OVp4UEpOSVp2RExQd2FUMS9UR3gxQWdTRFBSYWhzbGNKeVpuc2VscEdtMGtPQ0tldjZETEEvQW9nM0NSOTc1WmJvcGxMQXBHYUxLaEVZUGZnZWVpc1lyQ282K1RMVC9pMm80NmVIOGUzNlBXMmNyMVRoRi8ySGdZUzRGYnJoUTVaMVBla0hJcXUyUjdsa1JxUWZteHlickx3SURBUUFC',
  'base64',
).toString('utf8');
const CLIENT_UUID = Buffer.from('NmU3MmNlZWEtODQ2Zi00ODA3LWI1NDEtMWYxYmE5ZDdiMWNm', 'base64').toString('utf8');
const AUTH_CODES = new Set([401, 4001, 4002, 4003]);
const GATEWAY_FLOW_FORM_HOSTS = [
  'ieeexplore.ieee.org', 'login.openathens.net', 'openathens.net', 'idp.nudt.edu.cn',
  'springer.com', 'link.springer.com', 'fsso.springer.com',
  'sciencedirect.com', 'linkinghub.elsevier.com', 'elsevier.com',
  'acm.org', 'dl.acm.org',
  'wiley.com', 'onlinelibrary.wiley.com', 'tandfonline.com',
  'sagepub.com', 'nature.com', 'academic.oup.com', 'oup.com', 'cambridge.org',
];

export class GatewayAuthError extends Error {
  constructor(message = '数字资源网关登录已失效，请重新登录。') {
    super(message);
    this.name = 'GatewayAuthError';
    this.gatewayAuth = true;
    this.category = 'auth';
    this.retryable = false;
  }
}

export class GatewayResponseError extends Error {
  constructor(message = '数字资源网关返回了非预期响应。', details = {}) {
    super(message);
    this.name = 'GatewayResponseError';
    this.category = details.category || 'unexpected_response';
    this.retryable = false;
    this.authState = details.authState || this.category;
    Object.assign(this, details);
  }
}

function gatewayStateError(message, authState) {
  return new GatewayResponseError(message, { category: authState, authState });
}

function sessionPath() {
  return join(dataDirectory(), SESSION_FILE);
}

function credentialsPath() {
  return join(dataDirectory(), CREDENTIALS_FILE);
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`无法读取网关配置：${path}；请检查文件格式和权限。`);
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

async function generatePrivateJwk() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  return subtle.exportKey('jwk', pair.privateKey);
}

function publicJwk(privateJwk) {
  const { kty, crv, x, y } = privateJwk;
  return { kty, crv, x, y };
}

function publicKeyPem(value) {
  if (!value) value = RSA_PUBLIC_KEY_BASE64;
  if (value.includes('BEGIN PUBLIC KEY')) return value;
  const compact = value.replace(/\s+/g, '');
  return `-----BEGIN PUBLIC KEY-----\n${compact.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
}

export function rsaEncrypt(value, publicKey = RSA_PUBLIC_KEY_BASE64) {
  return publicEncrypt(
    { key: publicKeyPem(publicKey), padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(value, 'utf8'),
  ).toString('base64');
}

function encodeQueryComponent(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function canonicalGatewayQuery(url) {
  const parameters = [];
  for (const [key, value] of url.searchParams) {
    parameters.push(`${encodeQueryComponent(key)}=${encodeQueryComponent(value)}`);
  }
  return parameters.sort().join('&');
}

async function signPayload(privateJwk, payload) {
  const key = await subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(payload));
  return Buffer.from(signature).toString('base64url');
}

function bindingIdentity(state) {
  return state.token ? `token:${state.token}` : 'anonymous';
}

async function bindKey(session, state) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    Origin: GATEWAY_ORIGIN,
    Referer: `${GATEWAY_ORIGIN}/next/resource/databases/navigation`,
    'Content-Type': 'application/json',
  };
  if (state.token) headers.token = state.token;
  const response = await session.request(`${GATEWAY_ORIGIN}/api/sig/bindKey`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ publicKeyJwk: publicJwk(state.privateJwk) }),
    allowedOrigins: [GATEWAY_ORIGIN],
    maxRedirects: 0,
    requireSafeExternal: true,
  });
  const text = await response.text().catch(() => '');
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch {}
  if (!payload || typeof payload !== 'object' || Number(payload.code) !== 200 || payload.data?.bound !== true) {
    if ([401, 403].includes(response.status)) {
      throw new GatewayAuthError(`网关会话已失效（HTTP ${response.status}），无法绑定签名密钥。`);
    }
    throw new GatewayResponseError(`网关签名密钥绑定失败（HTTP ${response.status}）。`);
  }
  if (payload.data.serverTime) {
    state.clockOffset = Math.floor(payload.data.serverTime) - Math.floor(Date.now() / 1000);
  }
  state.boundIdentity = bindingIdentity(state);
  state.boundAt = new Date().toISOString();
}

async function apiRequest(session, state, pathname, options = {}, retry = true) {
  if (!state.privateJwk || state.boundIdentity !== bindingIdentity(state)) {
    await bindKey(session, state);
  }
  const method = (options.method || 'GET').toUpperCase();
  const url = new URL(pathname, GATEWAY_ORIGIN);
  if (url.origin !== GATEWAY_ORIGIN) throw new Error('网关 API 地址必须属于数字资源网关。');
  for (const [key, value] of Object.entries(options.params || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  url.searchParams.set('lang', 'zh_CN');
  const body = options.data === undefined || method === 'GET' || method === 'HEAD'
    ? undefined
    : JSON.stringify(options.data);
  const timestamp = Math.floor(Date.now() / 1000) + (state.clockOffset || 0);
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(body ? Buffer.from(body, 'utf8') : Buffer.alloc(0)).digest('hex');
  const payload = [method, url.pathname, canonicalGatewayQuery(url), bodyHash, timestamp, nonce].join('\n');
  const headers = {
    Accept: 'application/json, text/plain, */*',
    Referer: `${GATEWAY_ORIGIN}/next/resource/databases/navigation`,
    'X-API-KAY': rsaEncrypt(`${CLIENT_UUID}/${Date.now()}`),
    'X-Sig-Ts': String(timestamp),
    'X-Sig-Nonce': nonce,
    'X-Sig': await signPayload(state.privateJwk, payload),
  };
  if (state.token) headers.token = state.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await session.request(url, {
      method,
      headers,
      body,
      allowedOrigins: [GATEWAY_ORIGIN],
      maxRedirects: 0,
      requireSafeExternal: true,
    });
  } catch (error) {
    if (/重定向/.test(error?.message || '')) {
      throw new GatewayResponseError('网关 API 返回了重定向响应（会话可能已失效），未执行后续请求。');
    }
    throw error;
  }
  const signatureError = response.headers.get('x-sig-error');
  if (retry && signatureError) {
    if (signatureError === 'SIG_EXPIRED') {
      const serverTime = Number(response.headers.get('x-server-time'));
      if (Number.isFinite(serverTime)) state.clockOffset = Math.floor(serverTime) - Math.floor(Date.now() / 1000);
      await response.body?.cancel().catch(() => {});
      return apiRequest(session, state, pathname, options, false);
    }
    if (['SIG_MISSING', 'SIG_NO_KEY', 'SIG_BAD'].includes(signatureError)) {
      await response.body?.cancel().catch(() => {});
      state.boundIdentity = '';
      await bindKey(session, state);
      return apiRequest(session, state, pathname, options, false);
    }
  }
  const text = await response.text();
  let payloadBody = null;
  let parseFailed = false;
  if (text) {
    try { payloadBody = JSON.parse(text); } catch { parseFailed = true; }
  }
  if ([401, 403].includes(response.status) && (!payloadBody || parseFailed)) {
    throw new GatewayAuthError(`网关会话已失效（HTTP ${response.status}）。`);
  }
  if (parseFailed || !payloadBody || typeof payloadBody !== 'object' || Array.isArray(payloadBody)) {
    throw new GatewayResponseError(
      `网关 API 返回了非 JSON 或空响应（HTTP ${response.status}），不会视为请求成功。`,
    );
  }
  if (payloadBody.code === undefined || payloadBody.code === null) {
    throw new GatewayResponseError(`网关 API 响应缺少 code 字段（HTTP ${response.status}）。`);
  }
  const numericCode = Number(payloadBody.code);
  if (AUTH_CODES.has(numericCode)) {
    throw new GatewayAuthError(payloadBody.message || undefined);
  }
  if (!response.ok || !Number.isFinite(numericCode) || numericCode !== 200) {
    throw new GatewayResponseError(
      `网关 API 请求失败（code=${payloadBody.code}，HTTP ${response.status}）：${payloadBody.message || '未知错误'}。`,
      { code: payloadBody.code, status: response.status },
    );
  }
  return payloadBody;
}

async function saveSession(session, state) {
  const storageState = await session.toStorageState();
  state.cookies = storageState.cookies;
  state.origins = [];
  state.updatedAt = new Date().toISOString();
  await writeJson(sessionPath(), state);
}

export async function mergeGatewayVerificationCookies(incomingCookies, { userAgent, removeKeys = [] } = {}) {
  return serializeGateway(async () => {
    const state = await readJson(sessionPath());
    if (!state) return { updated: 0, removed: 0, skipped: true };
    const merged = mergeCookieLists(state.cookies || [], incomingCookies || [], { removeKeys });
    state.cookies = merged.cookies;
    if (userAgent) state.userAgent = userAgent;
    state.updatedAt = new Date().toISOString();
    await writeJson(sessionPath(), state);
    return { updated: merged.updated, removed: merged.removed, skipped: false };
  });
}

async function storedCredentials() {
  const saved = await readJson(credentialsPath());
  const username = process.env.NUDT_GATEWAY_USERNAME || saved?.username;
  const password = process.env.NUDT_GATEWAY_PASSWORD || saved?.password;
  if (!username || !password) {
    throw new GatewayAuthError('尚未配置网关账号，请运行 nudt-tools-mcp gateway-login。');
  }
  return { username, password };
}

async function createGatewaySession(state) {
  const session = await new HttpSession(state, { dispatcherFor: proxyDispatcherFor }).initialize();
  if (state.token) {
    const origin = new URL(GATEWAY_ORIGIN);
    const cookies = await session.jar.getCookies(GATEWAY_ORIGIN);
    const existing = cookies.find((cookie) => cookie.key === 'x-yit-token');
    if (!existing || existing.value !== state.token) {
      await session.jar.setCookie(new Cookie({
        key: 'x-yit-token',
        value: state.token,
        domain: origin.hostname,
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        expires: new Date(Date.now() + 2 * 60 * 60 * 1000),
      }), GATEWAY_ORIGIN);
    }
  }
  return session;
}

async function performLogin(username, password, { saveCredentials = false } = {}) {
  if (!username || !password) throw new Error('网关账号和密码不能为空。');
  const state = {
    version: 1,
    privateJwk: await generatePrivateJwk(),
    clockOffset: 0,
    cookies: [],
    origins: [],
  };
  const session = await createGatewaySession(state);
  await session.jar.setCookie('lan=zh_CN; Path=/; Secure; SameSite=Lax', GATEWAY_ORIGIN);
  const configResponse = await apiRequest(session, state, '/api/config');
  const config = typeof configResponse.data === 'string'
    ? JSON.parse(configResponse.data)
    : configResponse.data || {};
  if (config.verifyCodeLogin) {
    throw new Error('网关当前要求验证码，请稍后再试；程序不会绕过验证码。');
  }
  const loginResponse = await apiRequest(session, state, '/api/user/logIn', {
    params: {
      account: username,
      password: rsaEncrypt(password, config.loginPublicKey),
      tenantId: config.tenantId,
    },
  });
  if (loginResponse.data?.loginSuccessful !== true || !loginResponse.data?.userKey) {
    throw new GatewayAuthError(`网关账号或密码未通过验证（${loginResponse.message || loginResponse.code}），请重新运行 gateway-login。`);
  }
  state.token = loginResponse.data.userKey;
  state.boundIdentity = '';
  const tokenCookie = new Cookie({
    key: 'x-yit-token',
    value: state.token,
    domain: new URL(GATEWAY_ORIGIN).hostname,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expires: new Date(Date.now() + 2 * 60 * 60 * 1000),
  });
  await session.jar.setCookie(tokenCookie, GATEWAY_ORIGIN);
  const profile = await apiRequest(session, state, '/api/user/profile', { params: { token: state.token } });
  if (profile.code !== 200) throw new GatewayAuthError();
  state.config = { tenantId: config.tenantId };
  await saveSession(session, state);
  if (saveCredentials) {
    await writeJson(credentialsPath(), { username, password });
  }
  return {
    authenticated: true,
    sessionFile: sessionPath(),
    credentialsSaved: saveCredentials,
    cookieCount: state.cookies.length,
  };
}

export async function loginGateway({ username, password, saveCredentials = true } = {}) {
  if (!username || !password) {
    const saved = await storedCredentials();
    username ||= saved.username;
    password ||= saved.password;
  }
  return performLogin(username, password, { saveCredentials });
}

let gatewayQueue = Promise.resolve();

function serializeGateway(operation) {
  const result = gatewayQueue.then(operation, operation);
  gatewayQueue = result.then(() => {}, () => {});
  return result;
}

async function withGateway(operation) {
  return serializeGateway(async () => {
    let state = await readJson(sessionPath());
    let session;
    if (state?.privateJwk && state?.token) {
      session = await createGatewaySession(state);
    } else {
      const credentials = await storedCredentials();
      const result = await performLogin(credentials.username, credentials.password);
      state = await readJson(sessionPath());
      session = await createGatewaySession(state);
      if (!result.authenticated) throw new GatewayAuthError();
    }
    try {
      const result = await operation({ session, state, reauthenticated: false });
      await saveSession(session, state);
      return result;
    } catch (error) {
      if (!error.gatewayAuth) throw error;
      const credentials = await storedCredentials();
      await performLogin(credentials.username, credentials.password);
      state = await readJson(sessionPath());
      session = await createGatewaySession(state);
      const result = await operation({ session, state, reauthenticated: true });
      await saveSession(session, state);
      return result;
    }
  });
}

export async function gatewayAuthStatus() {
  try {
    return await withGateway(async ({ session, state }) => {
      await apiRequest(session, state, '/api/user/profile', { params: { token: state.token } });
      const storageState = await session.toStorageState();
      return {
        authenticated: true,
        authState: 'authenticated',
        cookieCount: storageState.cookies.length,
        transport: 'http',
        automaticReauthentication: true,
      };
    });
  } catch (error) {
    if (error?.gatewayAuth) {
      return {
        authenticated: false,
        authState: 'session_expired',
        message: error.message,
        transport: 'http',
        automaticReauthentication: false,
      };
    }
    if (error?.name === 'GatewayResponseError') {
      return {
        authenticated: false,
        authState: error.authState || 'unexpected_response',
        message: error.message,
        transport: 'http',
        automaticReauthentication: false,
      };
    }
    if (error?.name === 'HttpRequestError') {
      return {
        authenticated: false,
        authState: 'network_error',
        message: error.message,
        transport: 'http',
        automaticReauthentication: false,
      };
    }
    throw error;
  }
}

export function normalizeDatabaseResults(rawData) {
  const search = rawData?.searchAll || rawData || {};
  const results = Array.isArray(search.results) ? search.results : [];
  const databases = results.map((result) => ({
    id: String(result.tableEntityId ?? result.dbId ?? result.id),
    name: result.customName || result.title || result.dbName || '',
    description: result.desc || result.description || '',
    services: (result.tenantServiceList || []).map((service) => ({
      id: String(service.id),
      name: service.serviceName || '',
      url: service.serviceUrl || '',
      type: service.serviceType || '',
      proxyType: service.proxyType || '',
      status: service.statusName || '',
    })),
  })).filter((database) => database.id !== 'undefined' && database.name);
  const total = Number(search.total ?? search.totalCount ?? search.recordCount ?? databases.length);
  return { total, databases, truncated: total > databases.length };
}

export async function gatewayListDatabases({ query = '', limit = 100 } = {}) {
  return withGateway(async ({ session, state }) => {
    const response = await apiRequest(session, state, '/api/dbs/navigation/all', {
      method: 'POST',
      data: {
        searchText: query.trim(),
        pageNumber: 1,
        facetsList: [],
        pageSize: String(limit),
        sortOrder: '2',
        searchFacet: '',
        lettersQuery: '',
      },
    });
    const rawData = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
    return normalizeDatabaseResults(rawData);
  });
}

function withoutSensitiveUrl(value, base = GATEWAY_ORIGIN) {
  if (!value) return '';
  try {
    const url = new URL(value, base);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

function normalizeDatabaseDetails(data) {
  return {
    id: String(data.id),
    name: data.customName || data.name,
    nickname: data.nickname || '',
    publisher: data.publisherName || '',
    platform: data.pfName || '',
    description: data.description || data.desc || '',
    services: (data.tenantServiceList || []).map((service) => ({
      id: String(service.id),
      name: service.serviceName || '',
      url: service.serviceUrl || '',
      type: service.serviceType || '',
      proxyType: service.proxyType || '',
      status: service.statusName || '',
    })),
  };
}

async function getDatabaseDetails(session, state, databaseId) {
  if (!/^\d+$/.test(String(databaseId))) throw new Error('databaseId 必须是数字资源列表返回的数字 ID。');
  const response = await apiRequest(session, state, `/api/dbs/${encodeURIComponent(databaseId)}`);
  return normalizeDatabaseDetails(response.data);
}

export async function gatewayDatabaseDetails({ databaseId }) {
  return withGateway(async ({ session, state }) => ({
    database: await getDatabaseDetails(session, state, databaseId),
  }));
}

async function openService(session, state, { databaseId, serviceId, targetUrl = '' }) {
    const database = await getDatabaseDetails(session, state, databaseId);
    const service = serviceId
      ? database.services.find((candidate) => candidate.id === String(serviceId))
      : database.services[0];
    if (!service) throw new Error('该数据库没有可用的访问入口。');
    let serviceTarget;
    try {
      const rawTarget = new URL(service.url, GATEWAY_ORIGIN).searchParams.get('url');
      serviceTarget = new URL(rawTarget);
    } catch {
      throw new Error('该数据库服务入口地址无效。');
    }
    if (!['http:', 'https:'].includes(serviceTarget.protocol) || !isSafeExternalUrl(serviceTarget.href)) {
      throw new Error('该数据库服务入口不是安全的公网 HTTP(S) 地址。');
    }
    let destination = serviceTarget;
    if (targetUrl) {
      try { destination = new URL(targetUrl); } catch { throw new Error('目标地址格式无效。'); }
      if (!['https:', 'http:'].includes(destination.protocol)
        || destination.hostname !== serviceTarget.hostname
        || !isSafeExternalUrl(destination.href)) {
        throw new Error(`目标地址必须属于 ${serviceTarget.hostname}，且使用安全的 HTTP(S) 地址。`);
      }
    }
    const allowedHosts = [...new Set([
      ...TRUSTED_FLOW_HOSTS,
      ...GATEWAY_FLOW_FORM_HOSTS,
      'libyc.nudt.edu.cn',
      destination.hostname.toLowerCase(),
      serviceTarget.hostname.toLowerCase(),
    ])];
    const go = new URL('/go', GATEWAY_ORIGIN);
    go.searchParams.set('url', destination.href);
    const redirects = [];
    const onResponse = async (current, currentUrl) => {
      const record = {
        url: withoutSensitiveUrl(currentUrl),
        status: current.status,
        location: withoutSensitiveUrl(current.headers.get('location') || '', currentUrl),
      };
      redirects.push(record);
      if (process.env.NUDT_GATEWAY_DEBUG) console.error(JSON.stringify(record));
    };
    const htmlHeaders = { Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8' };
    const requestPolicy = {
      allowedHosts,
      requireSafeExternal: true,
      upgradeHttps: ['login.openathens.net', 'ieeexplore.ieee.org'],
    };
    let response = await session.request(go, { headers: htmlHeaders, onResponse, ...requestPolicy });
    let contentType = response.headers.get('content-type') || '';
    let text = contentType.includes('html') || contentType.includes('text/plain') ? await response.text() : '';
    let $ = text ? cheerio.load(text) : null;
    const relayDestination = $ ? $('#destination').attr('value') : '';
    if (new URL(response.url).origin === GATEWAY_ORIGIN && relayDestination) {
      let relayUrl;
      try { relayUrl = new URL(relayDestination); } catch { throw new Error('网关返回的跳转地址无效。'); }
      validateRequestUrl(relayUrl, { allowedHosts, requireSafeExternal: true });
      const fallback = await session.request(`${GATEWAY_ORIGIN}/yit_static/getSWFCookie`, {
        headers: { Accept: '*/*', Referer: go.href },
        onResponse,
        allowedOrigins: [GATEWAY_ORIGIN],
        requireSafeExternal: true,
      });
      await fallback.text();
      if (!fallback.ok) throw new Error(`网关无 Service Worker 回退失败（HTTP ${fallback.status}）。`);
      response = await session.request(relayUrl, {
        headers: { ...htmlHeaders, Referer: go.href },
        onResponse,
        ...requestPolicy,
      });
      contentType = response.headers.get('content-type') || '';
      text = contentType.includes('html') || contentType.includes('text/plain') ? await response.text() : '';
      $ = text ? cheerio.load(text) : null;
    }
    for (let formCount = 0; formCount < 4 && $; formCount += 1) {
      const submission = findHiddenFormSubmission($, response.url, {
        trustedHosts: GATEWAY_FLOW_FORM_HOSTS,
        requireHttps: true,
        allowedKinds: ['auth', 'download'],
      });
      if (!submission) break;
      if (process.env.NUDT_GATEWAY_DEBUG) {
        console.error(JSON.stringify({
          formAction: displayUrl(submission.url),
          method: submission.method,
          kind: submission.kind,
          inputNames: submission.inputNames,
        }));
      }
      const headers = { ...htmlHeaders, Referer: response.url };
      if (submission.method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
      response = await session.request(submission.url, {
        method: submission.method,
        body: submission.body,
        headers,
        onResponse,
        allowedHosts,
        requireSafeExternal: true,
        upgradeHttps: ['login.openathens.net', 'ieeexplore.ieee.org'],
        retry: submission.method === 'POST' ? false : undefined,
      });
      contentType = response.headers.get('content-type') || '';
      text = contentType.includes('html') || contentType.includes('text/plain') ? await response.text() : '';
      $ = text ? cheerio.load(text) : null;
    }

    const classification = classifyGatewayAccessState({
      status: response.status,
      ok: response.ok,
      html: text,
      finalUrl: response.url,
      contentType,
    });
    if (!text) await response.body?.cancel().catch(() => {});
    return {
      database: { id: database.id, name: database.name },
      service: { id: service.id, name: service.name },
      finalUrl: withoutSensitiveUrl(response.url),
      status: response.status,
      contentType,
      title: $ ? $('title').first().text().trim() : '',
      redirects,
      authenticated: classification.authState === 'authenticated',
      authState: classification.authState,
      ...(classification.message ? { message: classification.message } : {}),
    };
}

async function openServiceWithRetry(session, state, options) {
  return retryTransient(() => openService(session, state, options), { attempts: 2, baseDelayMs: 500, maxDelayMs: 1000 });
}

export function classifyGatewayAccessState({ status = 200, ok = status >= 200 && status < 300, html = '', finalUrl = '', contentType = '' } = {}) {
  let final;
  try {
    final = new URL(finalUrl || GATEWAY_ORIGIN);
  } catch {
    return { authState: 'unexpected_response', authenticated: false, message: '目标站点返回的地址无法解析。' };
  }
  const path = final.pathname.toLowerCase();
  const text = String(html || '');
  const title = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
  const challenge = pageLooksLikeChallenge(text, final.href, status)
    || /openathens\s*\/\s*please wait/i.test(title);
  if (challenge) {
    return {
      authState: 'verification_required',
      authenticated: false,
      message: '数字资源网关或目标站点要求人机验证；请使用 human_verify 打开入口页，由用户本人完成验证，程序不会自动绕过。',
    };
  }
  if (status === 401) {
    return { authState: 'session_expired', authenticated: false, message: '数字资源网关会话已失效或尚未完成登录。' };
  }
  if (status === 403) {
    return { authState: 'access_denied', authenticated: false, message: '目标站点拒绝访问（HTTP 403），可能无该资源访问权限。' };
  }
  if (status >= 400) {
    return { authState: 'unexpected_response', authenticated: false, message: `目标站点返回了非预期状态 HTTP ${status}。` };
  }
  const gatewayLoginPath = final.origin === GATEWAY_ORIGIN
    && /(?:^|\/)(?:gologin|login|signin|sign-in|sso)(?:\/|$)/i.test(path);
  const passwordPage = /<input[^>]+type\s*=\s*["']password["']/i.test(text);
  const loginPath = /(?:^|\/)(?:gologin|login|signin|sign-in|openathens|auth|sso)(?:\/|$)/i.test(path);
  if (gatewayLoginPath) {
    return { authState: 'session_expired', authenticated: false, message: '数字资源网关入口返回了登录页，会话可能已失效。' };
  }
  if (passwordPage || (loginPath && hostMatches(final.hostname, [...TRUSTED_FLOW_HOSTS, 'libyc.nudt.edu.cn']))) {
    return { authState: 'session_expired', authenticated: false, message: '目标站点返回了登录页，可能需要重新完成网关认证。' };
  }
  if (/access denied|not entitled|not authorized|无权限|没有权限|权限不足|不在订购范围|not subscribed|purchase this article/i.test(title)) {
    return { authState: 'access_denied', authenticated: false, message: '目标站点提示无访问权限。' };
  }
  if (!ok) {
    return { authState: 'unexpected_response', authenticated: false, message: '目标站点未返回成功响应。' };
  }
  return { authState: 'authenticated', authenticated: true };
}

async function hasIeeeCookies(session) {
  const cookies = await session.jar.getCookies('https://ieeexplore.ieee.org/');
  const names = new Set(cookies.map((cookie) => cookie.key));
  return ['JSESSIONID', 'ERIGHTS', 'xpluserinfo', 'WLSESSION'].some((name) => names.has(name));
}

async function ensureIeeeSession(session, state, { force = false } = {}) {
  const cachedAt = Number(state.ieeeAuthenticatedAt || 0);
  const fresh = !force && cachedAt > 0 && Date.now() - cachedAt < IEEE_SESSION_TTL_MS && await hasIeeeCookies(session);
  if (fresh) return { reused: true, authState: 'authenticated' };
  const result = await runStage('open_service', () => openServiceWithRetry(session, state, { databaseId: '9959' }));
  if (result.authState === 'authenticated' && result.authenticated) {
    state.ieeeAuthenticatedAt = Date.now();
    return { reused: false, authState: 'authenticated' };
  }
  if (result.authState === 'session_expired') {
    throw new GatewayAuthError(result.message || '数字资源网关入口会话已失效，正在尝试重新认证。');
  }
  const authState = result.authState || 'unexpected_response';
  throw gatewayStateError(result.message || `数字资源网关入口状态异常：${authState}。`, authState);
}

function cleanIeeeText(value) {
  return String(value || '').replace(/\[::|::\]/g, '').trim();
}

export function normalizeIeeeSearchPayload(payload, query) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('IEEE 检索未返回预期结果，可能需要人工验证或重新认证；可直接重试。');
  }
  const hasRecords = Array.isArray(payload.records);
  const hasTotal = payload.totalRecords !== undefined && payload.totalRecords !== null
    && Number.isFinite(Number(payload.totalRecords));
  const totalRecords = hasTotal ? Number(payload.totalRecords) : NaN;
  if (totalRecords === 0 || (hasRecords && payload.records.length === 0 && !hasTotal)) {
    return { query, total: 0, results: [] };
  }
  if (!hasRecords) {
    throw new Error(Number.isFinite(totalRecords) && totalRecords > 0
      ? `IEEE 检索返回 totalRecords=${totalRecords} 但缺少 records，可能需要人工验证或重新认证；可直接重试。`
      : 'IEEE 检索未返回预期结果，可能需要人工验证或重新认证；可直接重试。');
  }
  return {
    query,
    total: hasTotal ? totalRecords : payload.records.length,
    results: payload.records.map((record) => ({
      documentId: String(record.articleNumber || ''),
      title: cleanIeeeText(record.articleTitle || record.title),
      authors: (record.authors || []).map((author) => author.name || author.normalizedName).filter(Boolean),
      publication: cleanIeeeText(record.publicationTitle),
      year: record.publicationYear || '',
      doi: cleanIeeeText(record.doi),
      abstract: cleanIeeeText(record.abstract),
      documentUrl: record.articleNumber ? `https://ieeexplore.ieee.org/document/${record.articleNumber}` : '',
    })),
  };
}

function classifyIeeeSearchResponse({ response, text, contentType, payload }) {
  if (response.status === 401) {
    return { authState: 'session_expired', message: 'IEEE 检索会话已失效（HTTP 401）。' };
  }
  if (response.status === 403) {
    return { authState: 'access_denied', message: 'IEEE 检索拒绝访问（HTTP 403）。' };
  }
  if (payload && typeof payload === 'object') {
    return { authState: 'authenticated', message: '' };
  }
  const html = /text\/html|application\/xhtml/i.test(contentType) || /<html|<body/i.test(text) ? text : '';
  if (html) {
    return classifyGatewayAccessState({
      status: response.status,
      ok: response.ok,
      html,
      finalUrl: response.url || 'https://ieeexplore.ieee.org/rest/search',
      contentType,
    });
  }
  return { authState: 'unexpected_response', message: `IEEE 检索返回了非预期响应（HTTP ${response.status}）。` };
}

export async function gatewaySearchIeee({ query, limit = 10 }) {
  if (!query?.trim()) throw new Error('IEEE 检索词不能为空。');
  const trimmedQuery = query.trim();
  const pageSize = Math.min(25, Math.max(1, Number(limit) || 10));
  return withGateway(async ({ session, state }) => {
    await ensureIeeeSession(session, state);
    const performSearch = async () => {
      const searchPage = `https://ieeexplore.ieee.org/search/searchresult.jsp?queryText=${encodeURIComponent(trimmedQuery)}`;
      const cookies = await session.jar.getCookies('https://ieeexplore.ieee.org/');
      const xsrf = cookies.find((cookie) => cookie.key.toLowerCase() === 'xsrf-token')?.value;
      const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Origin: 'https://ieeexplore.ieee.org',
        Referer: searchPage,
      };
      if (xsrf) headers['X-XSRF-TOKEN'] = xsrf;
      const response = await runStage('ieee_search', () => session.request('https://ieeexplore.ieee.org/rest/search', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          newsearch: true,
          queryText: trimmedQuery,
          highlight: true,
          returnFacets: ['ALL'],
          returnType: 'SEARCH',
          matchPubs: true,
          rowsPerPage: pageSize,
          pageNumber: 1,
        }),
        allowedHosts: IEEE_ALLOWED_HOSTS,
        requireSafeExternal: true,
        maxRedirects: 3,
      }));
      if (process.env.NUDT_GATEWAY_DEBUG) {
        console.error(JSON.stringify({ ieeeSearchStatus: response.status, contentType: response.headers.get('content-type') }));
      }
      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch {}
      return { response, contentType, payload, text };
    };

    let result = await performSearch();
    let classification = classifyIeeeSearchResponse(result);
    if (classification.authState === 'session_expired') {
      await result.response.body?.cancel().catch(() => {});
      await ensureIeeeSession(session, state, { force: true });
      result = await performSearch();
      classification = classifyIeeeSearchResponse(result);
    }
    if (classification.authState !== 'authenticated') {
      throw gatewayStateError(classification.message || 'IEEE 检索状态异常。', classification.authState);
    }
    if (!result.response.ok) {
      throw gatewayStateError(`IEEE 检索失败（HTTP ${result.response.status}），可能需要人工验证。`, 'unexpected_response');
    }
    const payload = result.payload;
    if (!payload || typeof payload !== 'object') {
      throw gatewayStateError('IEEE 检索未返回预期结果，可能需要人工验证。', 'unexpected_response');
    }
    return normalizeIeeeSearchPayload(payload, query);
  });
}

export async function gatewayDownloadIeee({ documentId, filename, directory }) {
  const id = String(documentId || '');
  if (!/^\d{4,12}$/.test(id)) throw new Error('documentId 必须是 IEEE 检索结果中的数字 articleNumber。');
  const documentUrl = `https://ieeexplore.ieee.org/document/${id}`;
  const targetDirectory = downloadDirectory(directory);
  return withGateway(async ({ session, state }) => {
    await ensureIeeeSession(session, state);
    let reauthRetried = false;
    const ieeePolicy = {
      allowedHosts: IEEE_ALLOWED_HOSTS,
      requireSafeExternal: true,
      upgradeHttps: ['ieeexplore.ieee.org'],
    };
    const articleHeaders = {
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      Referer: 'https://ieeexplore.ieee.org/Xplore/home.jsp',
    };
    const fetchArticle = () => runStage('article_page', () => session.request(documentUrl, {
      headers: articleHeaders,
      ...ieeePolicy,
    }));
    const articleState = (response, html) => {
      const url = response.url || documentUrl;
      if (response.status === 401) return 'session_expired';
      return classifyGatewayAccessState({
        status: response.status,
        ok: response.ok,
        html,
        finalUrl: url,
        contentType: response.headers.get('content-type') || '',
      }).authState;
    };
    const manualResult = (fields) => presentDownloadResult({
      status: 'manual_action_required',
      documentId: id,
      documentUrl,
      ...fields,
    });
    let articleResponse = await fetchArticle();
    let articleContentType = articleResponse.headers.get('content-type') || '';
    let articleHtml = '';
    if (/text\/html|application\/xhtml/i.test(articleContentType)) {
      articleHtml = await runStage('article_page', () => articleResponse.text());
    } else {
      await articleResponse.body?.cancel().catch(() => {});
    }
    let articleStateValue = articleState(articleResponse, articleHtml);
    if (articleStateValue === 'session_expired' && !reauthRetried) {
      await ensureIeeeSession(session, state, { force: true });
      reauthRetried = true;
      articleResponse = await fetchArticle();
      articleContentType = articleResponse.headers.get('content-type') || '';
      articleHtml = '';
      if (/text\/html|application\/xhtml/i.test(articleContentType)) {
        articleHtml = await runStage('article_page', () => articleResponse.text());
      } else {
        await articleResponse.body?.cancel().catch(() => {});
      }
      articleStateValue = articleState(articleResponse, articleHtml);
    }
    if (articleStateValue === 'verification_required') {
      return manualResult({
        reason: 'verification_required',
        documentUrl,
        landingUrl: documentUrl,
        verificationUrl: documentUrl,
        verificationTool: 'human_verify',
        httpStatus: articleResponse.status,
        message: 'IEEE 文献页要求人机验证。可调用 human_verify 打开本地验证小窗（可传 verificationId），由用户本人完成后重试；程序不会自动解题或绕过验证。',
      });
    }
    if (articleStateValue === 'session_expired') {
      return manualResult({
        reason: 'login_required',
        documentUrl,
        landingUrl: documentUrl,
        httpStatus: articleResponse.status,
        authState: 'session_expired',
        message: 'IEEE 文献页需要重新登录或机构认证，网关自动重新认证后仍未完成；请检查网关账号或通过 human_verify 在本地窗口完成登录。',
      });
    }
    if (articleStateValue === 'access_denied') {
      return manualResult({
        reason: 'login_required',
        documentUrl,
        landingUrl: documentUrl,
        httpStatus: articleResponse.status,
        authState: 'access_denied',
        message: 'IEEE 文献页提示无访问权限，当前账号可能未订购该文献。',
      });
    }
    if (!articleResponse.ok || !/text\/html|application\/xhtml/i.test(articleContentType)) {
      return manualResult({
        reason: articleResponse.status === 403 ? 'login_required' : 'http_error',
        documentUrl,
        httpStatus: articleResponse.status,
        authState: articleStateValue,
        message: `IEEE 文献页访问失败（HTTP ${articleResponse.status}），请检查文献 ID、数据库权限或页面人工验证。`,
      });
    }
    const $article = cheerio.load(articleHtml);
    let title = $article('meta[name="citation_title"]').attr('content')
      || cleanIeeeText($article('h1').first().text())
      || `IEEE-${id}`;

    const checkIeeeHtml = (html, response) => classifyGatewayAccessState({
      status: response.status,
      ok: response.ok,
      html,
      finalUrl: response.url || documentUrl,
      contentType: response.headers.get('content-type') || '',
    }).authState;
    const fetchStamp = () => runStage('pdf_resolution', () => session.request(
      `https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=${id}`,
      {
        headers: { Accept: 'application/pdf,text/html;q=0.9,*/*;q=0.8', Referer: documentUrl },
        ...ieeePolicy,
      },
    ));
    let response = await fetchStamp();
    if (response.status === 401 && !reauthRetried) {
      await response.body?.cancel().catch(() => {});
      await ensureIeeeSession(session, state, { force: true });
      reauthRetried = true;
      response = await fetchStamp();
    }
    let contentType = response.headers.get('content-type') || '';

    for (let step = 0; step < 3 && /text\/html|application\/xhtml/i.test(contentType); step += 1) {
      const html = await response.text();
      const stateValue = checkIeeeHtml(html, response);
      if (stateValue === 'verification_required') {
        return manualResult({
          reason: 'verification_required',
          title,
          documentUrl,
          landingUrl: documentUrl,
          verificationUrl: documentUrl,
          verificationTool: 'human_verify',
          httpStatus: response.status,
          message: 'IEEE 全文站点要求人机验证。可调用 human_verify（可传 verificationId）打开本地验证小窗，由用户本人完成后重试；程序不会自动求解或绕过验证。',
        });
      }
      if (stateValue === 'session_expired' && !reauthRetried) {
        await ensureIeeeSession(session, state, { force: true });
        reauthRetried = true;
        response = await fetchStamp();
        contentType = response.headers.get('content-type') || '';
        continue;
      }
      if (stateValue === 'session_expired' || stateValue === 'access_denied') {
        return manualResult({
          reason: 'login_required',
          title,
          documentUrl,
          landingUrl: documentUrl,
          httpStatus: response.status,
          authState: stateValue,
          message: stateValue === 'access_denied'
            ? 'IEEE 全文站点提示无访问权限。'
            : 'IEEE 全文站点需要登录或机构认证，自动重新认证后仍未完成。',
        });
      }
      const $ = cheerio.load(html);
      let target = $('iframe[src], embed[src], object[data]').first().attr('src')
        || $('object[data]').first().attr('data')
        || $('meta[name="citation_pdf_url"]').attr('content');
      if (!target) target = $('a[href]').filter((_, link) => /getPDF\.jsp|\.pdf(?:$|\?)/i.test($(link).attr('href') || '')).first().attr('href');
      if (!target) {
        const match = html.match(/["']([^"']*(?:getPDF\.jsp|\.pdf(?:\?|"))[^"']*)["']/i);
        target = match?.[1];
      }
      if (!target) {
        return manualResult({
          reason: /login|openathens|signin/i.test(new URL(response.url || documentUrl).pathname) ? 'login_required' : 'pdf_link_not_found',
          title,
          documentUrl,
          message: 'IEEE 返回了全文网页而非 PDF，可能需要人工验证或该文献不在订购范围内。',
        });
      }
      const url = new URL(target, response.url || documentUrl);
      if (url.protocol !== 'https:' || url.hostname !== 'ieeexplore.ieee.org') {
        throw new Error('IEEE 全文页返回了不受信任的文件地址。');
      }
      response = await runStage('pdf_download', () => session.request(url, {
        headers: { Accept: 'application/pdf,*/*;q=0.8', Referer: response.url || documentUrl },
        ...ieeePolicy,
      }));
      contentType = response.headers.get('content-type') || '';
    }

    if (!response.ok) {
      return manualResult({
        reason: [401, 403].includes(response.status) ? 'login_required' : 'http_error',
        title,
        documentUrl,
        httpStatus: response.status,
        message: `IEEE 全文请求返回 HTTP ${response.status}，请检查权限或人工验证。`,
      });
    }
    const suggestedHeader = contentDispositionFilename(response.headers.get('content-disposition'));
    const suggested = suggestedHeader || `${title}.pdf`;
    if (title === `IEEE-${id}` && suggestedHeader) {
      title = suggested.replace(/\.pdf$/i, '').replace(/_/g, ' ');
    }
    let saved;
    try {
      saved = await runStage('pdf_download', () => savePdfResponse(response, {
        directory: targetDirectory,
        suggestedName: suggested,
        filename,
      }));
    } catch (error) {
      if (error?.name === 'CancelledError' || error?.category === 'cancelled') throw error;
      if (error?.name === 'TimeoutError' && error?.retryable === false) throw error;
      if (error?.code === 'FILE_TOO_LARGE' || error?.category === 'timeout') {
        return manualResult({
          reason: 'not_pdf',
          title,
          documentUrl,
          message: `IEEE 全文下载未保存：${error.message}`,
        });
      }
      throw error;
    }
    if (saved.status !== 'saved') {
      return manualResult({
        reason: 'not_pdf',
        title,
        documentUrl,
        fileError: saved.reason,
        ...(saved.bytes !== undefined ? { bytes: saved.bytes } : {}),
        message: saved.message || 'IEEE 未返回有效 PDF，未保存文件。',
      });
    }
    return {
      status: 'downloaded',
      source: 'IEEE Xplore',
      documentId: id,
      title,
      path: saved.path,
      bytes: saved.bytes,
      fileType: 'application/pdf',
    };
  });
}

export async function gatewayOpenService(options) {
  try {
    return await withGateway(async ({ session, state, reauthenticated }) => {
      const result = await openServiceWithRetry(session, state, options);
      if (String(options.databaseId) === '9959') {
        if (result.authenticated) state.ieeeAuthenticatedAt = Date.now();
        else delete state.ieeeAuthenticatedAt;
      }
      if (result.authState === 'session_expired' && !reauthenticated) {
        throw new GatewayAuthError(result.message || '数字资源网关入口返回了登录页，正在尝试重新认证。');
      }
      return result;
    });
  } catch (error) {
    if (error?.gatewayAuth) {
      return { authenticated: false, authState: 'session_expired', message: error.message, transport: 'http' };
    }
    if (error?.name === 'HttpRequestError') {
      return { authenticated: false, authState: 'network_error', message: error.message, transport: 'http' };
    }
    throw error;
  }
}

export function gatewayFilePaths() {
  return { sessionFile: sessionPath(), credentialsFile: credentialsPath() };
}

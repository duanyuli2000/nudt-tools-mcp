import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DISCOVERY_ORIGIN, GATEWAY_ORIGIN, LIBRARY_HOME, dataDirectory, downloadDirectory, sessionFile } from './config.js';
import { proxyDispatcherFor } from './proxy.js';
import {
  DEFAULT_BATCH_FIELDS,
  extractDetailMetadata,
  normalizeDoi,
  normalizeDoiForMatch,
  normalizeTitle,
  projectMetadata,
  resolveMetadataFields,
} from './metadata.js';
import {
  hostMatches,
  isSafeExternalUrl,
  scrubCrossOriginHeaders,
  validateRequestUrl,
  TRUSTED_FLOW_HOSTS,
  SUBSCRIPTION_PUBLISHER_HOSTS,
} from './http-policy.js';
import { findHiddenFormSubmission } from './forms.js';
import {
  authorsCompatibility,
  crossrefWorkMetadata,
  matchLiteratureIdentity,
  openAlexWorkMetadata,
  selectStrictCandidate,
} from './matching.js';
import {
  contentDispositionFilename,
  MAX_DOWNLOAD_BYTES,
  sanitizeFilename,
  savePdfResponse,
  unusedDestination,
} from './download.js';
import {
  CancelledError,
  classifyError,
  currentDeadline,
  currentSignal,
  currentSingleAttempt,
  abortableDelay as delay,
  reportProgress,
  throwIfCancelled,
  withItemBudget,
} from './batch-context.js';
import {
  displayUrl,
  presentDownloadResult,
  sanitizeFullTextLinks,
  sanitizeSearchPayload,
  sanitizeTextUrls,
} from './sanitize.js';

export { normalizeTitle } from './metadata.js';
export { sanitizeFilename, unusedDestination, contentDispositionFilename } from './download.js';

const DETAIL_PATH = /^\/detail_[a-zA-Z0-9]+$/;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const MAX_HTML_FLOW_HOPS = 16;
const DEFAULT_HTTP_ATTEMPTS = 5;
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPROTO', 'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
]);
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const UPGRADE_HTTPS_HOSTS = [
  'login.openathens.net', 'go.openathens.net', 'ieeexplore.ieee.org',
  'www.sciencedirect.com', 'auth.elsevier.com', 'idp.nudt.edu.cn',
];
const AUTH_PAGE_HOSTS = [
  'login.openathens.net', 'go.openathens.net', 'auth.elsevier.com',
  'libyc.nudt.edu.cn', 'idp.nudt.edu.cn',
];
const MANUAL_REASON_PRIORITY = {
  verification_required: 4,
  login_required: 3,
  http_error: 2,
  network_error: 2,
  file_too_large: 2,
  not_pdf: 1,
  pdf_link_not_found: 1,
  source_link_invalid: 1,
  callback_unresolved: 1,
};

export class AuthenticationError extends Error {
  constructor(message = '图书馆登录状态不可用，请运行 nudt-tools-mcp login 重新登录。') {
    super(message);
    this.name = 'AuthenticationError';
    this.category = 'auth';
    this.retryable = false;
  }
}

export class DetailParseError extends Error {
  constructor(message = '未解析到文献详情；请检查 detailPath 或重新登录。') {
    super(message);
    this.name = 'DetailParseError';
    this.category = 'parse';
    this.retryable = true;
  }
}

export class HttpRequestError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'HttpRequestError';
    this.category = details.category || 'network';
    Object.assign(this, details);
  }
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '0s';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(0, Math.round(ms))}ms`;
}

function networkErrorCode(error) {
  return error?.cause?.code || error?.code || error?.cause?.cause?.code || null;
}

export function isRetryableError(error) {
  if (!error) return false;
  if (error.retryable !== undefined) return Boolean(error.retryable);
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const code = networkErrorCode(error);
  if (code) return TRANSIENT_CODES.has(code);
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

export async function retryTransient(operation, { attempts = 3, baseDelayMs = 500, maxDelayMs = 4000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryableError(error) || attempt === attempts) throw error;
      const wait = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
      await delay(wait);
    }
  }
  throw lastError;
}

export async function runStage(stage, operation) {
  const startedAt = Date.now();
  try {
    return await operation();
  } catch (error) {
    if (error?.gatewayAuth) throw error;
    const elapsedMs = Date.now() - startedAt;
    const detail = error?.message || String(error);
    const wrapped = new Error(`阶段「${stage}」失败（耗时 ${formatDuration(elapsedMs)}）：${detail}`);
    wrapped.name = error?.name || 'Error';
    wrapped.stage = stage;
    wrapped.elapsedMs = elapsedMs;
    wrapped.retryable = Boolean(error?.retryable ?? isRetryableError(error));
    wrapped.category = error?.category;
    wrapped.host = error?.host;
    wrapped.code = error?.code;
    wrapped.status = error?.status;
    wrapped.cause = error;
    throw wrapped;
  }
}

export function validateDetailPath(value) {
  if (typeof value !== 'string' || !DETAIL_PATH.test(value)) {
    throw new Error('detailPath 必须是检索结果返回的 /detail_... 路径。');
  }
  return value;
}

const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();

async function readSession() {
  try {
    const state = JSON.parse(await readFile(sessionFile(), 'utf8'));
    if (!Array.isArray(state.cookies)) throw new Error('invalid session');
    return state;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`无法读取登录会话 ${sessionFile()}：${error.message}`);
  }
}

async function writeSession(state) {
  const destination = sessionFile();
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await rename(temporary, destination);
  await chmod(destination, 0o600);
}

export function normalizeCookieRecord(cookie) {
  if (!cookie || typeof cookie.name !== 'string' || !cookie.name.trim()) return null;
  if (typeof cookie.domain !== 'string' || !cookie.domain.trim()) return null;
  if (typeof cookie.value !== 'string') return null;
  const domain = cookie.domain.trim().toLowerCase().replace(/^\.+/, '');
  if (!domain) return null;
  const expiresRaw = Number(cookie.expires);
  const expires = Number.isFinite(expiresRaw) && expiresRaw > 0 ? expiresRaw : -1;
  return {
    name: cookie.name,
    value: cookie.value,
    domain,
    path: cookie.path || '/',
    expires,
    hostOnly: cookie.hostOnly === undefined ? false : Boolean(cookie.hostOnly),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: ['Strict', 'None', 'Lax'].includes(cookie.sameSite) ? cookie.sameSite : 'Lax',
  };
}

export function cookieIdentity(cookie) {
  const normalized = normalizeCookieRecord(cookie);
  if (!normalized) return null;
  return `${normalized.hostOnly ? '' : '.'}${normalized.domain}|${normalized.path}|${normalized.name}`;
}

function cookieChanged(previous, next) {
  return previous.value !== next.value
    || Number(previous.expires) !== Number(next.expires)
    || Boolean(previous.hostOnly) !== Boolean(next.hostOnly);
}

export function mergeCookieLists(existing = [], incoming = [], { removeKeys = [] } = {}) {
  const remove = new Set(removeKeys);
  const map = new Map();
  for (const cookie of existing) {
    const normalized = normalizeCookieRecord(cookie);
    if (!normalized) continue;
    const key = cookieIdentity(normalized);
    if (remove.has(key)) continue;
    map.set(key, normalized);
  }
  let updated = 0;
  for (const cookie of incoming) {
    const normalized = normalizeCookieRecord(cookie);
    if (!normalized) continue;
    const key = cookieIdentity(normalized);
    const previous = map.get(key);
    if (!previous || cookieChanged(previous, normalized)) updated += 1;
    map.set(key, normalized);
  }
  return { cookies: [...map.values()], updated, removed: remove.size };
}

export async function mergeLibraryVerificationCookies(incomingCookies, { userAgent, removeKeys = [] } = {}) {
  return serialize(async () => {
    const state = await readSession();
    if (!state) return { updated: 0, removed: 0, skipped: true };
    const merged = mergeCookieLists(state.cookies || [], incomingCookies || [], { removeKeys });
    const next = { ...state, cookies: merged.cookies };
    if (userAgent) next.userAgent = userAgent;
    await writeSession(next);
    return { updated: merged.updated, removed: merged.removed, skipped: false };
  });
}

export class HttpSession {
  constructor(storageState, options = {}) {
    this.storageState = storageState;
    this.userAgent = storageState.userAgent || process.env.NUDT_MCP_USER_AGENT || DEFAULT_USER_AGENT;
    this.dispatcher = options.dispatcher;
    this.dispatcherFor = options.dispatcherFor;
    this.policy = options.policy || null;
    this.jar = new CookieJar();
  }

  async initialize() {
    for (const cookie of this.storageState.cookies || []) {
      const normalized = normalizeCookieRecord(cookie);
      if (!normalized) continue;
      const host = normalized.domain;
      const parts = [
        `${normalized.name}=${normalized.value}`,
        ...(normalized.hostOnly ? [] : [`Domain=.${host}`]),
        `Path=${normalized.path}`,
      ];
      if (normalized.expires > 0) parts.push(`Expires=${new Date(normalized.expires * 1000).toUTCString()}`);
      if (normalized.secure) parts.push('Secure');
      if (normalized.httpOnly) parts.push('HttpOnly');
      if (normalized.sameSite) parts.push(`SameSite=${normalized.sameSite}`);
      const scheme = normalized.secure ? 'https' : 'http';
      await this.jar.setCookie(parts.join('; '), `${scheme}://${host}/`).catch((error) => {
        flowDebug('cookie-init-rejected', normalized.name, error?.message || 'parse error');
      });
    }
    return this;
  }

  async userId() {
    const cookies = await this.jar.getCookies(DISCOVERY_ORIGIN);
    return cookies.find((cookie) => cookie.key === '_uid')?.value;
  }

  async request(input, options = {}) {
    const startedAt = Date.now();
    let url = new URL(input, DISCOVERY_ORIGIN);
    const upgrade = () => {
      if (url.protocol === 'http:' && options.upgradeHttps?.includes(url.hostname)) url.protocol = 'https:';
    };
    upgrade();
    validateRequestUrl(url, options, this.policy);
    let method = String(options.method || 'GET').toUpperCase();
    let body = options.body;
    const idempotent = ['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(method) || options.retry === true;
    let maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULT_HTTP_ATTEMPTS);
    if (currentSingleAttempt()) maxAttempts = 1;
    if (options.retry === false || !idempotent) maxAttempts = 1;
    const baseDelayMs = Math.max(1, Number(options.retryDelayMs) || 1000);
    const maxRedirects = Math.max(0, Number.isFinite(Number(options.maxRedirects)) ? Number(options.maxRedirects) : 12);
    const baseHeaders = new Headers(options.headers);
    if (!baseHeaders.has('user-agent')) baseHeaders.set('user-agent', this.userAgent);
    if (!baseHeaders.has('accept')) baseHeaders.set('accept', 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8');
    if (!baseHeaders.has('accept-language')) baseHeaders.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
    baseHeaders.delete('host');
    baseHeaders.delete('content-length');

    for (let redirectCount = 0; ; redirectCount += 1) {
      if (redirectCount > maxRedirects) throw new Error('HTTP 重定向次数过多。');
      validateRequestUrl(url, options, this.policy);
      const headers = new Headers(baseHeaders);
      const cookie = await this.jar.getCookieString(url);
      if (cookie) headers.set('cookie', cookie);

      let response;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const attemptStartedAt = Date.now();
        const cancellation = currentSignal();
        throwIfCancelled(cancellation);
        const deadline = currentDeadline();
        if (deadline && Date.now() >= deadline) {
          const error = new Error('本批次的单次处理时间预算已用尽。');
          error.name = 'TimeoutError';
          error.category = 'timeout';
          error.retryable = false;
          throw error;
        }
        let timeout = Number(options.timeout || process.env.NUDT_MCP_HTTP_TIMEOUT_MS) || 45_000;
        if (deadline) timeout = Math.max(1, Math.min(timeout, deadline - Date.now()));
        const timeoutSignal = AbortSignal.timeout(timeout);
        const signals = [timeoutSignal];
        if (options.signal) signals.push(options.signal);
        if (cancellation) signals.push(cancellation);
        const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
        try {
          response = await fetch(url, {
            method,
            body,
            headers,
            redirect: 'manual',
            dispatcher: options.dispatcher ?? this.dispatcherFor?.(url) ?? this.dispatcher,
            signal,
          });
        } catch (error) {
          if ((cancellation && cancellation.aborted) || options.signal?.aborted) {
            const cancelled = new Error('操作已取消。');
            cancelled.name = 'CancelledError';
            cancelled.category = 'cancelled';
            cancelled.retryable = false;
            throw cancelled;
          }
          if (deadline && Date.now() >= deadline) {
            const budgetError = new Error('本批次的单次处理时间预算已用尽。');
            budgetError.name = 'TimeoutError';
            budgetError.category = 'timeout';
            budgetError.retryable = false;
            throw budgetError;
          }
          const code = error?.name === 'TimeoutError' ? 'TIMEOUT' : (networkErrorCode(error) || error?.name || 'NETWORK_ERROR');
          const retryable = isRetryableError(error);
          if (retryable && attempt < maxAttempts) {
            const wait = Math.min(8000, baseDelayMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 150);
            await delay(wait);
            continue;
          }
          const display = `${url.origin}${url.pathname}`;
          const host = url.host;
          const elapsedMs = Date.now() - startedAt;
          const reason = code === 'TIMEOUT' ? `超时（${formatDuration(Date.now() - attemptStartedAt)}）` : `失败（${code}）`;
          const retryHint = retryable ? '；可直接重试' : '';
          const message = `请求 ${display} ${reason}，已尝试 ${attempt}/${maxAttempts} 次，阶段耗时 ${formatDuration(elapsedMs)}${retryHint}。`;
          throw new HttpRequestError(message, {
            url: display.replace(/[?#].*$/, ''),
            host,
            code,
            retryable,
            attempts: attempt,
            elapsedMs,
            stage: options.stage,
            cause: error,
          });
        }
        if (RETRYABLE_STATUS.has(response.status) && ['GET', 'HEAD'].includes(method) && attempt < maxAttempts) {
          await response.body?.cancel().catch(() => {});
          const wait = Math.min(8000, baseDelayMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 150);
          await delay(wait);
          continue;
        }
        break;
      }
      if (!response) throw new Error('HTTP 请求未返回响应。');
      for (const setCookie of response.headers.getSetCookie()) {
        await this.jar.setCookie(setCookie, url).catch((error) => {
          flowDebug('cookie-rejected', (setCookie.split('=')[0] || '(unknown)'), error?.message || 'parse error');
        });
      }
      if (options.onResponse) await options.onResponse(response, url);

      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      const previousUrl = url;
      url = new URL(location, url);
      upgrade();
      if (!['http:', 'https:'].includes(url.protocol)) {
        await response.body?.cancel().catch(() => {});
        throw new Error('全文站点返回了不支持的跳转协议。');
      }
      try {
        validateRequestUrl(url, options, this.policy);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      scrubCrossOriginHeaders(baseHeaders, previousUrl, url);
      if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        baseHeaders.delete('content-type');
        baseHeaders.delete('origin');
      }
      await response.body?.cancel().catch(() => {});
    }
  }

  async toStorageState() {
    const serialized = await this.jar.serialize();
    return {
      ...this.storageState,
      userAgent: this.userAgent,
      origins: this.storageState.origins || [],
      cookies: serialized.cookies.map((cookie) => ({
        name: cookie.key,
        value: cookie.value,
        domain: String(cookie.domain || '').replace(/^\.+/, ''),
        path: cookie.path || '/',
        expires: cookie.expires && cookie.expires !== 'Infinity' ? new Date(cookie.expires).getTime() / 1000 : -1,
        hostOnly: Boolean(cookie.hostOnly),
        httpOnly: Boolean(cookie.httpOnly),
        secure: Boolean(cookie.secure),
        sameSite: cookie.sameSite === 'strict' ? 'Strict' : cookie.sameSite === 'none' ? 'None' : 'Lax',
      })),
    };
  }
}

let queue = Promise.resolve();
function serialize(operation) {
  const result = queue.then(operation, operation);
  queue = result.catch(() => {});
  return result;
}

async function withSession(operation) {
  return serialize(async () => {
    const storageState = await readSession();
    if (!storageState) throw new AuthenticationError('尚未登录。请先运行 nudt-tools-mcp login。');
    const session = await new HttpSession(storageState, { dispatcherFor: proxyDispatcherFor }).initialize();
    const result = await operation(session);
    await writeSession(await session.toStorageState());
    return result;
  });
}

function discoveryUrl(path, query, uid) {
  const url = new URL(path, DISCOVERY_ORIGIN);
  url.searchParams.set('sw', query);
  if (uid) url.searchParams.set('uid', uid);
  return url;
}

function parseSearchCards(html) {
  const $ = cheerio.load(html);
  const bodyText = clean($('body').text());
  const totalMatch = bodyText.match(/返回\s*([\d,]+)\s*条结果/);
  const records = [];
  $('.zyList').each((index, element) => {
    const card = $(element);
    const heading = card.find('.fx-column-title').first();
    const anchor = heading.find('a[href*="/detail_"]').first();
    const fields = {};
    card.find('li').each((__, item) => {
      const label = clean($(item).find('.col9').first().text());
      const valueElement = $(item).find('.zylist_font').first();
      if (!label || !valueElement.length || label === '获取') return;
      const value = clean(valueElement.text());
      if (value.length > (fields[label] || '').length) fields[label] = value;
    });
    const href = anchor.attr('href');
    let detailPath = null;
    try { detailPath = new URL(href, DISCOVERY_ORIGIN).pathname; } catch {}
    const fullText = card.find('.mountItems a').map((__, link) => {
      const source = clean($(link).text());
      let url = null;
      try { url = new URL($(link).attr('href'), DISCOVERY_ORIGIN).href; } catch {}
      return source && url ? { source, url, detailPath } : null;
    }).get().filter(Boolean);
    records.push({
      index,
      record: {
        id: heading.attr('data-id') || null,
        type: clean(heading.find('.col6').first().text()).replace(/^\[|\]$/g, ''),
        title: clean(anchor.text()),
        detailPath,
        authors: fields['作者'] || null,
        source: fields['出处'] || null,
        keywords: fields['关键词'] || null,
        abstract: fields['摘要'] || null,
        indexes: card.find('.FindLabel').map((__, label) => clean($(label).text())).get().filter(Boolean),
        fullText,
      },
    });
  });
  return { total: totalMatch ? Number(totalMatch[1].replaceAll(',', '')) : null, records };
}

function titleRank(title, normalizedQuery) {
  if (!normalizedQuery) return 3;
  const normalized = normalizeTitle(title);
  if (!normalized) return 3;
  if (normalized === normalizedQuery) return 0;
  if (normalized.startsWith(normalizedQuery) || normalizedQuery.startsWith(normalized)) return 1;
  if (normalized.includes(normalizedQuery)) return 2;
  return 3;
}

const WEAK_RECORD_TYPE_PATTERN = /^(?:信息资讯|资讯|新闻|报纸|图片|视频|音频|网页|新闻资讯)$/;

function isWeakRecordType(type) {
  return WEAK_RECORD_TYPE_PATTERN.test(clean(type));
}

export function searchRecordPriority(record = {}) {
  let score = isWeakRecordType(record.type) ? -8 : 2;
  if (clean(record.source)) score += 2;
  if (clean(record.authors)) score += 1;
  if (clean(record.keywords)) score += 1;
  if (Array.isArray(record.indexes) && record.indexes.length) score += 1;
  const sources = Array.isArray(record.fullText)
    ? record.fullText.map((item) => clean(item?.source)).filter(Boolean)
    : [];
  if (sources.some((source) => !/文献传递/.test(source))) score += 2;
  else if (sources.length) score += 1;
  return score;
}

export function parseSearchResults(html, query, limit = 10) {
  const { total, records } = parseSearchCards(html);
  const normalizedQuery = normalizeTitle(String(query || '').replace(/^["'“‘]+|["'”’]+$/g, ''));
  const sorted = records
    .map(({ record, index }) => ({ record, index, rank: titleRank(record.title, normalizedQuery) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ record }) => record);

  const merged = [];
  for (const record of sorted) {
    const key = normalizeTitle(record.title);
    if (!key) {
      merged.push({ ...record, fullText: record.fullText.map((link) => ({ ...link })) });
      continue;
    }
    const copy = { ...record, fullText: record.fullText.map((link) => ({ ...link })) };
    const existing = merged.find((item) => normalizeTitle(item.title) === key
      && authorsCompatibility(item.authors, copy.authors) !== 'conflict');
    if (!existing) {
      merged.push(copy);
      continue;
    }
    // Keep the substantively richest record as the primary one while carrying
    // over every duplicate record's alternate detail paths and full-text links.
    const existingIsPrimary = searchRecordPriority(existing) >= searchRecordPriority(copy);
    const primary = existingIsPrimary ? existing : copy;
    const secondary = existingIsPrimary ? copy : existing;
    primary.recordCount = (existing.recordCount || 1) + 1;
    primary.otherDetailPaths = [...new Set([
      ...(existing.otherDetailPaths || []),
      ...(copy.otherDetailPaths || []),
      existing.detailPath,
      copy.detailPath,
    ].filter((detailPath) => detailPath && detailPath !== primary.detailPath))];
    const mergedLinks = [...primary.fullText];
    for (const link of secondary.fullText) {
      if (!mergedLinks.some((item) => item.source.trim().toLowerCase() === link.source.trim().toLowerCase())) {
        mergedLinks.push(link);
      }
    }
    primary.fullText = mergedLinks;
    for (const field of ['abstract', 'authors', 'source', 'keywords']) {
      if (!primary[field] && secondary[field]) primary[field] = secondary[field];
    }
    if ((!Array.isArray(primary.indexes) || !primary.indexes.length)
      && Array.isArray(secondary.indexes) && secondary.indexes.length) {
      primary.indexes = [...secondary.indexes];
    }
    if (!existingIsPrimary) {
      const index = merged.indexOf(existing);
      if (index >= 0) merged[index] = primary;
    }
  }

  const resultLimit = Math.max(0, Number(limit) || 0);
  const results = merged.slice(0, resultLimit);
  return { query, total, results, count: results.length };
}

export function parseLiteratureDetail(html, detailPath) {
  const $ = cheerio.load(html);
  const fields = {};
  $('dt').each((_, dt) => {
    const dd = $(dt).next('dd');
    if (!dd.length) return;
    const label = clean($(dt).text()).replace(/[：:]$/, '');
    if (!label || (['语种', '文献类型', '年份', '每页显示', '只显示'].includes(label) && !fields['作者'])) return;
    const value = clean(dd.text()).replace(/(?:全部展开|收起)$/, '').trim();
    if (value.length > (fields[label] || '').length) fields[label] = value;
  });
  const fullText = [];
  const seen = new Set();
  $('a[href]').each((_, link) => {
    const href = $(link).attr('href') || '';
    if (!/^\/(goread|gofirst|jour\/detail)/.test(href)) return;
    const url = new URL(href, DISCOVERY_ORIGIN).href;
    const key = `${clean($(link).text())}:${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    fullText.push({ source: clean($(link).text()), url });
  });
  const heading = clean($('h3.fl').first().text());
  if (!heading) throw new DetailParseError('未解析到文献详情；请检查 detailPath 或重新登录。');
  return {
    detailPath,
    title: heading.replace(/^\[[^\]]+\]\s*/, ''),
    type: heading.match(/^\[([^\]]+)\]/)?.[1] || null,
    fields,
    authors: fields['作者'] || null,
    abstract: fields['摘要'] || null,
    fullText,
  };
}

export async function authStatus() {
  const storageState = await readSession();
  if (!storageState) return { authenticated: false, reason: 'no_session', sessionFile: sessionFile() };
  return withSession(async (session) => {
    const response = await session.request(discoveryUrl('/s', 'nudt', await session.userId()), {
      allowedOrigins: [DISCOVERY_ORIGIN],
    });
    const html = await response.text();
    const authenticated = response.status !== 403 && !html.includes('没有权限请求该地址')
      && /返回\s*[\d,]+\s*条结果|欢迎来自国防科技大学/.test(clean(cheerio.load(html)('body').text()));
    return {
      authenticated,
      reason: authenticated ? undefined : 'session_expired',
      sessionFile: sessionFile(),
      cookieCount: storageState.cookies.length,
      message: authenticated ? '当前会话可用（HTTP 请求验证）。' : '会话已失效，请运行 nudt-tools-mcp login。',
    };
  });
}

export async function searchLiterature({ query, limit = 10 }) {
  const normalizedQuery = String(query || '').trim();
  if (!normalizedQuery) throw new Error('query 不能为空。');
  if (normalizedQuery.length > 300) throw new Error('query 不能超过 300 个字符。');
  const resultLimit = Math.max(1, Math.min(15, Number(limit) || 10));
  return withSession(async (session) => {
    const response = await session.request(discoveryUrl('/s', normalizedQuery, await session.userId()), {
      allowedOrigins: [DISCOVERY_ORIGIN],
    });
    const html = await response.text();
    if (response.status === 401 || response.status === 403 || html.includes('没有权限请求该地址')) {
      throw new AuthenticationError();
    }
    const payload = parseSearchResults(html, normalizedQuery, resultLimit);
    const bodyText = clean(cheerio.load(html)('body').text());
    if (payload.results.length === 0 && !/没有找到|找到\s*0|返回\s*0\s*条结果|暂无/.test(bodyText)) {
      throw new Error('未解析到检索结果；网站结构可能已变化，或当前会话需要重新登录。');
    }
    return sanitizeSearchPayload(payload);
  });
}

async function requestDetail(session, detailPath) {
  validateDetailPath(detailPath);
  const response = await session.request(`${DISCOVERY_ORIGIN}${detailPath}`, {
    allowedOrigins: [DISCOVERY_ORIGIN],
    maxAttempts: 1,
  });
  const html = await response.text();
  if (response.status === 401 || response.status === 403 || html.includes('没有权限请求该地址')) {
    throw new AuthenticationError();
  }
  return parseLiteratureDetail(html, detailPath);
}

function isAuthenticationFailure(errorOrMessage) {
  return errorOrMessage instanceof AuthenticationError
    || (Boolean(errorOrMessage) && typeof errorOrMessage === 'object' && errorOrMessage.name === 'AuthenticationError');
}

export function isTransientDetailFailure(errorOrMessage) {
  if (isAuthenticationFailure(errorOrMessage)) return false;
  if (typeof errorOrMessage === 'object' && errorOrMessage) {
    if (errorOrMessage.name === 'CancelledError' || errorOrMessage.category === 'cancelled') return false;
    if (errorOrMessage.category === 'timeout' && errorOrMessage.retryable === false) return false;
  }
  const name = typeof errorOrMessage === 'object' ? errorOrMessage?.name : '';
  if (name === 'DetailParseError' || name === 'GatewayResponseError') return true;
  const message = typeof errorOrMessage === 'string'
    ? errorOrMessage
    : String(errorOrMessage?.message || errorOrMessage || '');
  if (!message) return false;
  if (/未解析到文献详情|未解析到检索结果/.test(message)) return true;
  return typeof errorOrMessage !== 'string' && isRetryableError(errorOrMessage);
}

async function requestDetailWithRetry(session, detailPath, { attempts = 3, baseDelayMs = 600, maxDelayMs = 4000 } = {}) {
  if (currentSingleAttempt()) return requestDetail(session, detailPath);
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await requestDetail(session, detailPath);
    } catch (error) {
      lastError = error;
      if (!isTransientDetailFailure(error) || attempt === maxAttempts) throw error;
      await delay(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 120));
    }
  }
  throw lastError;
}

export function metadataCompletenessScore(metadata = {}) {
  let score = 0;
  if (isWeakRecordType(metadata.type)) score -= 10;
  else if (clean(metadata.type)) score += 10;
  if (clean(metadata.source) || clean(metadata.journal) || clean(metadata.conference)) score += 4;
  if (clean(metadata.year)) score += 2;
  if (clean(metadata.authors)) score += 1;
  if (normalizeDoi(metadata.doi)) score += 4;
  if (clean(metadata.issn) || clean(metadata.isbn)) score += 2;
  if (clean(metadata.volume)) score += 1;
  if (clean(metadata.issue)) score += 1;
  if (clean(metadata.pages)) score += 1;
  if (clean(metadata.keywords)) score += 1;
  if (clean(metadata.abstract)) score += 1;
  if (clean(metadata.classification)) score += 1;
  if (clean(metadata.publisher)) score += 1;
  const sources = (Array.isArray(metadata.fullTextSources) ? metadata.fullTextSources : [])
    .map((source) => clean(source)).filter(Boolean);
  if (sources.some((source) => !/文献传递/.test(source))) score += Math.min(3, sources.filter((source) => !/文献传递/.test(source)).length);
  if (sources.length) score += 1;
  return score;
}

export function selectBestDetailRecord(records = []) {
  const list = (Array.isArray(records) ? records : []).filter(Boolean);
  if (!list.length) return null;
  let best = list[0];
  let bestScore = metadataCompletenessScore(best.metadata || {});
  for (let index = 1; index < list.length; index += 1) {
    const score = metadataCompletenessScore(list[index].metadata || {});
    if (score > bestScore) {
      best = list[index];
      bestScore = score;
    }
  }
  return best;
}

export function mergeDetailMetadata(primary = {}, related = []) {
  const list = [primary, ...(Array.isArray(related) ? related : []).filter(Boolean)];
  const merged = { ...primary };
  const firstValue = (key) => {
    for (const item of list) {
      const value = item?.[key];
      if (value !== undefined && value !== null && value !== ''
        && !(Array.isArray(value) && !value.length)) return value;
    }
    return null;
  };
  for (const key of [
    'title', 'type', 'authors', 'source', 'journal', 'conference', 'book', 'publisher',
    'year', 'volume', 'issue', 'pages', 'doi', 'issn', 'isbn', 'classification',
    'accession', 'wos', 'ei', 'keywords', 'abstract', 'fund', 'indexes',
  ]) {
    if (!merged[key]) merged[key] = firstValue(key);
  }
  const sources = [];
  const seen = new Set();
  for (const item of list) {
    for (const raw of (Array.isArray(item?.fullTextSources) ? item.fullTextSources : [])) {
      const value = clean(raw);
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(value);
    }
  }
  if (sources.length) merged.fullTextSources = sources;
  return merged;
}

async function loadLiteratureDetail(detailPath, options = {}) {
  return withSession(async (session) => {
    const detail = await requestDetailWithRetry(session, detailPath, options);
    return { detail, metadata: extractDetailMetadata(detail) };
  });
}

export async function getLiteratureDetails({ detailPath, fields, includeRawFields = false }) {
  const { detail, metadata: metadataFull } = await loadLiteratureDetail(detailPath);
  const trimmed = fields !== undefined && fields !== null;
  const metadata = projectMetadata(metadataFull, fields || null, { includeRawFields });
  const fullText = sanitizeFullTextLinks(detail.fullText);
  const availableSources = [...new Set(fullText.map((item) => item.source).filter(Boolean))];
  if (trimmed) {
    return {
      detailPath: detail.detailPath,
      title: detail.title,
      type: detail.type,
      fullText,
      availableSources,
      metadata,
    };
  }
  return { ...detail, fullText, availableSources, metadata };
}

export function htmlDownloadTargets(html, baseUrl) {
  const $ = cheerio.load(html);
  const collected = [];
  const seen = new Set();
  const add = (raw, priority = 5) => {
    if (!raw) return;
    let value = String(raw).trim();
    if (!value || /^(?:javascript|mailto|tel|data):/i.test(value) || value.startsWith('#')) return;
    value = value
      .replace(/^['"]|['"]$/g, '')
      .replace(/\\u0026/gi, '&')
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/\\"/g, '"')
      .replace(/&amp;/g, '&');
    let url;
    try { url = new URL(value, baseUrl); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol)) return;
    url.hash = '';
    if (seen.has(url.href)) return;
    seen.add(url.href);
    collected.push({ url, priority });
  };

  $('meta[name="citation_pdf_url" i]').each((_, element) => add($(element).attr('content'), 0));
  $('link[rel="alternate" i][type="application/pdf" i]').each((_, element) => add($(element).attr('href'), 0));

  const pdfHrefPattern = /(?:\.pdf(?:$|[?#])|\/pdfft(?:$|[?#/])|\/doi\/(?:e?pdf|pdfdirect|pdf)(?:\/|$)|\/content\/pdf\/|getPDF|pdfdirect|downloadpdf|article-pdf|fulltext\.pdf)/i;
  $('embed[src], iframe[src], object[data]').each((_, element) => {
    const elementTag = $(element);
    const value = elementTag.attr('src') || elementTag.attr('data') || '';
    if (pdfHrefPattern.test(value) || /pdf/i.test(elementTag.attr('type') || '')) add(value, 2);
  });

  $('a[href]').each((_, element) => {
    const anchor = $(element);
    const href = anchor.attr('href') || '';
    const text = clean(anchor.text());
    const attrs = `${anchor.attr('class') || ''} ${anchor.attr('id') || ''} ${anchor.attr('title') || ''} ${anchor.attr('aria-label') || ''}`;
    if (pdfHrefPattern.test(href)) {
      add(href, 2);
    } else if (/(?:^|\b)(?:view\s+pdf|download\s+(?:full\s+)?pdf|pdf|全文下载|下载全文|查看\s*pdf|下载\s*pdf)(?:\b|$)/i.test(text)
      && !/登录|login|sign\s*in/i.test(text)) {
      add(href, 3);
    } else if (/pdf/i.test(attrs) && /download|full|article|content/i.test(`${href} ${attrs}`)) {
      add(href, 4);
    }
  });

  $('[data-pdf-url], [data-pdf], [data-download-url]').each((_, element) => {
    const elementTag = $(element);
    add(elementTag.attr('data-pdf-url') || elementTag.attr('data-pdf') || elementTag.attr('data-download-url'), 3);
  });

  const scriptText = $('script:not([src])').map((_, element) => $(element).html() || '').get().join('\n');
  if (scriptText) {
    const patterns = [
      /"(?:citation_pdf_url|pdfUrl|pdf_url|pdfLink|downloadPdfUrl|download_url)"\s*:\s*"((?:\\.|[^"\\])+)"/gi,
      /'(?:citation_pdf_url|pdfUrl|pdf_url|pdfLink|downloadPdfUrl|download_url)'\s*:\s*'([^']+)'/gi,
      /(https?:\\?\/\\?\/[^"'\s<>]+?(?:\.pdf(?:\?[^"'\s<>]*)?|\/pdfft[^"'\s<>]*|\/doi\/pdf\/[^"'\s<>]*))/gi,
      /["'](\/[^"']*(?:\.pdf(?:\?[^"']*)?|pdfft[^"']*|\/doi\/pdf\/[^"']*))["']/gi,
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(scriptText))) add(match[1].replace(/\\u0026/gi, '&').replace(/\\\//g, '/'), 4);
    }
  }

  return collected.sort((left, right) => left.priority - right.priority).map((item) => item.url);
}

export function htmlDownloadTarget(html, baseUrl) {
  return htmlDownloadTargets(html, baseUrl)[0] || null;
}

function pageTitleOf(html) {
  const $ = cheerio.load(html);
  return clean($('title').first().text()) || clean($('h1').first().text()).slice(0, 160);
}

const INDEX_SOURCE_RE = /^(?:ei|cpci(?:-s|-ssh)?|ssci|sci|scopus|wos|web of science|engineering village)(?=[\s(（\[\]|]|$)/i;

export function isIndexOnlySource(source) {
  return INDEX_SOURCE_RE.test(String(source || '').trim());
}

export function detectIndexDatabasePage(html, pageUrl) {
  let hostname = '';
  let pathname = '';
  try {
    const parsed = new URL(pageUrl);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {}
  const full = `${hostname}${pathname}`;
  const pageTitle = pageTitleOf(html || '');
  if (hostname.endsWith('engineeringvillage.com') || full.includes('engineeringvillage.com')
    || /^engineering village\b/i.test(pageTitle)) return 'Engineering Village';
  if (hostname.endsWith('webofscience.com') || hostname.endsWith('webofscience.clarivate.cn')
    || hostname.endsWith('clarivate.cn') || full.includes('webofscience')
    || /^web of science\b/i.test(pageTitle)) return 'Web of Science';
  if (hostname.endsWith('scopus.com') || /^scopus\b/i.test(pageTitle)) return 'Scopus';
  return null;
}

export function isChallengeUrl(value) {
  try {
    const url = new URL(value);
    const target = `${url.hostname}${url.pathname}${url.search}`;
    return /challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform|\/__cf_chl|\/captcha|px-captcha|perimeterx|_incapsula_resource/i.test(target)
      || /^challenges\./.test(url.hostname);
  } catch {
    return false;
  }
}

export function isStrongChallengeText(text = '') {
  return /just a moment|attention required|client challenge|checking your browser|enable javascript and cookies to continue|verify (?:that )?you are (?:a )?human|verify you are human|verifying you are human|are you a robot|cf-chl|challenge-platform|unusual traffic|ddos-guard|incapsula|px-captcha|press and hold|hold to confirm|complete the security check|security verification|verification required|making sure you['’]re not a bot|正在确认你是不是机器人|preparing to download|cloudpmc-viewer-pow|complete the proof of work|请完成安全验证|请完成人机验证|请验证您是真人|确认您是真人|验证您是真人|人机验证|安全验证|滑块验证|滑动验证|拖动滑块|人机身份验证|请输入验证码/i.test(String(text || ''));
}

export function pageLooksLikeChallenge(html, pageUrl, status = 200) {
  if (isChallengeUrl(pageUrl)) return true;
  if (/cloudpmc-viewer-pow|POW_CHALLENGE|anubis-challenge|\/\$\.within\.json/i.test(String(html || '').slice(0, 40_000))) return true;
  const $ = cheerio.load(html || '');
  const title = clean($('title').first().text());
  const body = clean($('body').text()).slice(0, 3000);
  if (isStrongChallengeText(`${title} ${body}`)) return true;
  if (status === 403 || status === 429) return /captcha|验证码|人机|安全验证|robot|verify/i.test(`${title} ${body}`);
  return false;
}

export function classifyManualPage(html, pageUrl, status = 200) {
  const $ = cheerio.load(html);
  const pageTitle = pageTitleOf(html);
  const bodyText = clean($('body').text()).slice(0, 6000);
  const combined = `${pageTitle} ${bodyText}`;
  let hostname = '';
  let pathname = '';
  try {
    const parsed = new URL(pageUrl);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname;
  } catch {}
  const ieeeArticlePage = hostname === 'ieeexplore.ieee.org';
  if (/openathens\s*\/\s*please wait/i.test(pageTitle)) {
    return {
      reason: 'verification_required',
      pageTitle,
      message: 'OpenAthens 返回了等待跳转页面（可能触发反自动化验证或临时限流）。请稍后重试，或调用 human_verify 传入 landingUrl 打开本地验证小窗由用户本人完成跳转；程序不会自动解题或绕过验证。',
    };
  }
  if ((hostname === 'eng.gfkd.chaoxing.com' || /goreadFCP\.jsp/i.test(`${hostname}${pathname}`))
    && /您访问的链接不存在|访问的链接不存在|链接不存在/.test(bodyText)) {
    return {
      reason: 'source_link_invalid',
      pageTitle: pageTitle || '超星全文链接不存在',
      message: '超星全文平台返回「您访问的链接不存在」（goreadFCP 页面），该来源链接可能已失效，或本馆未订购该会议论文全文；请尝试其他全文来源（availableSources）或通过文献传递获取，程序不会绕过限制。',
    };
  }
  const indexDatabase = status < 400 ? detectIndexDatabasePage(html, pageUrl) : null;
  if (indexDatabase) {
    return {
      reason: 'pdf_link_not_found',
      pageTitle,
      indexDatabase,
      message: `已到达文摘/索引数据库记录页（${indexDatabase}），该页面是索引/文摘页而非论文全文页；自动模式会通过 DOI/题名解析出版社或开放获取论文页。也可打开 landingUrl 查看索引记录，或选择其他可用全文来源。`,
    };
  }
  const powOrAnubis = /making sure you['’]re not a bot|正在确认你是不是机器人|preparing to download|cloudpmc-viewer-pow/i.test(`${pageTitle} ${bodyText}`)
    || /cloudpmc-viewer-pow|POW_CHALLENGE|anubis-challenge/i.test(String(html || '').slice(0, 40_000));
  if (powOrAnubis || isStrongChallengeText(combined) || pageLooksLikeChallenge(html, pageUrl, status)) {
    return {
      reason: 'verification_required',
      pageTitle,
      message: '全文站点要求人机验证、反自动化挑战或验证码（包括 Anubis/PMC Proof-of-Work 等）。可调用 human_verify 并传入 landingUrl（verificationUrl）打开本地验证小窗，由用户本人完成；程序不会自动解题或绕过验证。',
    };
  }
  let loginUrl = false;
  try {
    loginUrl = /(?:^|[./_-])(login|signin|sign-in|auth|sso|oauth|openathens|idp)(?:[./_-]|$)/i.test(`${hostname}${pathname}`);
  } catch {}
  if ($('input[type="password"]').length > 0) {
    return {
      reason: 'login_required',
      pageTitle,
      message: '全文站点需要登录或机构认证。请打开 landingUrl 在浏览器中完成登录后再下载，程序不会绕过登录。',
    };
  }
  if (status >= 400) {
    if (loginUrl && status < 500) {
      return {
        reason: 'login_required',
        pageTitle,
        message: '全文站点需要登录或机构认证。请打开 landingUrl 在浏览器中完成登录后再下载，程序不会绕过登录。',
      };
    }
    return {
      reason: 'http_error',
      pageTitle,
      message: `全文站点返回 HTTP ${status}，请打开 landingUrl 检查权限或按页面提示操作。`,
    };
  }
  if (loginUrl) {
    return {
      reason: 'login_required',
      pageTitle,
      message: '全文站点需要登录或机构认证。请打开 landingUrl 在浏览器中完成登录后再下载，程序不会绕过登录。',
    };
  }
  return {
    reason: 'pdf_link_not_found',
    pageTitle,
    message: ieeeArticlePage
      ? '已到达 IEEE Xplore 文章页，但未发现可直接跟随的 PDF 链接（页面由脚本动态加载）；如已配置数字资源网关，请改用 gateway_search_ieee / gateway_download_ieee 下载这篇 IEEE 全文，或打开 landingUrl 人工处理。'
      : '已到达全文站点页面，但未发现可自动跟随的 PDF 链接；可能需要人工点击下载，或该来源不支持直接 PDF。',
  };
}

function flowDebug(...args) {
  if (process.env.NUDT_MCP_DEBUG_FLOW) console.error('[nudt-flow]', ...args);
}

function safeLogUrl(value) {
  try {
    const url = new URL(value, DISCOVERY_ORIGIN);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function isLibraryCallback(value) {
  try {
    const url = new URL(value);
    return url.hostname === 'libyc.nudt.edu.cn' && url.pathname.replace(/\/+$/, '') === '/next/user/callBack';
  } catch {
    return false;
  }
}

async function followLibraryCallback(session, callbackUrl) {
  const url = new URL(callbackUrl);
  const token = url.searchParams.get('token');
  if (token) {
    await session.jar.setCookie(
      `x-yit-token=${token}; Domain=${url.hostname}; Path=/; Secure; SameSite=Lax; Max-Age=7200`,
      `${url.origin}/`,
    ).catch(() => {});
  }
  const cookies = await session.jar.getCookies(url.origin);
  const goto = cookies.find((cookie) => cookie.key === 'goto')?.value;
  if (!goto) return null;
  let destination;
  try { destination = decodeURIComponent(goto); } catch { destination = goto; }
  if (!destination) return null;
  let target;
  try { target = new URL(destination, url.origin); } catch { return null; }
  if (!['http:', 'https:'].includes(target.protocol) || target.hostname !== url.hostname) return null;
  await session.jar.setCookie(
    `goto=; Domain=${url.hostname}; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    `${url.origin}/`,
  ).catch(() => {});
  return target;
}

function isAuthPage(pageUrl) {
  try {
    const url = new URL(pageUrl);
    if (AUTH_PAGE_HOSTS.includes(url.hostname)) return true;
    return url.hostname.endsWith('.nudt.edu.cn') && /login|auth|sso|callback/i.test(url.pathname);
  } catch {
    return false;
  }
}

function autoSubmitForm($, pageUrl) {
  return findHiddenFormSubmission($, pageUrl, {
    trustedHosts: TRUSTED_FLOW_HOSTS,
    requireHttps: false,
  });
}

export function detectFormSubmission(html, pageUrl) {
  return autoSubmitForm(cheerio.load(html), pageUrl);
}

function requestDescriptor(url, options = {}) {
  const target = new URL(url, DISCOVERY_ORIGIN);
  const headers = {
    Accept: options.accept || 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8',
    ...(options.referer ? { Referer: options.referer } : {}),
    ...(options.headers || {}),
  };
  if (options.method === 'POST') {
    headers['Content-Type'] = headers['Content-Type'] || 'application/x-www-form-urlencoded';
  }
  return { url: target, method: options.method || 'GET', body: options.body, headers };
}

function extractJsRedirect(html, pageUrl) {
  const patterns = [
    { regex: /(?:window\.|document\.|top\.)?location(?:\.href)?\s*=\s*decodeURIComponent\(\s*['"]([^'"]+)['"]\s*\)/i, decode: true },
    { regex: /location\.(?:assign|replace)\(\s*decodeURIComponent\(\s*['"]([^'"]+)['"]\s*\)\s*\)/i, decode: true },
    { regex: /location\.(?:assign|replace)\(\s*['"]([^'"]+)['"]\s*\)/i, decode: false },
    { regex: /(?:window\.|document\.|top\.)?location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i, decode: false },
  ];
  for (const { regex, decode } of patterns) {
    const match = html.match(regex);
    if (!match?.[1] || /^\s*(?:javascript|data):/i.test(match[1])) continue;
    let value = match[1];
    if (decode) {
      try { value = decodeURIComponent(value); } catch {}
    }
    try {
      const next = new URL(value, pageUrl);
      if (['http:', 'https:'].includes(next.protocol)) return next.href;
    } catch {}
  }
  return null;
}

async function followHtmlFlow(session, initialUrl, options = {}) {
  let spec = requestDescriptor(initialUrl, { referer: options.referer });
  let callbackUrl = null;
  const swCookieFetched = new Set();

  for (let hop = 0; hop < MAX_HTML_FLOW_HOPS; hop += 1) {
    flowDebug('request', hop, spec.method, safeLogUrl(spec.url));
    const response = await session.request(spec.url, {
      method: spec.method,
      body: spec.body,
      headers: spec.headers,
      upgradeHttps: UPGRADE_HTTPS_HOSTS,
      maxAttempts: options.maxAttempts,
      retryDelayMs: options.retryDelayMs,
      allowedHosts: TRUSTED_FLOW_HOSTS,
      requireSafeExternal: true,
      retry: spec.method === 'POST' ? false : undefined,
    });
    flowDebug('response', hop, response.status, response.headers.get('content-type') || '(no content-type)', safeLogUrl(response.url));
    const contentType = response.headers.get('content-type') || '';
    const isHtml = /text\/html|application\/xhtml/i.test(contentType);
    if (!isHtml) return { kind: 'file', response, contentType, finalUrl: response.url, callbackUrl };

    const html = await response.text();
    const finalUrl = response.url;
    const $ = cheerio.load(html);

    if (isLibraryCallback(finalUrl)) {
      callbackUrl = finalUrl;
      const next = await followLibraryCallback(session, finalUrl);
      flowDebug('callback', Boolean(next), next ? safeLogUrl(next) : '(no goto)');
      if (next) {
        spec = requestDescriptor(next, { referer: finalUrl });
        continue;
      }
      return {
        kind: 'html', html, response, contentType, finalUrl, callbackUrl,
        unresolvedCallback: true, pageTitle: pageTitleOf(html),
      };
    }

    let current;
    try { current = new URL(finalUrl); } catch { current = null; }
    if (current && current.hostname === 'libyc.nudt.edu.cn') {
      const destination = $('input#destination').attr('value');
      if (destination) {
        let destUrl;
        try { destUrl = new URL(destination, finalUrl); } catch {}
        if (destUrl && ['http:', 'https:'].includes(destUrl.protocol)) {
          if (!swCookieFetched.has(finalUrl)) {
            swCookieFetched.add(finalUrl);
            const fallback = await session.request(`${current.origin}/yit_static/getSWFCookie`, {
              headers: { Accept: '*/*', Referer: finalUrl },
              upgradeHttps: UPGRADE_HTTPS_HOSTS,
            });
            await fallback.text();
          }
          spec = requestDescriptor(destUrl, { referer: finalUrl });
          continue;
        }
      }
    }

    if (response.status >= 400) {
      return { kind: 'html', html, response, contentType, finalUrl, callbackUrl, pageTitle: pageTitleOf(html) };
    }

    const submission = autoSubmitForm($, finalUrl);
    flowDebug('form', submission ? `${submission.kind || 'form'} ${submission.method} ${safeLogUrl(submission.url)}` : 'none');
    if (submission) {
      spec = requestDescriptor(submission.url, {
        method: submission.method,
        body: submission.body,
        referer: finalUrl,
      });
      continue;
    }

    const refresh = $('meta[http-equiv="refresh" i]').attr('content');
    if (refresh) {
      const target = refresh.match(/url\s*=\s*['"]?([^'";]+)/i)?.[1];
      if (target) {
        try {
          const nextUrl = new URL(target, finalUrl);
          if (['http:', 'https:'].includes(nextUrl.protocol)) {
            spec = requestDescriptor(nextUrl, { referer: finalUrl });
            continue;
          }
        } catch {}
      }
    }

    if (isAuthPage(finalUrl)) {
      const jsUrl = extractJsRedirect(html, finalUrl);
      if (jsUrl) {
        try {
          const nextUrl = new URL(jsUrl, finalUrl);
          if (['http:', 'https:'].includes(nextUrl.protocol) && hostMatches(nextUrl.hostname, TRUSTED_FLOW_HOSTS)) {
            spec = requestDescriptor(nextUrl, { referer: finalUrl });
            continue;
          }
        } catch {}
      }
    }

    return { kind: 'html', html, response, contentType, finalUrl, callbackUrl, pageTitle: pageTitleOf(html) };
  }
  throw new Error('全文认证跳转次数过多，已停止自动跟随。');
}

export async function responseBuffer(response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    let chunk;
    try {
      chunk = await reader.read();
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        const timeoutError = new Error('读取下载响应超时');
        timeoutError.retryable = true;
        throw timeoutError;
      }
      throw error;
    }
    const { done, value } = chunk;
    if (done) break;
    length += value.byteLength;
    if (length > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw new Error('文件超过 150 MiB 安全上限，请通过全文页面下载。');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, length);
}

async function discoverDuplicateSources(session, detail) {
  const title = String(detail.title || '').trim();
  const normalized = normalizeTitle(title);
  if (!normalized) return [];
  const response = await session.request(discoveryUrl('/s', title, await session.userId()), {
    allowedOrigins: [DISCOVERY_ORIGIN],
  });
  const html = await response.text();
  if (response.status === 401 || response.status === 403 || html.includes('没有权限请求该地址')) {
    throw new AuthenticationError();
  }
  if (!response.ok) return [];
  const { records } = parseSearchCards(html);
  const detailAuthors = extractDetailMetadata(detail).authors;
  const links = [];
  const seen = new Set();
  for (const { record } of records) {
    if (normalizeTitle(record.title) !== normalized) continue;
    if (authorsCompatibility(detailAuthors, record.authors) === 'conflict') continue;
    for (const link of record.fullText) {
      const key = `${link.source.toLowerCase()}|${link.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ ...link, detailPath: record.detailPath });
    }
  }
  return links;
}

function isPdfLikeUrl(value) {
  try {
    const url = new URL(value);
    return /\.pdf(?:$|[?#])|\/pdf(?:\/|$|[?#])|\/pdfft(?:$|[?#/])|pdfdirect|getpdf|downloadpdf|download\/pdf|content\/pdf/i
      .test(`${url.pathname}${url.search}`);
  } catch {
    return false;
  }
}

function publisherLabelForHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (/(?:^|\.)aaai\.org$/.test(host)) return 'AAAI';
  if (/(?:^|\.)neurips\.cc$/.test(host)) return 'NeurIPS';
  if (/(?:^|\.)iospress\.nl$/.test(host)) return 'IOS Press';
  if (/springer/.test(host)) return 'Springer';
  if (/sciencedirect|linkinghub\.elsevier/.test(host)) return 'ScienceDirect';
  if (/(?:^|\.)acm\.org$/.test(host)) return 'ACM';
  if (/pmc\.ncbi\.nlm\.nih\.gov$/.test(host) || /ncbi\.nlm\.nih\.gov$/.test(host)) return 'PubMed Central';
  if (/(?:^|\.)ieee\.org$/.test(host)) return 'IEEE';
  if (/wiley\.com$/.test(host)) return 'Wiley';
  if (/tandfonline\.com$/.test(host)) return 'Taylor & Francis';
  if (/sagepub\.com$/.test(host)) return 'SAGE';
  if (/nature\.com$/.test(host)) return 'Nature';
  if (/oup\.com$/.test(host)) return 'Oxford University Press';
  if (/cambridge\.org$/.test(host)) return 'Cambridge University Press';
  if (/arxiv\.org$/.test(host)) return 'arXiv';
  return host.replace(/^www\./, '');
}

function sourceLabelForUrl(value, fallbackText = '') {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return publisherLabelForHost(host) || clean(fallbackText) || host;
  } catch {
    return clean(fallbackText) || '开放获取';
  }
}

export function ieeeDocumentFromStaging(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host !== 'xplorestaging.ieee.org' && !host.endsWith('.xplorestaging.ieee.org')) return null;
  let arnumber = clean(url.searchParams.get('arnumber'));
  if (!/^\d{4,12}$/.test(arnumber)) {
    const match = url.pathname.match(/(\d{4,12})(?:\.pdf)?$/i);
    arnumber = match ? match[1] : '';
  }
  if (!/^\d{4,12}$/.test(arnumber)) return null;
  return `https://ieeexplore.ieee.org/document/${arnumber}`;
}

function ieeeDocumentIdFromUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host === 'xplorestaging.ieee.org' || host.endsWith('.xplorestaging.ieee.org')) {
    const fromStaging = ieeeDocumentFromStaging(raw);
    const id = fromStaging?.match(/\/document\/(\d{4,12})$/)?.[1];
    return id || null;
  }
  if (host === 'ieeexplore.ieee.org') {
    const path = url.pathname.match(/\/document\/(\d{4,12})(?:\/|$)/i);
    if (path) return path[1];
    const arnumber = clean(url.searchParams.get('arnumber'));
    if (/^\d{4,12}$/.test(arnumber)) return arnumber;
  }
  return null;
}

function crossrefTitle(work) {
  const title = Array.isArray(work?.title) ? work.title[0] : work?.title;
  return clean(title);
}

function crossrefYear(work) {
  const parts = work?.issued?.['date-parts']?.[0] || work?.published?.['date-parts']?.[0];
  const year = Number(parts?.[0]);
  return Number.isFinite(year) ? String(year) : null;
}

function openAlexTitle(work) {
  return clean(work?.title || work?.display_name);
}

function openAlexYear(work) {
  const year = Number(work?.publication_year);
  return Number.isFinite(year) ? String(year) : null;
}

function yearMatchScore(candidateYear, metadataYear) {
  const left = Number(candidateYear);
  const right = Number(metadataYear);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
  if (left === right) return 3;
  return Math.abs(left - right) <= 1 ? 1 : -2;
}

function typeMatchScore(candidateType, metadataType) {
  const target = String(metadataType || '').normalize('NFKC').toLowerCase();
  const type = String(candidateType || '').toLowerCase();
  if (!target || !type) return 0;
  const metaProc = /会议|proceeding|conference/.test(target);
  const metaJournal = !metaProc && /期刊|journal/.test(target);
  if (metaProc && /proceedings|conference|book-chapter/.test(type)) return 1;
  if (metaJournal && /journal-article|article/.test(type)) return 1;
  return 0;
}

export function selectCrossrefCandidate(payload, metadata = {}) {
  const items = Array.isArray(payload?.message?.items)
    ? payload.message.items
    : (payload?.message ? [payload.message] : []);
  const selected = selectStrictCandidate(items, metadata, {
    toMetadata: crossrefWorkMetadata,
    score: (item) => {
      const candidate = crossrefWorkMetadata(item);
      return yearMatchScore(candidate.year, metadata.year) + typeMatchScore(item?.type, metadata.type);
    },
    source: 'crossref',
  });
  return selected?.item || null;
}

export function selectOpenAlexWork(payload, metadata = {}) {
  const items = Array.isArray(payload?.results)
    ? payload.results
    : ((payload?.id || payload?.doi || payload?.title) ? [payload] : []);
  const selected = selectStrictCandidate(items, metadata, {
    toMetadata: openAlexWorkMetadata,
    score: (item) => {
      const candidate = openAlexWorkMetadata(item);
      return yearMatchScore(candidate.year, metadata.year) + typeMatchScore(item?.type, metadata.type);
    },
    source: 'openalex',
  });
  return selected?.item || null;
}

export function buildFallbackCandidates({ metadata = {}, crossrefWork = null, openAlexWork = null } = {}) {
  let openAlexOa = Boolean(openAlexWork?.open_access?.is_oa);
  const locationList = [
    openAlexWork?.best_oa_location,
    openAlexWork?.primary_location,
    ...(Array.isArray(openAlexWork?.locations) ? openAlexWork.locations : []),
  ].filter(Boolean);
  openAlexOa = openAlexOa || locationList.some((loc) => loc.is_oa && (loc.pdf_url || loc.landing_page_url));

  const pdfEntries = [];
  const pdfSeen = new Set();
  const landingEntries = [];
  const landingSeen = new Set();
  let doiFallback = null;
  const addPdf = (raw, labelHint, routeHint = 'direct') => {
    const stagingDocument = ieeeDocumentFromStaging(raw);
    if (stagingDocument) {
      addLanding(stagingDocument, labelHint || 'IEEE');
      return;
    }
    if (!isSafeExternalUrl(raw)) return;
    let url;
    try { url = new URL(raw); } catch { return; }
    url.hash = '';
    if (pdfSeen.has(url.href)) return;
    pdfSeen.add(url.href);
    pdfEntries.push({ url: url.href, label: clean(labelHint) || sourceLabelForUrl(url.href), routeHint });
  };
  const addLanding = (raw, labelHint) => {
    const stagingDocument = ieeeDocumentFromStaging(raw);
    const normalized = stagingDocument || raw;
    if (!isSafeExternalUrl(normalized)) return;
    let url;
    try { url = new URL(normalized); } catch { return; }
    url.hash = '';
    if (isPdfLikeUrl(url.href)) {
      addPdf(url.href, labelHint, 'landing');
      return;
    }
    if (/(?:^|\.)doi\.org$/i.test(url.hostname)) {
      if (!doiFallback) doiFallback = url.href;
      return;
    }
    if (landingSeen.has(url.href)) return;
    landingSeen.add(url.href);
    landingEntries.push({ url: url.href, label: clean(labelHint) || sourceLabelForUrl(url.href) });
  };

  let ieeeDocumentId = null;
  const rememberIeeeDocument = (raw) => {
    if (ieeeDocumentId) return;
    const id = ieeeDocumentIdFromUrl(raw);
    if (id) ieeeDocumentId = id;
  };

  for (const location of locationList) {
    const hint = location?.source?.host_organization_name || location?.source?.display_name || '';
    rememberIeeeDocument(location.pdf_url);
    rememberIeeeDocument(location.landing_page_url);
    if (location.pdf_url) {
      const routeHint = (hostMatchesSafe(location.pdf_url, SUBSCRIPTION_PUBLISHER_HOSTS) && location.is_oa === false)
        ? 'library-go' : 'direct';
      addPdf(location.pdf_url, sourceLabelForUrl(location.pdf_url, hint), routeHint);
    }
    if (location.landing_page_url) addLanding(location.landing_page_url, hint);
  }
  rememberIeeeDocument(openAlexWork?.open_access?.oa_url);
  if (openAlexWork?.open_access?.oa_url) addLanding(openAlexWork.open_access.oa_url);

  const crossrefLinks = Array.isArray(crossrefWork?.link) ? crossrefWork.link : [];
  for (const link of crossrefLinks) {
    const url = link?.URL;
    if (!isSafeExternalUrl(url)) continue;
    const contentType = String(link?.['content-type'] || '').toLowerCase();
    if (!contentType.includes('pdf') && !isPdfLikeUrl(url)) continue;
    addPdf(url, sourceLabelForUrl(url), 'crossref');
  }
  if (crossrefWork?.resource?.primary?.URL) addLanding(crossrefWork.resource.primary.URL);
  if (crossrefWork?.URL) addLanding(crossrefWork.URL);

  const doi = normalizeDoi(crossrefWork?.DOI) || normalizeDoi(openAlexWork?.doi) || normalizeDoi(metadata.doi);
  if (doi) {
    const doiUrl = `https://doi.org/${doi}`;
    if (!doiFallback) doiFallback = doiUrl;
  }

  const candidates = [];
  const candidateSeen = new Set();
  const pushCandidate = (candidate) => {
    if (candidateSeen.has(candidate.url)) return;
    candidateSeen.add(candidate.url);
    candidates.push(candidate);
  };
  for (const entry of pdfEntries) {
    const host = new URL(entry.url).hostname.toLowerCase();
    const useLibraryProxy = entry.routeHint !== 'direct'
      && hostMatches(host, SUBSCRIPTION_PUBLISHER_HOSTS);
    const targetUrl = useLibraryProxy ? `${GATEWAY_ORIGIN}/go?url=${encodeURIComponent(entry.url)}` : entry.url;
    const source = useLibraryProxy ? `出版社 PDF（${entry.label}）` : `开放获取 PDF（${entry.label}）`;
    pushCandidate({ kind: 'pdf', source, url: targetUrl, route: useLibraryProxy ? 'library-go' : 'direct', landingUrl: entry.url });
  }
  for (const entry of landingEntries) {
    const host = new URL(entry.url).hostname.toLowerCase();
    const useLibraryProxy = hostMatches(host, SUBSCRIPTION_PUBLISHER_HOSTS);
    const targetUrl = useLibraryProxy ? `${GATEWAY_ORIGIN}/go?url=${encodeURIComponent(entry.url)}` : entry.url;
    const source = useLibraryProxy ? `出版社论文页（${entry.label}）` : `论文页（${entry.label}）`;
    pushCandidate({ kind: 'page', source, url: targetUrl, route: useLibraryProxy ? 'library-go' : 'direct', landingUrl: entry.url });
  }
  if (!landingEntries.length && doiFallback) {
    pushCandidate({ kind: 'page', source: `论文页（${sourceLabelForUrl(doiFallback)}）`, url: doiFallback, route: 'direct', landingUrl: doiFallback });
  }

  const nonDoi = (value) => isSafeExternalUrl(value)
    && !/(?:^|\.)doi\.org$/i.test(new URL(value).hostname);
  const pageCandidates = [
    openAlexWork?.best_oa_location?.landing_page_url,
    openAlexWork?.primary_location?.landing_page_url,
    crossrefWork?.resource?.primary?.URL,
    crossrefWork?.URL,
    ...landingEntries.map((entry) => entry.url),
  ].map((value) => ieeeDocumentFromStaging(value) || value);
  const paperPageUrl = pageCandidates.find(nonDoi)
    || pdfEntries[0]?.url || doiFallback || pageCandidates[0] || null;

  return {
    matched: Boolean(crossrefWork || openAlexWork),
    doi,
    title: crossrefTitle(crossrefWork) || openAlexTitle(openAlexWork) || clean(metadata.title) || null,
    publisher: clean(crossrefWork?.publisher) || clean(openAlexWork?.primary_location?.source?.host_organization_name)
      || clean(openAlexWork?.primary_location?.source?.display_name) || null,
    openAccess: openAlexOa,
    ...(ieeeDocumentId ? { ieeeDocumentId } : {}),
    paperPageUrl: isSafeExternalUrl(paperPageUrl) ? paperPageUrl : null,
    candidates,
  };
}

function hostMatchesSafe(value, domains) {
  try {
    return hostMatches(new URL(value).hostname.toLowerCase(), domains);
  } catch {
    return false;
  }
}

async function fetchMetadataJson(session, url, stage) {
  try {
    const response = await runStage(stage, () => session.request(url, {
      headers: { Accept: 'application/json' },
      timeout: 20_000,
      maxAttempts: 2,
      retryDelayMs: 500,
      allowedOrigins: ['https://api.crossref.org', 'https://api.openalex.org'],
    }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const text = await response.text();
    return JSON.parse(text);
  } catch (error) {
    flowDebug('metadata-error', stage, error?.message || String(error));
    return null;
  }
}

async function resolveMetadataWorks(session, detail) {
  const metadata = extractDetailMetadata(detail);
  const doi = normalizeDoi(metadata.doi);
  let crossrefWork = null;
  let openAlexWork = null;
  let crossrefIdentity = null;
  let openAlexIdentity = null;
  const target = { ...metadata, doi };
  if (doi) {
    const crossrefPayload = await fetchMetadataJson(session, `https://api.crossref.org/works/${encodeURIComponent(doi)}`, 'metadata_crossref');
    crossrefWork = selectCrossrefCandidate(crossrefPayload, target);
    if (crossrefWork) crossrefIdentity = matchLiteratureIdentity(target, crossrefWorkMetadata(crossrefWork), { source: 'crossref' });
    const openAlexPayload = await fetchMetadataJson(
      session,
      `https://api.openalex.org/works/${encodeURIComponent(`https://doi.org/${doi}`)}`,
      'metadata_openalex',
    );
    openAlexWork = selectOpenAlexWork(openAlexPayload, target);
    if (openAlexWork) openAlexIdentity = matchLiteratureIdentity(target, openAlexWorkMetadata(openAlexWork), { source: 'openalex' });
  }
  const title = clean(metadata.title);
  if (!crossrefWork && title) {
    const payload = await fetchMetadataJson(
      session,
      `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(title)}&rows=5`,
      'metadata_crossref_search',
    );
    crossrefWork = selectCrossrefCandidate(payload, target);
    if (crossrefWork) crossrefIdentity = matchLiteratureIdentity(target, crossrefWorkMetadata(crossrefWork), { source: 'crossref' });
  }
  if (!openAlexWork && title) {
    const payload = await fetchMetadataJson(
      session,
      `https://api.openalex.org/works?search=${encodeURIComponent(title)}&per-page=5`,
      'metadata_openalex_search',
    );
    openAlexWork = selectOpenAlexWork(payload, target);
    if (openAlexWork) openAlexIdentity = matchLiteratureIdentity(target, openAlexWorkMetadata(openAlexWork), { source: 'openalex' });
  }
  return { metadata, crossrefWork, openAlexWork, crossrefIdentity, openAlexIdentity };
}

async function finalizeFileResponse(session, options) {
  const {
    response, contentType, detail, source, filename, directory, landingUrl, manual, fallbackTitle,
  } = options;
  if (!response.ok) {
    if (/text\/html|application\/xhtml/i.test(contentType)) {
      const html = await response.text();
      const info = classifyManualPage(html, response.url, response.status);
      return manual({
        reason: info.reason,
        landingUrl: landingUrl || response.url,
        pageTitle: info.pageTitle || fallbackTitle,
        httpStatus: response.status,
        message: info.message,
        ...(info.indexDatabase ? { indexDatabase: info.indexDatabase } : {}),
      });
    }
    await response.body?.cancel().catch(() => {});
    return manual({
      reason: 'http_error',
      landingUrl: landingUrl || response.url,
      pageTitle: fallbackTitle,
      httpStatus: response.status,
      message: `全文站点返回 HTTP ${response.status}，请打开 landingUrl 检查权限或按页面提示操作。`,
    });
  }
  if (/text\/html|application\/xhtml/i.test(contentType)) {
    const html = await response.text();
    const info = classifyManualPage(html, response.url, response.status);
    const reason = info.reason === 'pdf_link_not_found' ? 'not_pdf' : info.reason;
    return manual({
      reason,
      landingUrl: landingUrl || response.url,
      pageTitle: info.pageTitle || fallbackTitle,
      message: reason === 'not_pdf'
        ? '全文站点返回了网页而非 PDF 文件，可能需要人工验证或该来源不提供直接 PDF。'
        : info.message,
      ...(info.indexDatabase ? { indexDatabase: info.indexDatabase } : {}),
    });
  }
  if (/json|xml|text\/plain/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    return manual({
      reason: 'not_pdf',
      landingUrl: landingUrl || response.url,
      pageTitle: fallbackTitle,
      message: `全文站点返回了 ${contentType || '非 PDF'} 响应而非 PDF 文件。`,
    });
  }
  const suggested = contentDispositionFilename(response.headers.get('content-disposition'))
    || `${detail.title}.pdf`;
  const saved = await runStage('pdf_download', () => savePdfResponse(response, {
    directory,
    suggestedName: suggested,
    filename,
  }));
  if (saved.status !== 'saved') {
    return manual({
      reason: 'not_pdf',
      landingUrl: landingUrl || response.url,
      pageTitle: fallbackTitle,
      fileError: saved.reason,
      ...(saved.bytes !== undefined ? { bytes: saved.bytes } : {}),
      message: saved.message || '响应内容不是有效的 PDF 文件，未保存文件。',
    });
  }
  return {
    status: 'downloaded',
    title: detail.title,
    source,
    path: saved.path,
    bytes: saved.bytes,
    fileType: 'application/pdf',
  };
}

function isFatalBatchFlowError(error) {
  return isAuthenticationFailure(error)
    || error?.name === 'CancelledError'
    || error?.category === 'cancelled'
    || (error?.name === 'TimeoutError' && error?.retryable === false);
}

async function attemptFullTextDownload(session, { detail, link, filename, directory, referer, tokenNotice }) {
  const source = link.source;
  const manual = (fields) => {
    const notice = tokenNotice?.(fields.landingUrl);
    return {
      status: 'manual_action_required',
      source,
      title: detail.title,
      ...fields,
      ...(fields.reason === 'verification_required' && fields.landingUrl
        ? { verificationUrl: fields.landingUrl, verificationTool: 'human_verify' }
        : {}),
      ...(notice ? { tokenNotice: notice } : {}),
    };
  };

  const flow = await runStage('fulltext_landing', () => followHtmlFlow(session, link.url, { referer }));
  if (flow.kind === 'file') {
    return finalizeFileResponse(session, {
      response: flow.response,
      contentType: flow.contentType,
      detail,
      source,
      filename,
      directory,
      landingUrl: flow.finalUrl,
      manual,
      fallbackTitle: undefined,
    });
  }

  const landingHtml = flow.html;
  const landingUrl = flow.finalUrl;
  const classification = classifyManualPage(landingHtml, landingUrl, flow.response.status);
  const targets = htmlDownloadTargets(landingHtml, landingUrl);
  if (!targets.length) {
    let reason = classification.reason;
    let message = classification.message;
    if (flow.unresolvedCallback) {
      reason = 'callback_unresolved';
      message = '已到达图书馆认证回调页，但缺少可自动跟随的跳转信息；请重新调用 library_download 刷新链接，或在浏览器中打开入口页。';
    } else if (reason === 'pdf_link_not_found') {
      if (classification.indexDatabase) {
        message = classification.message;
      } else {
        let ieeeHost = false;
        try { ieeeHost = new URL(landingUrl).hostname.toLowerCase() === 'ieeexplore.ieee.org'; } catch {}
        message = ieeeHost
          ? `已到达 IEEE Xplore 文章页（${landingUrl}），但未发现可自动跟随的 PDF 链接（页面由脚本动态加载）；如已配置数字资源网关，请改用 gateway_search_ieee / gateway_download_ieee 下载这篇 IEEE 全文，或打开 landingUrl 人工处理。`
          : `已到达全文站点页面（${landingUrl}），但未发现可自动跟随的 PDF 链接；可能需要人工点击下载，或该来源不支持直接 PDF。`;
      }
    }
    return manual({
      reason,
      landingUrl,
      pageTitle: classification.pageTitle || flow.pageTitle,
      ...(flow.response.ok ? {} : { httpStatus: flow.response.status }),
      message,
      ...(classification.indexDatabase ? { indexDatabase: classification.indexDatabase } : {}),
    });
  }

  const failures = [];
  for (const target of targets.slice(0, 3)) {
    let response;
    try {
      response = await runStage('pdf_download', () => session.request(target, {
        headers: { Accept: 'application/pdf,*/*;q=0.8', Referer: landingUrl },
        upgradeHttps: UPGRADE_HTTPS_HOSTS,
        allowedHosts: TRUSTED_FLOW_HOSTS,
        requireSafeExternal: true,
      }));
    } catch (error) {
      if (isFatalBatchFlowError(error)) throw error;
      failures.push({
        reason: 'network_error',
        pageTitle: classification.pageTitle,
        message: `全文 PDF 请求失败：${error?.message || String(error)}`,
      });
      continue;
    }
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
      if (/text\/html|application\/xhtml/i.test(contentType)) {
        const html = await response.text();
        const info = classifyManualPage(html, response.url, response.status);
        failures.push({
          reason: info.reason,
          pageTitle: info.pageTitle || classification.pageTitle,
          httpStatus: response.status,
          message: info.message,
        });
        if (info.reason === 'verification_required') break;
      } else {
        await response.body?.cancel().catch(() => {});
        failures.push({
          reason: 'http_error',
          pageTitle: classification.pageTitle,
          httpStatus: response.status,
          message: `全文 PDF 请求返回 HTTP ${response.status}，请检查权限或按页面提示操作。`,
        });
      }
      continue;
    }
    if (/text\/html|application\/xhtml/i.test(contentType)) {
      const html = await response.text();
      const info = classifyManualPage(html, response.url, response.status);
      failures.push({
        reason: info.reason === 'pdf_link_not_found' ? 'not_pdf' : info.reason,
        pageTitle: info.pageTitle || classification.pageTitle,
        message: info.reason === 'pdf_link_not_found' ? '全文 PDF 链接返回了网页而不是文件。' : info.message,
      });
      if (info.reason === 'verification_required') break;
      continue;
    }
    let result;
    try {
      result = await finalizeFileResponse(session, {
        response,
        contentType,
        detail,
        source,
        filename,
        directory,
        landingUrl,
        manual,
        fallbackTitle: classification.pageTitle,
      });
    } catch (error) {
      if (isFatalBatchFlowError(error)) throw error;
      failures.push({
        reason: error?.code === 'FILE_TOO_LARGE' ? 'file_too_large' : 'network_error',
        pageTitle: classification.pageTitle,
        message: `保存 PDF 失败：${error?.message || String(error)}`,
      });
      continue;
    }
    if (result.status === 'downloaded') return result;
    failures.push(result);
    if (result.reason === 'verification_required') break;
  }

  const failure = failures.find((item) => item.reason === 'verification_required')
    || failures.find((item) => item.reason === 'login_required')
    || failures.find((item) => item.reason === 'file_too_large')
    || failures.find((item) => item.reason === 'network_error')
    || failures[0];
  return manual({
    reason: failure?.reason || classification.reason,
    landingUrl,
    pageTitle: classification.pageTitle || flow.pageTitle,
    ...(failure?.httpStatus ? { httpStatus: failure.httpStatus } : {}),
    message: failure?.message || classification.message,
  });
}

async function attemptMetadataFallback(session, { detail, filename, directory, tokenNotice }) {
  let works;
  try {
    works = await resolveMetadataWorks(session, detail);
  } catch (error) {
    flowDebug('metadata-resolve-failed', error?.message || String(error));
    return { resolution: { matched: false }, results: [] };
  }
  const build = buildFallbackCandidates(works);
  const identity = works.crossrefIdentity || works.openAlexIdentity || null;
  const resolution = {
    matched: build.matched,
    ...(identity ? {
      matchReason: identity.reason,
      confidence: identity.confidence,
      matchedSource: identity.source,
    } : {}),
    ...(build.doi ? { doi: build.doi } : {}),
    ...(build.paperPageUrl ? { paperPageUrl: build.paperPageUrl } : {}),
    ...(build.publisher ? { publisher: build.publisher } : {}),
    openAccess: Boolean(build.openAccess),
    candidateCount: build.candidates.length,
    fieldSources: {
      metadata: 'library-detail',
      crossref: works.crossrefWork ? 'crossref' : null,
      openalex: works.openAlexWork ? 'openalex' : null,
    },
  };
  if (!build.matched) return { resolution, results: [] };
  const resolutionFields = {
    resolvedBy: 'metadata-fallback',
    ...(identity ? {
      matchReason: identity.reason,
      confidence: identity.confidence,
      matchedSource: identity.source,
    } : {}),
    ...(build.doi ? { doi: build.doi } : {}),
    ...(build.paperPageUrl ? { paperPageUrl: build.paperPageUrl } : {}),
  };
  const results = [];
  if (build.ieeeDocumentId) {
    let gatewayResult = null;
    try {
      const { gatewayDownloadIeee } = await import('./gateway.js');
      const downloaded = await gatewayDownloadIeee({
        documentId: build.ieeeDocumentId,
        filename,
        directory,
      });
      gatewayResult = {
        ...downloaded,
        source: downloaded.source || `数字资源网关（IEEE ${build.ieeeDocumentId}）`,
        ...(downloaded.documentUrl || build.paperPageUrl
          ? { landingUrl: downloaded.documentUrl || build.paperPageUrl }
          : {}),
      };
    } catch (error) {
      if (isFatalBatchFlowError(error)) throw error;
      if (error?.name === 'GatewayAuthError' || error?.message?.includes?.('网关')) {
        flowDebug('metadata-ieee-gateway-failed', error?.message || String(error));
      }
      gatewayResult = {
        status: 'manual_action_required',
        source: `数字资源网关（IEEE ${build.ieeeDocumentId}）`,
        title: detail.title,
        reason: 'gateway_unavailable',
        ...(build.paperPageUrl ? { landingUrl: build.paperPageUrl } : {}),
        message: `IEEE 全文优先尝试数字资源网关失败：${error?.message || String(error)}`,
      };
    }
    if (gatewayResult) {
      Object.assign(gatewayResult, resolutionFields);
      results.push(gatewayResult);
      if (gatewayResult.status === 'downloaded' || gatewayResult.reason === 'verification_required') {
        return { resolution, results };
      }
    }
  }
  for (const candidate of build.candidates.slice(0, 5)) {
    let result;
    try {
      result = await attemptFullTextDownload(session, {
        detail,
        link: { source: candidate.source, url: candidate.url },
        filename,
        directory,
        referer: undefined,
        tokenNotice,
      });
    } catch (error) {
      if (isFatalBatchFlowError(error)) throw error;
      result = {
        status: 'manual_action_required',
        source: candidate.source,
        title: detail.title,
        reason: error?.name === 'HttpRequestError' ? 'network_error' : 'http_error',
        ...(candidate.landingUrl ? { landingUrl: candidate.landingUrl } : {}),
        message: `元数据解析后的全文请求失败：${error?.message || String(error)}`,
      };
    }
    if (!result) continue;
    Object.assign(result, resolutionFields);
    results.push(result);
    if (result.status === 'downloaded') break;
    if (result.reason === 'verification_required') break;
  }
  return { resolution, results };
}

function summarizeAttempt(result) {
  return {
    source: result.source,
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.pageTitle ? { pageTitle: result.pageTitle } : {}),
    ...(result.httpStatus ? { httpStatus: result.httpStatus } : {}),
    ...(result.landingUrl ? { landingUrl: result.landingUrl } : {}),
  };
}

export function dedupeAttemptSummaries(summaries = []) {
  const bySource = new Map();
  for (const item of summaries) {
    const key = String(item?.source || '').trim().toLowerCase();
    if (!key) {
      const fallbackKey = `__${bySource.size}`;
      bySource.set(fallbackKey, item);
      continue;
    }
    const current = bySource.get(key);
    if (!current || (MANUAL_REASON_PRIORITY[item.reason] || 0) > (MANUAL_REASON_PRIORITY[current.reason] || 0)) {
      bySource.set(key, item);
    }
  }
  return [...bySource.values()];
}

export async function downloadLiterature({ detailPath, source, filename, directory }) {
  validateDetailPath(detailPath);
  const targetDirectory = downloadDirectory(directory);
  const requestedSource = String(source ?? '').trim();
  const normalizedSource = requestedSource.toLowerCase();
  const isAuto = !normalizedSource || normalizedSource === 'pdf' || normalizedSource === 'auto';

  return withSession(async (session) => {
    const detail = await runStage('load_detail', () => requestDetailWithRetry(session, detailPath, { attempts: 2, baseDelayMs: 700 }));
    const tokenNotice = (landingUrl) => {
      if (!landingUrl) return undefined;
      try {
        const url = new URL(landingUrl);
        if (url.searchParams.has('token') || isLibraryCallback(url.href)) {
          return 'landingUrl 中的临时 token 有效期有限（页面设置约 2 小时，实际以服务器为准）；过期后重新调用 library_download 可刷新链接。';
        }
      } catch {}
      return undefined;
    };
    const downloadable = (links) => links.filter((item) => item?.source && item?.url
      && !/文献传递/.test(item.source) && !/\/gofirst(?:[?#]|$)/i.test(item.url));
    const sortForAuto = (links) => [...links].sort((left, right) => {
      const score = (item) => {
        const name = item.source.toLowerCase();
        if (name === 'pdf' || name === 'full text pdf') return 0;
        if (/pdf/i.test(name)) return 1;
        if (/html/i.test(name)) return 3;
        return 2;
      };
      return score(left) - score(right);
    });
    const availableSources = (links) => [...new Set(links.map((item) => item.source).filter(Boolean))];

    let duplicateLinks = [];
    let discoverError = null;
    let extrasLoaded = false;
    const loadExtras = async () => {
      if (extrasLoaded) return duplicateLinks;
      extrasLoaded = true;
      try {
        duplicateLinks = await discoverDuplicateSources(session, detail);
      } catch (error) {
        if (isFatalBatchFlowError(error)) throw error;
        discoverError = error;
        duplicateLinks = [];
      }
      return duplicateLinks;
    };

    let candidates = [];
    if (!isAuto) {
      const exact = detail.fullText.find((item) => item.source.trim().toLowerCase() === normalizedSource)
        || detail.fullText.find((item) => item.source.trim().toLowerCase().includes(normalizedSource));
      if (exact) {
        candidates = [exact];
      } else {
        duplicateLinks = await loadExtras();
        if (discoverError) throw discoverError;
        const found = duplicateLinks.find((item) => item.source.trim().toLowerCase() === normalizedSource)
          || duplicateLinks.find((item) => item.source.trim().toLowerCase().includes(normalizedSource));
        if (!found) {
          return presentDownloadResult({
            status: 'source_unavailable',
            title: detail.title,
            availableSources: availableSources([...detail.fullText, ...duplicateLinks]),
            message: '该文献没有此全文来源。请从 availableSources 中选择可用来源，或通过文献传递获取。',
          });
        }
        candidates = [found];
      }
    }

    const tried = new Set();
    const results = [];
    const tryCandidate = async (link) => {
      const key = `${link.source.toLowerCase()}|${link.url}`;
      if (tried.has(key)) return null;
      tried.add(key);
      let result;
      try {
        result = await attemptFullTextDownload(session, {
          detail,
          link,
          filename,
          directory: targetDirectory,
          referer: link.detailPath ? `${DISCOVERY_ORIGIN}${link.detailPath}` : `${DISCOVERY_ORIGIN}${detailPath}`,
          tokenNotice,
        });
      } catch (error) {
        if (isFatalBatchFlowError(error)) throw error;
        result = {
          status: 'manual_action_required',
          source: link.source,
          title: detail.title,
          reason: 'network_error',
          message: `全文来源请求失败：${error?.message || String(error)}`,
        };
      }
      results.push(result);
      return result;
    };

    let fallback = null;
    if (isAuto) {
      const primaryAll = sortForAuto(downloadable(detail.fullText));
      const primaryDirect = primaryAll.filter((link) => !isIndexOnlySource(link.source));
      const primaryIndex = primaryAll.filter((link) => isIndexOnlySource(link.source));
      for (const link of primaryDirect) {
        const result = await tryCandidate(link);
        if (result?.status === 'downloaded') return result;
      }
      const extras = await loadExtras();
      const extrasAll = sortForAuto(downloadable(extras));
      const extrasDirect = extrasAll.filter((link) => !isIndexOnlySource(link.source));
      const extrasIndex = extrasAll.filter((link) => isIndexOnlySource(link.source));
      for (const link of extrasDirect) {
        const result = await tryCandidate(link);
        if (result?.status === 'downloaded') return result;
      }
      const blocking = results.some((result) =>
        result?.status === 'manual_action_required' && result.reason === 'verification_required');
      if (!blocking) {
        fallback = await attemptMetadataFallback(session, {
          detail,
          filename,
          directory: targetDirectory,
          tokenNotice,
        });
        for (const result of fallback?.results || []) {
          results.push(result);
          if (result.status === 'downloaded') return result;
        }
      }
      if (!blocking && !(fallback?.results?.length)) {
        for (const link of [...primaryIndex, ...extrasIndex]) {
          const result = await tryCandidate(link);
          if (result?.status === 'downloaded') return result;
        }
      }
    } else {
      for (const link of candidates) {
        const result = await tryCandidate(link);
        if (result?.status === 'downloaded') return result;
      }
    }

    if (!results.length) {
      if (isAuto && discoverError && !detail.fullText.some((item) => downloadable([item]).length)) {
        throw discoverError;
      }
      const resolution = fallback?.resolution;
      return presentDownloadResult({
        status: 'source_unavailable',
        title: detail.title,
        availableSources: availableSources([...detail.fullText, ...duplicateLinks]),
        ...(resolution?.matched ? {
          resolvedBy: 'metadata-fallback',
          ...(resolution.matchReason ? { matchReason: resolution.matchReason } : {}),
          ...(resolution.confidence ? { confidence: resolution.confidence } : {}),
          ...(resolution.matchedSource ? { matchedSource: resolution.matchedSource } : {}),
          ...(resolution.fieldSources ? { fieldSources: resolution.fieldSources } : {}),
          ...(resolution.doi ? { doi: resolution.doi } : {}),
          ...(resolution.paperPageUrl ? { paperPageUrl: resolution.paperPageUrl } : {}),
        } : {}),
        message: resolution?.matched
          ? '该文献没有可直接下载的全文来源；已通过元数据解析到论文页，但没有可自动尝试的下载候选，请打开 paperPageUrl 或通过可用来源人工处理。'
          : '该文献没有可直接下载的全文来源（仅有文献传递或未列出全文来源）；Crossref/OpenAlex 元数据解析也未匹配到可用的论文页。',
      });
    }

    const best = results.reduce((current, item) => (
      (MANUAL_REASON_PRIORITY[item.reason] || 0) > (MANUAL_REASON_PRIORITY[current.reason] || 0) ? item : current
    ), results[0]);
    const attempts = dedupeAttemptSummaries(results.map(summarizeAttempt));
    return presentDownloadResult({
      ...best,
      status: 'manual_action_required',
      title: detail.title,
      source: best.source,
      ...(attempts.length > 1 ? {
        attemptedSources: attempts,
        message: `已尝试 ${attempts.length} 个全文来源，均需人工处理。${best.message}`,
      } : {}),
    });
  });
}

const MAX_BATCH_LOOKUP_ITEMS = 30;
const MAX_BATCH_DOWNLOAD_ITEMS = 15;
const MAX_DUPLICATE_DETAIL_PATHS = 2;
const DEFAULT_BATCH_ITEM_TIMEOUT_MS = 180_000;

function batchItemTimeoutMs() {
  const value = Number(process.env.NUDT_MCP_BATCH_ITEM_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1000 ? value : DEFAULT_BATCH_ITEM_TIMEOUT_MS;
}

function isCancelledError(error) {
  return error?.name === 'CancelledError' || error?.category === 'cancelled';
}

function normalizeBatchItem(raw) {
  if (typeof raw === 'string') {
    const value = raw.trim();
    if (!value) throw new Error('条目不能为空。');
    if (/^\/detail_[a-zA-Z0-9]+$/.test(value)) return { detailPath: value };
    return normalizeDoi(value) ? { doi: value } : { query: value };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('每个条目必须是字符串或对象。');
  const item = {};
  for (const key of ['detailPath', 'query', 'title', 'doi', 'source', 'filename', 'directory']) {
    if (raw[key] !== undefined && raw[key] !== null && String(raw[key]).trim()) item[key] = String(raw[key]).trim();
  }
  if (raw.clientId !== undefined && raw.clientId !== null && String(raw.clientId).trim()) {
    item.clientId = String(raw.clientId).trim();
  }
  if (raw.externalIds && typeof raw.externalIds === 'object' && !Array.isArray(raw.externalIds)) {
    item.externalIds = { ...raw.externalIds };
  }
  if (Array.isArray(raw.fields)) item.fields = raw.fields;
  if (!item.detailPath && !item.query && !item.title && !item.doi) {
    throw new Error('每个条目需要 detailPath、query、title 或 doi 之一。');
  }
  return item;
}

function batchResultIdentity(item) {
  return {
    ...(item.clientId ? { clientId: item.clientId } : {}),
    ...(item.externalIds ? { externalIds: item.externalIds } : {}),
  };
}

async function probeSessionExpired() {
  try {
    const status = await authStatus();
    return status.authenticated === false;
  } catch (error) {
    return isAuthenticationFailure(error);
  }
}

async function retryBatchOperation(operation, { attempts = 3, baseDelayMs = 700, maxDelayMs = 4000, authProbe = false } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    throwIfCancelled(currentSignal());
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (isAuthenticationFailure(error) || isCancelledError(error)) throw error;
      if (!isTransientDetailFailure(error)) throw error;
      if (authProbe && await probeSessionExpired()) {
        throw new AuthenticationError('图书馆会话已过期或不可用，已停止后续批量任务；请重新运行 nudt-tools-mcp login 后再重试。');
      }
      if (attempt === attempts) throw error;
      await delay(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 150));
    }
  }
  throw lastError;
}

async function loadDetailCandidates(detailPaths, { resolveDuplicates = false } = {}) {
  const paths = [...new Set(detailPaths.filter(Boolean))];
  const limit = resolveDuplicates ? 1 + MAX_DUPLICATE_DETAIL_PATHS : 1;
  const selectedPaths = paths.slice(0, limit);
  const loaded = [];
  for (let index = 0; index < selectedPaths.length; index += 1) {
    if (index > 0) await delay(180);
    try {
      const { detail, metadata } = await loadLiteratureDetail(selectedPaths[index]);
      loaded.push({ detailPath: selectedPaths[index], detail, metadata });
    } catch (error) {
      if (index === 0 || isFatalBatchFlowError(error)) throw error;
      // A single unreadable duplicate record should not break the lookup;
      // the primary record and any other readable duplicates remain usable.
    }
  }
  return loaded;
}

function detailCandidatePaths(record, extraRecords = []) {
  const paths = [];
  for (const item of [record, ...extraRecords].filter(Boolean)) {
    for (const detailPath of [item.detailPath, ...(item.otherDetailPaths || [])]) {
      if (detailPath && !paths.includes(detailPath)) paths.push(detailPath);
    }
  }
  return paths;
}

function findDetailConflict(loaded) {
  for (let i = 0; i < loaded.length; i += 1) {
    for (let j = i + 1; j < loaded.length; j += 1) {
      const identity = matchLiteratureIdentity(loaded[i].metadata, loaded[j].metadata);
      if (identity.decision === 'conflict'
        && ['doi_conflict', 'author_conflict', 'year_conflict'].includes(identity.reason)) {
        return {
          detailPaths: [loaded[i].detailPath, loaded[j].detailPath],
          reason: identity.reason,
          confidence: identity.confidence,
        };
      }
    }
  }
  return null;
}

function buildLookupResult(loaded, predicate = null) {
  const candidates = predicate ? loaded.filter((entry) => predicate(entry)) : loaded;
  if (!candidates.length) return null;
  const selected = selectBestDetailRecord(candidates);
  const related = [];
  const identityChecks = [];
  for (const entry of candidates) {
    if (entry === selected) continue;
    const identity = matchLiteratureIdentity(selected.metadata, entry.metadata);
    identityChecks.push({
      detailPath: entry.detailPath,
      decision: identity.decision,
      confidence: identity.confidence,
      reason: identity.reason,
    });
    if (identity.decision === 'match') related.push(entry.metadata);
  }
  return {
    detailPath: selected.detailPath,
    preloadedDetail: selected.detail,
    preloadedMetadata: mergeDetailMetadata(selected.metadata, related),
    ...(identityChecks.length ? { identityChecks } : {}),
  };
}

async function resolveBatchTarget(item, { resolveDuplicates = false } = {}) {
  if (item.detailPath) {
    validateDetailPath(item.detailPath);
    return { detailPath: item.detailPath };
  }
  const query = clean(item.query || item.title || item.doi);
  if (!query || query.length > 300) throw new Error('query/title/doi 不能为空且不能超过 300 个字符。');
  const targetDoi = normalizeDoi(item.doi || (normalizeDoi(item.query) ? item.query : '')) || null;
  const normalizedTargetDoi = targetDoi ? normalizeDoiForMatch(targetDoi) : null;
  const explicitTitle = clean(item.title || (!targetDoi ? item.query : ''));
  const search = await searchLiterature({ query: item.query || item.title || item.doi, limit: 5 });
  const candidateSummary = search.results.slice(0, 3).map((record) => ({
    title: record.title,
    detailPath: record.detailPath,
    type: record.type,
    source: record.source,
  }));
  if (!search.results.length) return { notFound: true, query, candidates: [] };

  const pathsFromMatches = (matches) => {
    const paths = [];
    for (const record of matches.slice(0, 3)) {
      for (const detailPath of detailCandidatePaths(record)) {
        if (!paths.includes(detailPath)) paths.push(detailPath);
      }
    }
    return paths;
  };

  if (explicitTitle) {
    const targetTitle = normalizeTitle(explicitTitle);
    const exactMatches = search.results.filter((record) => normalizeTitle(record.title) === targetTitle);
    if (!exactMatches.length) return { notFound: true, query, candidates: candidateSummary };
    // Always inspect duplicate detail records before selecting a result so a
    // DOI/author/year conflict between same-title records is never merged or
    // downloaded silently.
    const loaded = await loadDetailCandidates(pathsFromMatches(exactMatches), {
      resolveDuplicates: true,
    });
    if (targetDoi) {
      const built = buildLookupResult(loaded, (entry) => {
        const detailDoi = normalizeDoiForMatch(entry.metadata?.doi);
        return Boolean(detailDoi) && detailDoi === normalizedTargetDoi;
      });
      if (built) return { ...built, matchReason: 'doi_match', confidence: 'high' };
      return { notFound: true, query, candidates: candidateSummary, reason: 'doi_mismatch' };
    }
    const conflict = findDetailConflict(loaded);
    if (conflict) {
      return { notFound: true, query, candidates: candidateSummary, reason: 'ambiguous_conflict', conflict };
    }
    const built = buildLookupResult(loaded);
    if (built) return built;
    return { notFound: true, query, candidates: candidateSummary, reason: 'ambiguous_conflict' };
  }

  if (targetDoi) {
    const loaded = await loadDetailCandidates(pathsFromMatches(search.results), {
      resolveDuplicates: true,
    });
    const built = buildLookupResult(loaded, (entry) => {
      const detailDoi = normalizeDoiForMatch(entry.metadata?.doi);
      return Boolean(detailDoi) && detailDoi === normalizedTargetDoi;
    });
    if (built) return { ...built, matchReason: 'doi_match', confidence: 'high' };
    return { notFound: true, query, candidates: candidateSummary, reason: 'doi_mismatch' };
  }
  return { notFound: true, query, candidates: candidateSummary };
}

function remainingEntriesOf(results) {
  return results.filter((result) => result.status === 'skipped' || result.status === 'cancelled');
}

export async function batchLookupLiterature({ items, fields, includeRawFields = false } = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error('items 不能为空。');
  if (items.length > MAX_BATCH_LOOKUP_ITEMS) {
    throw new Error(`批量查询单次最多 ${MAX_BATCH_LOOKUP_ITEMS} 条，请分批调用。`);
  }
  const total = items.length;
  const results = [];
  const signal = currentSignal();
  let authError = null;
  let cancelledError = null;
  for (let index = 0; index < items.length; index += 1) {
    const raw = items[index];
    if (cancelledError || signal?.aborted) {
      if (!cancelledError) cancelledError = new CancelledError();
      results.push({
        index,
        input: raw,
        status: 'cancelled',
        error: cancelledError.message,
        errorCategory: 'cancelled',
        retryable: false,
      });
      reportProgress({ phase: 'library_batch_lookup', completed: index + 1, total, index, status: 'cancelled' });
      continue;
    }
    let item;
    try {
      item = normalizeBatchItem(raw);
    } catch (error) {
      results.push({ index, input: raw, status: 'error', error: error.message, errorCategory: 'validation', retryable: false });
      reportProgress({ phase: 'library_batch_lookup', completed: index + 1, total, index, status: 'error' });
      continue;
    }
    const ids = batchResultIdentity(item);
    if (authError) {
      results.push({
        index,
        input: raw,
        ...ids,
        status: 'skipped',
        error: authError.message,
        errorCategory: 'auth',
        retryable: false,
      });
      reportProgress({ phase: 'library_batch_lookup', completed: index + 1, total, index, status: 'skipped' });
      continue;
    }
    const requestedFields = resolveMetadataFields(item.fields || fields, DEFAULT_BATCH_FIELDS);
    try {
      const outcome = await withItemBudget(batchItemTimeoutMs(), () => retryBatchOperation(async () => {
        const target = await resolveBatchTarget(item, { resolveDuplicates: true });
        if (target.notFound) return { notFound: target };
        let detail = target.preloadedDetail;
        let metadataFull = target.preloadedMetadata;
        if (!detail || !metadataFull) {
          const loaded = await loadLiteratureDetail(target.detailPath);
          detail = loaded.detail;
          metadataFull = loaded.metadata;
        }
        return { target, detail, metadataFull };
      }, { authProbe: true }));
      if (outcome.notFound) {
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'not_found',
          query: outcome.notFound.query,
          ...(outcome.notFound.reason ? { reason: outcome.notFound.reason } : {}),
          ...(outcome.notFound.conflict ? { conflict: outcome.notFound.conflict } : {}),
          candidates: outcome.notFound.candidates || [],
        });
      } else {
        const metadata = projectMetadata(outcome.metadataFull, requestedFields, { includeRawFields });
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'ok',
          detailPath: outcome.target.detailPath,
          title: outcome.detail.title,
          ...(outcome.target.matchReason ? { matchReason: outcome.target.matchReason } : {}),
          ...(outcome.target.confidence ? { confidence: outcome.target.confidence } : {}),
          ...(outcome.target.identityChecks ? { identityChecks: outcome.target.identityChecks } : {}),
          metadata,
        });
      }
    } catch (error) {
      if (isCancelledError(error)) {
        cancelledError = error;
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'cancelled',
          error: error.message,
          errorCategory: 'cancelled',
          retryable: false,
        });
      } else if (isAuthenticationFailure(error)) {
        authError = error;
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'auth_error',
          error: error.message,
          errorCategory: 'auth',
          retryable: false,
        });
      } else {
        const transient = isTransientDetailFailure(error);
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'error',
          error: error.message,
          errorCategory: classifyError(error),
          ...(transient ? { retryable: true } : { retryable: false }),
        });
      }
    }
    reportProgress({
      phase: 'library_batch_lookup',
      completed: index + 1,
      total,
      index,
      status: results[results.length - 1]?.status,
    });
    if (index < items.length - 1) {
      try {
        await delay(250);
      } catch (error) {
        if (isCancelledError(error)) cancelledError = error;
        else throw error;
      }
    }
  }
  const remaining = remainingEntriesOf(results);
  return {
    total: results.length,
    ok: results.filter((result) => result.status === 'ok').length,
    notFound: results.filter((result) => result.status === 'not_found').length,
    completed: results.length - remaining.length,
    remaining: remaining.length,
    resumeFrom: remaining.length ? remaining[0].index : null,
    cancelled: results.filter((result) => result.status === 'cancelled').length,
    errors: results.filter((result) => ['error', 'auth_error', 'skipped', 'cancelled'].includes(result.status)).length,
    results,
  };
}

export async function batchDownloadLiterature({ items, source, directory } = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error('items 不能为空。');
  if (items.length > MAX_BATCH_DOWNLOAD_ITEMS) {
    throw new Error(`批量下载单次最多 ${MAX_BATCH_DOWNLOAD_ITEMS} 条，请分批调用。`);
  }
  const total = items.length;
  const results = [];
  const signal = currentSignal();
  let authError = null;
  let cancelledError = null;
  for (let index = 0; index < items.length; index += 1) {
    const raw = items[index];
    if (cancelledError || signal?.aborted) {
      if (!cancelledError) cancelledError = new CancelledError();
      results.push({
        index,
        input: raw,
        status: 'cancelled',
        error: cancelledError.message,
        errorCategory: 'cancelled',
        retryable: false,
      });
      reportProgress({ phase: 'library_batch_download', completed: index + 1, total, index, status: 'cancelled' });
      continue;
    }
    let item;
    try {
      item = normalizeBatchItem(raw);
    } catch (error) {
      results.push({ index, input: raw, status: 'error', error: error.message, errorCategory: 'validation', retryable: false });
      reportProgress({ phase: 'library_batch_download', completed: index + 1, total, index, status: 'error' });
      continue;
    }
    const ids = batchResultIdentity(item);
    if (authError) {
      results.push({
        index,
        input: raw,
        ...ids,
        status: 'skipped',
        error: authError.message,
        errorCategory: 'auth',
        retryable: false,
      });
      reportProgress({ phase: 'library_batch_download', completed: index + 1, total, index, status: 'skipped' });
      continue;
    }
    try {
      const outcome = await withItemBudget(batchItemTimeoutMs(), () => retryBatchOperation(async () => {
        const target = await resolveBatchTarget(item, { resolveDuplicates: true });
        if (target.notFound) return { notFound: target };
        const result = await downloadLiterature({
          detailPath: target.detailPath,
          source: item.source || source,
          filename: item.filename,
          directory: item.directory || directory,
        });
        return { target, result };
      }, { authProbe: true }));
      if (outcome.notFound) {
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'not_found',
          query: outcome.notFound.query,
          ...(outcome.notFound.reason ? { reason: outcome.notFound.reason } : {}),
          ...(outcome.notFound.conflict ? { conflict: outcome.notFound.conflict } : {}),
          candidates: outcome.notFound.candidates || [],
        });
      } else {
        results.push({
          index,
          input: raw,
          ...ids,
          detailPath: outcome.target.detailPath,
          ...outcome.result,
        });
      }
    } catch (error) {
      if (isCancelledError(error)) {
        cancelledError = error;
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'cancelled',
          error: error.message,
          errorCategory: 'cancelled',
          retryable: false,
        });
      } else if (isAuthenticationFailure(error)) {
        authError = error;
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'auth_error',
          error: error.message,
          errorCategory: 'auth',
          retryable: false,
        });
      } else {
        const transient = isTransientDetailFailure(error);
        results.push({
          index,
          input: raw,
          ...ids,
          status: 'error',
          error: error.message,
          errorCategory: classifyError(error),
          ...(transient ? { retryable: true } : { retryable: false }),
        });
      }
    }
    reportProgress({
      phase: 'library_batch_download',
      completed: index + 1,
      total,
      index,
      status: results[results.length - 1]?.status,
    });
    if (index < items.length - 1) {
      try {
        await delay(600);
      } catch (error) {
        if (isCancelledError(error)) cancelledError = error;
        else throw error;
      }
    }
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  const remaining = remainingEntriesOf(results);
  return {
    total: results.length,
    downloaded: count('downloaded'),
    manualActionRequired: count('manual_action_required'),
    sourceUnavailable: count('source_unavailable'),
    notFound: count('not_found'),
    completed: results.length - remaining.length,
    remaining: remaining.length,
    resumeFrom: remaining.length ? remaining[0].index : null,
    cancelled: count('cancelled'),
    errors: results.filter((result) => ['error', 'auth_error', 'skipped', 'cancelled'].includes(result.status)).length,
    results,
  };
}

export async function login() {
  const channel = process.env.NUDT_MCP_BROWSER;
  const browser = await chromium.launch({ headless: false, ...(channel ? { channel } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    context.setDefaultTimeout(30_000);
    context.setDefaultNavigationTimeout(60_000);
    const page = await context.newPage();
    await page.goto(LIBRARY_HOME, { waitUntil: 'domcontentloaded' });
    console.log('\n请在打开的浏览器中完成国防科技大学统一认证。MCP 不会读取或保存你的密码。');
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    await readline.question('登录成功并看到图书馆首页后，回到终端按 Enter 继续... ');
    readline.close();
    if ((await page.getByText('退出登录', { exact: true }).count()) === 0) {
      throw new AuthenticationError('尚未检测到登录状态。请重新运行 nudt-tools-mcp login，完成登录后再按 Enter。');
    }

    console.log('正在初始化超星发现会话...');
    await page.getByPlaceholder('请输入你的搜索内容').fill('retrieval augmented generation');
    const popupPromise = context.waitForEvent('page', { timeout: 30_000 });
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    const discovery = await popupPromise;
    await discovery.waitForLoadState('domcontentloaded');
    await discovery.waitForSelector('.zyList', { timeout: 30_000 });
    const state = await context.storageState();
    state.userAgent = await page.evaluate(() => navigator.userAgent);
    await writeSession(state);
    console.log(`登录成功。会话已保存到 ${sessionFile()}（仅当前操作系统用户可读写）。`);
  } finally {
    await browser.close();
  }
}

export async function logout() {
  await rm(sessionFile(), { force: true });
  return { loggedOut: true, sessionFile: sessionFile(), dataDirectory: dataDirectory() };
}

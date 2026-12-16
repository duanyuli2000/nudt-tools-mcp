import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DISCOVERY_ORIGIN, LIBRARY_HOME, dataDirectory, downloadDirectory, sessionFile } from './config.js';

const DETAIL_PATH = /^\/detail_[a-zA-Z0-9]+$/;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;

export class AuthenticationError extends Error {
  constructor(message = '图书馆登录状态不可用，请运行 nudt-mcp login 重新登录。') {
    super(message);
    this.name = 'AuthenticationError';
  }
}

export function validateDetailPath(value) {
  if (typeof value !== 'string' || !DETAIL_PATH.test(value)) {
    throw new Error('detailPath 必须是检索结果返回的 /detail_... 路径。');
  }
  return value;
}

export function sanitizeFilename(value) {
  const cleaned = String(value || 'paper.pdf')
    .replace(/[\\/\0-\x1f\x7f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160);
  return cleaned || 'paper.pdf';
}

const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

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
  const temporary = `${destination}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await rename(temporary, destination);
  await chmod(destination, 0o600);
}

export class HttpSession {
  constructor(storageState, options = {}) {
    this.storageState = storageState;
    this.userAgent = storageState.userAgent || process.env.NUDT_MCP_USER_AGENT || DEFAULT_USER_AGENT;
    this.dispatcher = options.dispatcher;
    this.dispatcherFor = options.dispatcherFor;
    this.jar = new CookieJar();
  }

  async initialize() {
    for (const cookie of this.storageState.cookies) {
      const host = cookie.domain.replace(/^\./, '');
      const parts = [
        `${cookie.name}=${cookie.value}`,
        `Domain=${cookie.domain}`,
        `Path=${cookie.path || '/'}`,
      ];
      if (cookie.expires > 0) parts.push(`Expires=${new Date(cookie.expires * 1000).toUTCString()}`);
      if (cookie.secure) parts.push('Secure');
      if (cookie.httpOnly) parts.push('HttpOnly');
      if (cookie.sameSite) parts.push(`SameSite=${cookie.sameSite}`);
      const scheme = cookie.secure === false ? 'http' : 'https';
      await this.jar.setCookie(parts.join('; '), `${scheme}://${host}/`);
    }
    return this;
  }

  async userId() {
    const cookies = await this.jar.getCookies(DISCOVERY_ORIGIN);
    return cookies.find((cookie) => cookie.key === '_uid')?.value;
  }

  async request(input, options = {}) {
    let url = new URL(input, DISCOVERY_ORIGIN);
    if (url.protocol === 'http:' && options.upgradeHttps?.includes(url.hostname)) url.protocol = 'https:';
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只允许 HTTP(S) 请求。');
    let method = options.method || 'GET';
    let body = options.body;

    for (let redirects = 0; redirects < 12; redirects += 1) {
      const headers = new Headers(options.headers);
      if (!headers.has('user-agent')) headers.set('user-agent', this.userAgent);
      if (!headers.has('accept')) headers.set('accept', 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8');
      if (!headers.has('accept-language')) headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
      const cookie = await this.jar.getCookieString(url);
      if (cookie) headers.set('cookie', cookie);
      headers.delete('host');
      headers.delete('content-length');

      const response = await fetch(url, {
        ...options,
        method,
        body,
        headers,
        redirect: 'manual',
        dispatcher: options.dispatcher ?? this.dispatcherFor?.(url) ?? this.dispatcher,
        signal: options.signal || AbortSignal.timeout(options.timeout || 45_000),
      });
      for (const setCookie of response.headers.getSetCookie()) {
        await this.jar.setCookie(setCookie, url).catch(() => {});
      }
      if (options.onResponse) await options.onResponse(response, url);

      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      url = new URL(location, url);
      if (url.protocol === 'http:' && options.upgradeHttps?.includes(url.hostname)) url.protocol = 'https:';
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('全文站点返回了不支持的跳转协议。');
      if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      await response.body?.cancel();
    }
    throw new Error('HTTP 重定向次数过多。');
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
        domain: cookie.domain,
        path: cookie.path || '/',
        expires: cookie.expires && cookie.expires !== 'Infinity' ? new Date(cookie.expires).getTime() / 1000 : -1,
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
    if (!storageState) throw new AuthenticationError('尚未登录。请先运行 nudt-mcp login。');
    const session = await new HttpSession(storageState).initialize();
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

export function parseSearchResults(html, query, limit = 10) {
  const $ = cheerio.load(html);
  const bodyText = clean($('body').text());
  const totalMatch = bodyText.match(/返回\s*([\d,]+)\s*条结果/);
  const results = [];
  $('.zyList').slice(0, limit).each((_, element) => {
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
    results.push({
      id: heading.attr('data-id') || null,
      type: clean(heading.find('.col6').first().text()).replace(/^\[|\]$/g, ''),
      title: clean(anchor.text()),
      detailPath,
      authors: fields['作者'] || null,
      source: fields['出处'] || null,
      keywords: fields['关键词'] || null,
      abstract: fields['摘要'] || null,
      indexes: card.find('.FindLabel').map((__, label) => clean($(label).text())).get().filter(Boolean),
      fullText: card.find('.mountItems a').map((__, link) => ({
        source: clean($(link).text()),
        url: new URL($(link).attr('href'), DISCOVERY_ORIGIN).href,
      })).get().filter((link) => link.source),
    });
  });
  return { query, total: totalMatch ? Number(totalMatch[1].replaceAll(',', '')) : null, results, count: results.length };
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
  if (!heading) throw new Error('未解析到文献详情；请检查 detailPath 或重新登录。');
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
    const response = await session.request(discoveryUrl('/s', 'nudt', await session.userId()));
    const html = await response.text();
    const authenticated = response.status !== 403 && !html.includes('没有权限请求该地址')
      && /返回\s*[\d,]+\s*条结果|欢迎来自国防科技大学/.test(clean(cheerio.load(html)('body').text()));
    return {
      authenticated,
      reason: authenticated ? undefined : 'session_expired',
      sessionFile: sessionFile(),
      cookieCount: storageState.cookies.length,
      message: authenticated ? '当前会话可用（HTTP 请求验证）。' : '会话已失效，请运行 nudt-mcp login。',
    };
  });
}

export async function searchLiterature({ query, limit = 10 }) {
  const normalizedQuery = String(query || '').trim();
  if (!normalizedQuery) throw new Error('query 不能为空。');
  if (normalizedQuery.length > 300) throw new Error('query 不能超过 300 个字符。');
  const resultLimit = Math.max(1, Math.min(15, Number(limit) || 10));
  return withSession(async (session) => {
    const response = await session.request(discoveryUrl('/s', normalizedQuery, await session.userId()));
    const html = await response.text();
    if (response.status === 401 || response.status === 403 || html.includes('没有权限请求该地址')) {
      throw new AuthenticationError();
    }
    const payload = parseSearchResults(html, normalizedQuery, resultLimit);
    const bodyText = clean(cheerio.load(html)('body').text());
    if (payload.results.length === 0 && !/没有找到|找到\s*0|返回\s*0\s*条结果|暂无/.test(bodyText)) {
      throw new Error('未解析到检索结果；网站结构可能已变化，或当前会话需要重新登录。');
    }
    return payload;
  });
}

async function requestDetail(session, detailPath) {
  validateDetailPath(detailPath);
  const response = await session.request(`${DISCOVERY_ORIGIN}${detailPath}`);
  const html = await response.text();
  if (response.status === 401 || response.status === 403 || html.includes('没有权限请求该地址')) {
    throw new AuthenticationError();
  }
  return parseLiteratureDetail(html, detailPath);
}

export async function getLiteratureDetails({ detailPath }) {
  return withSession(async (session) => requestDetail(session, detailPath));
}

export async function unusedDestination(filename) {
  const directory = downloadDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const safe = sanitizeFilename(filename);
  const extension = extname(safe);
  const base = safe.slice(0, safe.length - extension.length);
  let candidate = join(directory, safe);
  for (let index = 2; await exists(candidate); index += 1) candidate = join(directory, `${base}-${index}${extension}`);
  return candidate;
}

export function contentDispositionFilename(header) {
  if (!header) return null;
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.replace(/^"|"$/g, '')); } catch {}
  }
  return header.match(/filename="([^"]+)"/i)?.[1] || header.match(/filename=([^;]+)/i)?.[1]?.trim() || null;
}

function htmlDownloadTarget(html, baseUrl) {
  const $ = cheerio.load(html);
  let target = null;
  const refresh = $('meta[http-equiv="refresh" i]').attr('content');
  if (refresh) target = refresh.match(/url\s*=\s*['"]?([^'";]+)/i)?.[1];
  if (!target) {
    const direct = $('a[href]').filter((_, link) => {
      const href = $(link).attr('href') || '';
      return /\.pdf(?:$|\?)/i.test(href) || /下载|download/i.test(clean($(link).text()));
    }).first().attr('href');
    if (direct && !direct.startsWith('javascript:')) target = direct;
  }
  if (!target) target = $('embed[src*=".pdf" i], iframe[src*=".pdf" i], object[data*=".pdf" i]').first().attr('src')
    || $('object[data*=".pdf" i]').first().attr('data');
  if (!target) return null;
  const url = new URL(target, baseUrl);
  return ['http:', 'https:'].includes(url.protocol) ? url : null;
}

export async function responseBuffer(response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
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

export async function downloadLiterature({ detailPath, source = 'PDF', filename }) {
  validateDetailPath(detailPath);
  return withSession(async (session) => {
    const detail = await requestDetail(session, detailPath);
    const normalizedSource = String(source).trim().toLowerCase();
    const link = detail.fullText.find((item) => item.source.toLowerCase() === normalizedSource)
      || detail.fullText.find((item) => item.source.toLowerCase().includes(normalizedSource));
    if (!link) {
      return {
        status: 'source_unavailable',
        title: detail.title,
        availableSources: detail.fullText.map((item) => item.source),
        message: '该文献没有此全文来源。请从 availableSources 中选择，或通过文献传递获取。',
      };
    }

    const referer = `${DISCOVERY_ORIGIN}${detailPath}`;
    let response = await session.request(link.url, { headers: { referer } });
    let contentType = response.headers.get('content-type') || '';
    for (let step = 0; step < 3 && /text\/html|application\/xhtml/i.test(contentType); step += 1) {
      const html = await response.text();
      const target = htmlDownloadTarget(html, response.url);
      if (!target) {
        return {
          status: 'manual_action_required',
          title: detail.title,
          source: link.source,
          landingUrl: response.url,
          message: '全文站点返回网页而非文件，可能需要人工登录、验证码或额外点击。请打开 landingUrl 按页面提示操作。',
        };
      }
      response = await session.request(target, { headers: { referer: response.url, accept: 'application/pdf,*/*' } });
      contentType = response.headers.get('content-type') || '';
    }

    if (!response.ok) {
      return {
        status: 'manual_action_required',
        title: detail.title,
        source: link.source,
        landingUrl: response.url,
        httpStatus: response.status,
        message: `全文站点返回 HTTP ${response.status}，请打开 landingUrl 检查权限或按页面提示操作。`,
      };
    }
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_DOWNLOAD_BYTES) throw new Error('文件超过 150 MiB 安全上限，请通过全文页面下载。');
    const buffer = await responseBuffer(response);
    const isPdf = buffer.subarray(0, 5).toString() === '%PDF-';
    const looksLikeHtml = /^\s*(?:<!doctype\s+html|<html)/i.test(buffer.subarray(0, 500).toString());
    if (!isPdf && (looksLikeHtml || /text\/html|application\/xhtml|json/i.test(contentType))) {
      return {
        status: 'manual_action_required',
        title: detail.title,
        source: link.source,
        landingUrl: response.url,
        message: '全文站点没有返回可保存的文件，可能需要人工验证。请打开 landingUrl 按页面提示操作。',
      };
    }

    const suggested = contentDispositionFilename(response.headers.get('content-disposition'))
      || (isPdf ? `${detail.title}.pdf` : 'paper.bin');
    let requestedName = filename ? sanitizeFilename(filename) : sanitizeFilename(suggested);
    if (filename && !extname(requestedName) && extname(suggested)) requestedName += extname(suggested);
    const destination = await unusedDestination(requestedName);
    await writeFile(destination, buffer, { flag: 'wx' });
    return { status: 'downloaded', title: detail.title, source: link.source, path: destination, bytes: buffer.length };
  });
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
      throw new AuthenticationError('尚未检测到登录状态。请重新运行 nudt-mcp login，完成登录后再按 Enter。');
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

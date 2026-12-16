import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { sessionFile } from './config.js';
import {
  cookieIdentity,
  isChallengeUrl,
  isStrongChallengeText,
  mergeLibraryVerificationCookies,
  normalizeCookieRecord,
} from './library.js';
import { gatewayFilePaths, mergeGatewayVerificationCookies } from './gateway.js';
import { resolveVerificationReference } from './verification-store.js';
import { displayUrl } from './sanitize.js';

export const VERIFY_TRUSTED_DOMAINS = [
  'nudt.edu.cn', 'chaoxing.com', 'openathens.net', 'openathens.org',
  'elsevier.com', 'sciencedirect.com', 'springer.com', 'springerlink.com',
  'springernature.com', 'ieee.org', 'acm.org', 'wiley.com', 'tandfonline.com',
  'sagepub.com', 'nature.com', 'oup.com', 'cambridge.org', 'wanfangdata.com.cn',
  'cnki.net', 'cnki.com.cn', 'cqvip.com', 'engineeringvillage.com',
  'webofscience.com', 'clarivate.com', 'scopus.com', 'proquest.com',
  'ebsco.com', 'jstor.org', 'acs.org', 'rsc.org', 'iop.org', 'aps.org',
  'aip.org', 'science.org', 'cell.com', 'siam.org', 'ncbi.nlm.nih.gov',
  'aaai.org', 'iospress.nl', 'neurips.cc', 'arxiv.org', 'europepmc.org',
  'plos.org', 'frontiersin.org', 'mdpi.com', 'biorxiv.org', 'medrxiv.org',
];

function hostMatches(hostname, domains) {
  const host = String(hostname || '').toLowerCase();
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function validateVerificationUrl(value, { allowedHosts = VERIFY_TRUSTED_DOMAINS } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('请提供 verificationUrl 或 landingUrl。');
  }
  const raw = value.trim();
  if (raw.length > 2048) throw new Error('verificationUrl 过长。');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('verificationUrl 不是有效的网址。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('验证小窗只支持 HTTP(S) 网址。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('verificationUrl 不能包含用户名或密码。');
  }
  if (!hostMatches(parsed.hostname, allowedHosts)) {
    throw new Error(`验证小窗只允许打开受信任的文献/认证站点，不接受该主机：${parsed.hostname}。`);
  }
  return parsed;
}

function safeDisplayUrl(value) {
  return displayUrl(value) || '[invalid-url]';
}

function pathLookup(name) {
  const pathValue = process.env.PATH || '';
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function findBrowserExecutable(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.NUDT_MCP_VERIFY_BROWSER) candidates.push(process.env.NUDT_MCP_VERIFY_BROWSER);
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    );
  } else if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge',
      pathLookup('google-chrome'), pathLookup('google-chrome-stable'), pathLookup('chromium'),
      pathLookup('chromium-browser'), pathLookup('microsoft-edge'),
    );
  }
  try {
    candidates.push(chromium.executablePath());
  } catch {}
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export function normalizeInjectedCookie(cookie) {
  if (!cookie || typeof cookie !== 'object') return null;
  const rawDomain = String(cookie.domain || '').trim();
  const hostOnly = cookie.hostOnly !== undefined
    ? Boolean(cookie.hostOnly)
    : !rawDomain.startsWith('.');
  const normalized = normalizeCookieRecord({ ...cookie, hostOnly });
  if (!normalized) return null;
  if (normalized.expires > 0 && normalized.expires * 1000 < Date.now()) return null;
  return normalized;
}

function cookieKey(cookie) {
  return cookieIdentity(cookie);
}

function toPlaywrightCookie(cookie) {
  const normalized = normalizeInjectedCookie(cookie);
  if (!normalized) return null;
  const result = {
    name: normalized.name,
    value: normalized.value,
    domain: normalized.hostOnly ? normalized.domain : `.${normalized.domain}`,
    path: normalized.path,
    httpOnly: normalized.httpOnly,
    secure: normalized.secure,
  };
  if (normalized.expires > 0) result.expires = normalized.expires;
  if (['Strict', 'Lax', 'None'].includes(normalized.sameSite)) result.sameSite = normalized.sameSite;
  return result;
}

export function filterVerificationCookies(cookies = [], { allowedHosts = VERIFY_TRUSTED_DOMAINS } = {}) {
  const byKey = new Map();
  for (const cookie of cookies) {
    const normalized = normalizeInjectedCookie(cookie);
    if (!normalized) continue;
    if (!hostMatches(normalized.domain, allowedHosts)) continue;
    byKey.set(cookieKey(normalized), normalized);
  }
  return [...byKey.values()];
}

export function collectInjectCookies(libraryState, gatewayState, targets, { allowedHosts = VERIFY_TRUSTED_DOMAINS } = {}) {
  const stateForTarget = {
    library: libraryState,
    gateway: gatewayState,
  };
  const byKey = new Map();
  for (const targetName of targets) {
    const state = stateForTarget[targetName];
    if (!state) continue;
    for (const cookie of state.cookies || []) {
      const normalized = normalizeInjectedCookie(cookie);
      if (!normalized) continue;
      if (!hostMatches(normalized.domain, allowedHosts)) continue;
      const key = cookieKey(normalized);
      if (!byKey.has(key)) byKey.set(key, normalized);
    }
  }
  return [...byKey.values()];
}

function cookieValueChanged(previous, next) {
  return previous.value !== next.value
    || Number(previous.expires) !== Number(next.expires)
    || Boolean(previous.hostOnly) !== Boolean(next.hostOnly)
    || Boolean(previous.httpOnly) !== Boolean(next.httpOnly)
    || Boolean(previous.secure) !== Boolean(next.secure)
    || String(previous.sameSite || '') !== String(next.sameSite || '');
}

export function computeVerificationCookieDelta(baseline = [], finalCookies = []) {
  const baselineMap = new Map();
  for (const cookie of baseline) {
    const normalized = normalizeInjectedCookie(cookie);
    if (normalized) baselineMap.set(cookieKey(normalized), normalized);
  }
  const finalMap = new Map();
  for (const cookie of finalCookies) {
    const normalized = normalizeInjectedCookie(cookie);
    if (normalized) finalMap.set(cookieKey(normalized), normalized);
  }
  const changes = [];
  for (const [key, cookie] of finalMap) {
    const previous = baselineMap.get(key);
    if (!previous || cookieValueChanged(previous, cookie)) changes.push(cookie);
  }
  const removeKeys = [];
  for (const key of baselineMap.keys()) {
    if (!finalMap.has(key)) removeKeys.push(key);
  }
  return { changes, removeKeys };
}

async function waitForDebugPort(profileDirectory, child, getSpawnError, timeoutMs = 15_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const spawnError = getSpawnError();
    if (spawnError) {
      throw new Error(`无法启动本地验证窗口：${spawnError.message}`);
    }
    if (child.exitCode !== null) {
      throw new Error(`本地验证窗口启动失败（退出码 ${child.exitCode}）；请确认本机有可用的图形桌面与 Chrome/Chromium。`);
    }
    try {
      const lines = (await readFile(join(profileDirectory, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0 && lines[1]) {
        return `ws://127.0.0.1:${port}${lines[1]}`;
      }
    } catch {}
    await delay(50);
  }
  throw new Error('等待本地浏览器调试端口超时。');
}

function launchArgs(profileDirectory, { headless }) {
  const args = [
    `--user-data-dir=${profileDirectory}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter',
    '--window-size=560,760',
    '--remote-debugging-port=0',
    '--app=about:blank',
  ];
  if (headless) args.unshift('--headless=new');
  return args;
}

async function closeResources(browser, child, profileDirectory) {
  if (browser) {
    try { await Promise.race([browser.close(), delay(2500)]); } catch {}
  }
  if (child && child.exitCode === null) {
    try { child.kill('SIGTERM'); } catch {}
    for (let index = 0; index < 15 && child.exitCode === null; index += 1) await delay(100);
  }
  if (child && child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
  }
  await rm(profileDirectory, { recursive: true, force: true }).catch(() => {});
}

export async function openVerificationWindow({
  url,
  timeoutSeconds = 240,
  session = 'auto',
  allowedHosts = VERIFY_TRUSTED_DOMAINS,
  headless = false,
  browserExecutable,
  timeoutMs: timeoutOverride,
  pollIntervalMs = 750,
  settleDelayMs = 1200,
}) {
  const startedAt = Date.now();
  const target = validateVerificationUrl(url, { allowedHosts });
  if (!['auto', 'library', 'gateway'].includes(session)) {
    throw new Error('session 只能是 auto、library 或 gateway。');
  }
  const timeoutMs = timeoutOverride ?? Math.min(600, Math.max(5, Number(timeoutSeconds) || 240)) * 1000;
  const libraryPath = sessionFile();
  const gatewayPath = gatewayFilePaths().sessionFile;
  const libraryState = await readJsonIfExists(libraryPath);
  const gatewayState = await readJsonIfExists(gatewayPath);
  const libraryReady = Boolean(libraryState?.cookies);
  const gatewayReady = Boolean(gatewayState?.cookies);
  const ieeeSite = hostMatches(target.hostname, ['ieee.org']);
  let targets;
  if (session === 'library') {
    if (!libraryReady) throw new Error('尚未保存图书馆登录会话，请先运行 nudt-tools-mcp login。');
    targets = ['library'];
  } else if (session === 'gateway') {
    if (!gatewayReady) throw new Error('尚未配置数字资源网关会话，请先运行 nudt-tools-mcp gateway-login。');
    targets = ['gateway'];
  } else if (ieeeSite && gatewayReady) {
    targets = libraryReady ? ['library', 'gateway'] : ['gateway'];
  } else if (libraryReady) {
    targets = ['library'];
  } else if (gatewayReady) {
    targets = ['gateway'];
  } else {
    throw new Error('尚未保存可用的登录会话，请先运行 nudt-tools-mcp login 或 nudt-tools-mcp gateway-login。');
  }

  const executable = findBrowserExecutable(browserExecutable);
  if (!executable) {
    throw new Error('未找到 Chrome/Chromium 可执行文件，无法打开本地验证小窗；可设置 NUDT_MCP_VERIFY_BROWSER 指向浏览器路径。');
  }

  const profileDirectory = await mkdtemp(join(tmpdir(), 'nudt-verify-'));
  let spawnError = null;
  const child = spawn(executable, launchArgs(profileDirectory, { headless }), { stdio: 'ignore' });
  child.on('error', (error) => { spawnError = error; });
  let browser = null;
  let context = null;
  let page = null;
  let status = 'cancelled';
  let sawChallenge = false;
  let lastTitle = '';
  let lastCookies = [];
  let cookieSnapshotObserved = false;
  let injectCookies = [];
  // Baseline updated after browser cookies are injected.
  let userAgent = undefined;
  let disconnected = false;

  try {
    const wsUrl = await waitForDebugPort(profileDirectory, child, () => spawnError);
    browser = await chromium.connectOverCDP(wsUrl, { timeout: 15_000 });
    browser.on('disconnected', () => { disconnected = true; });
    context = browser.contexts()[0];
    if (!context) throw new Error('无法连接到本地验证窗口。');
    page = context.pages().find((candidate) => !candidate.isClosed()) || await context.newPage();
    page.on('close', () => { disconnected = true; });

    injectCookies = collectInjectCookies(libraryState, gatewayState, targets, { allowedHosts });
    const playwrightCookies = injectCookies.map(toPlaywrightCookie).filter(Boolean);
    if (playwrightCookies.length) {
      try { await context.addCookies(playwrightCookies); } catch {}
    }
    userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
    let downloadDetected = false;
    try { page.on('download', () => { downloadDetected = true; }); } catch {}

    try {
      await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    } catch {}

    const deadline = Date.now() + timeoutMs;
    let clearStreak = 0;
    while (Date.now() < deadline) {
      if (disconnected || page.isClosed()) { status = 'cancelled'; break; }
      let info = null;
      try {
        info = await Promise.race([
          page.evaluate(() => {
            const text = document.body?.innerText || document.body?.textContent || '';
            return {
              readyState: document.readyState,
              title: document.title || '',
              body: text.slice(0, 2000),
              bodyLength: text.length,
              hasWidget: Boolean(document.querySelector(
                'iframe[src*="challenges.cloudflare.com"], iframe[src*="captcha"], iframe[src*="turnstile"], '
                + 'input[name*="captcha" i], img[src*="captcha" i], [id*="turnstile" i], [class*="turnstile" i]',
              )),
              url: location.href,
            };
          }),
          delay(2000).then(() => null),
        ]);
      } catch {
        info = null;
      }
      try {
        const cookiesNow = await Promise.race([context.cookies(), delay(2000).then(() => null)]);
        if (cookiesNow) {
          lastCookies = cookiesNow;
          cookieSnapshotObserved = true;
        }
      } catch {}
      if (!info) {
        if (disconnected) { status = 'cancelled'; break; }
        await delay(pollIntervalMs);
        continue;
      }
      const currentUrl = info.url || page.url();
      lastTitle = String(info.title || '').replace(/\s+/g, ' ').trim();
      const bodyLength = Number(info.bodyLength ?? String(info.body || '').length);
      const transientWait = /please wait|redirecting|正在跳转|正在加载/i.test(lastTitle) && bodyLength < 500;
      const shortChallengeText = bodyLength < 1200
        && /captcha|验证码|人机验证|安全验证|安全校验|人机身份验证|拖动滑块|滑动验证|robot|verify you are|are you human|security check|making sure you['’]re not a bot|正在确认你是不是机器人|preparing to download|proof of work|proof-of-work/i.test(`${lastTitle} ${info.body}`);
      const challenge = isChallengeUrl(currentUrl)
        || isStrongChallengeText(`${lastTitle} ${info.body}`)
        || shortChallengeText
        || Boolean(info.hasWidget);
      const blank = /^(?:about:blank|chrome:\/\/newtab)/i.test(currentUrl)
        || (info.readyState === 'loading' && !String(info.body || '').trim());
      if (challenge) {
        sawChallenge = true;
        clearStreak = 0;
      } else if (transientWait || blank) {
        clearStreak = 0;
      } else {
        clearStreak += 1;
      }
      if (downloadDetected || clearStreak >= 3) {
        status = 'completed';
        break;
      }
      await delay(pollIntervalMs);
    }
    if (status === 'cancelled' && !disconnected && Date.now() >= deadline) status = 'timeout';
    if (status === 'completed') {
      await delay(settleDelayMs);
      try {
        const cookiesAfter = await context.cookies();
        if (cookiesAfter) {
          lastCookies = cookiesAfter;
          cookieSnapshotObserved = true;
        }
      } catch {}
      userAgent = await page.evaluate(() => navigator.userAgent).catch(() => userAgent);
    } else if (!disconnected && page && !page.isClosed()) {
      try {
        const cookiesNow = await context.cookies();
        if (cookiesNow) {
          lastCookies = cookiesNow;
          cookieSnapshotObserved = true;
        }
      } catch {}
    }
  } catch (error) {
    // Launch/connection errors are returned as a structured result when a window could not be opened.
    if (!browser) throw error;
    status = 'cancelled';
  } finally {
    await closeResources(browser, child, profileDirectory);
  }

  const incoming = cookieSnapshotObserved
    ? filterVerificationCookies(lastCookies, { allowedHosts })
    : [];
  const { changes, removeKeys } = cookieSnapshotObserved
    ? computeVerificationCookieDelta(injectCookies, incoming)
    : { changes: [], removeKeys: [] };
  const sessionsUpdated = [];
  let cookiesUpdated = 0;
  let cookiesRemoved = 0;
  if (changes.length || removeKeys.length) {
    if (targets.includes('library') && libraryReady) {
      const result = await mergeLibraryVerificationCookies(changes, { userAgent, removeKeys });
      if (!result.skipped && ((result.updated || 0) > 0 || (result.removed || 0) > 0)) {
        sessionsUpdated.push('library');
        cookiesUpdated += result.updated || 0;
        cookiesRemoved += result.removed || 0;
      }
    }
    if (targets.includes('gateway') && gatewayReady) {
      const result = await mergeGatewayVerificationCookies(changes, { userAgent, removeKeys });
      if (!result.skipped && ((result.updated || 0) > 0 || (result.removed || 0) > 0)) {
        sessionsUpdated.push('gateway');
        cookiesUpdated += result.updated || 0;
        cookiesRemoved += result.removed || 0;
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  let message;
  let nextStep;
  if (status === 'completed') {
    message = cookiesUpdated > 0
      ? `验证小窗检测到页面已完成验证并自动关闭；已把 ${cookiesUpdated} 个新 Cookie 写回本地会话。`
      : '验证小窗检测到页面已完成验证并自动关闭；未发现需要更新的新 Cookie。';
    nextStep = '重新调用 library_download（保持原 detailPath/source）或 gateway_download_ieee（保持原 documentId）继续下载。';
  } else if (status === 'timeout') {
    message = cookiesUpdated > 0
      ? `等待人机验证超时（${Math.round(timeoutMs / 1000)} 秒），小窗已关闭；窗口内产生的新 Cookie 已写回本地会话，可直接重试下载。`
      : `等待人机验证超时（${Math.round(timeoutMs / 1000)} 秒），小窗已关闭；未检测到新 Cookie。`;
    nextStep = '可直接重试原下载或再次调用 human_verify；程序不会自动解题或绕过验证。';
  } else if (cookiesUpdated > 0) {
    message = `验证小窗已关闭；窗口内产生的 ${cookiesUpdated} 个新 Cookie 已写回本地会话，可直接重试原下载。如仍要求验证，请再次调用 human_verify。`;
    nextStep = '重新调用原下载工具；若仍返回 verification_required，再次调用 human_verify。';
  } else {
    message = '验证小窗已关闭（未检测到验证完成，也未产生新 Cookie）；可再次调用 human_verify。';
    nextStep = '再次调用 human_verify 打开小窗并由用户本人完成验证；程序不会自动解题或绕过验证。';
  }
  return {
    status,
    message,
    url: safeDisplayUrl(target.href),
    ...(lastTitle ? { pageTitle: lastTitle.slice(0, 120) } : {}),
    session: targets.join('+'),
    sessionsUpdated,
    cookiesUpdated,
    cookiesRemoved,
    sawChallenge,
    elapsedMs,
    nextStep,
  };
}

export async function humanVerify({
  verificationId,
  url,
  verificationUrl,
  landingUrl,
  timeoutSeconds = 240,
  session = 'auto',
} = {}) {
  let resolvedUrl = url || verificationUrl || landingUrl;
  let resolvedId = verificationId ? String(verificationId).trim() : null;
  if (resolvedId) {
    const stored = await resolveVerificationReference(resolvedId);
    if (!stored) {
      throw new Error('verificationId 无效或已过期，请重新调用原下载工具获取新的 verificationId 或 verificationUrl。');
    }
    resolvedUrl = stored;
  } else if (resolvedUrl) {
    // Backward compatibility: a sanitized URL may resolve to the most recent
    // stored verification target (which still carries temporary tokens).
    const stored = await resolveVerificationReference(resolvedUrl);
    if (stored) resolvedUrl = stored;
  } else {
    throw new Error('请提供 verificationId 或 verificationUrl/landingUrl。');
  }
  const result = await openVerificationWindow({ url: resolvedUrl, timeoutSeconds, session });
  return {
    ...result,
    ...(resolvedId ? { verificationId: resolvedId } : {}),
  };
}
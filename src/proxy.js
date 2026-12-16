import { execFileSync } from 'node:child_process';
import { ProxyAgent } from 'undici';

const agents = new Map();
let systemProxyResolved = false;
let systemProxyValue = '';

function macOsSystemProxy() {
  if (process.platform !== 'darwin') return '';
  if (systemProxyResolved) return systemProxyValue;
  systemProxyResolved = true;
  try {
    const output = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const enabled = /HTTPSEnable\s*:\s*1/.test(output);
    if (!enabled) return systemProxyValue;
    const host = output.match(/HTTPSProxy\s*:\s*([^\s]+)/)?.[1];
    const port = output.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
    if (host && port) systemProxyValue = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  } catch {
    systemProxyValue = '';
  }
  return systemProxyValue;
}

function environmentProxy() {
  return process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy || '';
}

function isDomesticHost(hostname) {
  return hostname === 'nudt.edu.cn' || hostname.endsWith('.nudt.edu.cn')
    || hostname === 'chaoxing.com' || hostname.endsWith('.chaoxing.com');
}

export function proxyUrlFor(url) {
  const hostname = new URL(url).hostname;
  if (process.env.NUDT_MCP_PROXY !== undefined) {
    const value = process.env.NUDT_MCP_PROXY.trim();
    return value === 'direct' ? '' : value;
  }
  if (isDomesticHost(hostname)) return '';
  return environmentProxy() || macOsSystemProxy();
}

export function proxyDispatcherFor(url) {
  const proxy = proxyUrlFor(url);
  if (!proxy) return undefined;
  if (!agents.has(proxy)) agents.set(proxy, new ProxyAgent(proxy));
  return agents.get(proxy);
}
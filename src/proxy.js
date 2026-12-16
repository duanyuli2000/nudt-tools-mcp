import { execFileSync } from 'node:child_process';
import { ProxyAgent } from 'undici';

let cachedDispatcher;
let resolved = false;

function macOsSystemProxy() {
  if (process.platform !== 'darwin') return '';
  try {
    const output = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const enabled = /HTTPSEnable\s*:\s*1/.test(output);
    if (!enabled) return '';
    const host = output.match(/HTTPSProxy\s*:\s*([^\s]+)/)?.[1];
    const port = output.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
    return host && port ? `http://${host.includes(':') ? `[${host}]` : host}:${port}` : '';
  } catch {
    return '';
  }
}

export function proxyUrl() {
  if (process.env.NUDT_MCP_PROXY !== undefined) {
    const value = process.env.NUDT_MCP_PROXY.trim();
    return value === 'direct' ? '' : value;
  }
  const environment = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  return environment || macOsSystemProxy();
}

export function proxyDispatcher() {
  if (!resolved) {
    const url = proxyUrl();
    cachedDispatcher = url ? new ProxyAgent(url) : undefined;
    resolved = true;
  }
  return cachedDispatcher;
}

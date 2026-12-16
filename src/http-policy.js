import { isIP } from 'node:net';

export const TRUSTED_FLOW_HOSTS = [
  'nudt.edu.cn', 'chaoxing.com', 'openathens.net', 'openathens.org', 'elsevier.com', 'sciencedirect.com',
  'springer.com', 'springernature.com', 'acm.org', 'ieee.org', 'ieeexplore.ieee.org',
  'wiley.com', 'tandfonline.com', 'sagepub.com', 'nature.com', 'oup.com', 'cambridge.org',
  'iospress.nl', 'aaai.org', 'neurips.cc', 'ncbi.nlm.nih.gov', 'arxiv.org', 'europepmc.org',
  'plos.org', 'frontiersin.org', 'mdpi.com', 'biorxiv.org', 'medrxiv.org', 'doi.org',
];

export const SUBSCRIPTION_PUBLISHER_HOSTS = [
  'link.springer.com', 'springer.com', 'sciencedirect.com', 'linkinghub.elsevier.com',
  'ieeexplore.ieee.org', 'onlinelibrary.wiley.com', 'wiley.com', 'tandfonline.com',
  'sagepub.com', 'nature.com', 'academic.oup.com', 'oup.com', 'cambridge.org', 'dl.acm.org',
];

export const MAIL_ALLOWED_HOSTS = ['mail.nudt.edu.cn'];
export const IEEE_ALLOWED_HOSTS = ['ieeexplore.ieee.org'];

export function hostMatches(hostname, domains = []) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function ipv4ToInt(address) {
  return address.split('.').reduce((accumulator, part) => ((accumulator << 8) | Number(part)) >>> 0, 0);
}

const IPV4_PRIVATE_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => ({ base: ipv4ToInt(base), mask: bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0 }));

function isPublicIp(address) {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4ToInt(address);
    return !IPV4_PRIVATE_BLOCKS.some((block) => ((value & block.mask) >>> 0) === block.base);
  }
  if (family === 6) {
    const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
    if (normalized === '::' || normalized === '::1') return false;
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) return false;
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicIp(mapped[1]);
    return true;
  }
  return false;
}

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return true;
  if (isIP(host)) return !isPublicIp(host);
  if (!host.includes('.')) return true;
  return false;
}

export function isSafeExternalUrl(value, { allowHttp = true } = {}) {
  if (typeof value !== 'string' || !value.trim()) return false;
  let url;
  try { url = new URL(value.trim()); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (!allowHttp && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (isPrivateOrLocalHost(url.hostname)) return false;
  if (url.port && !['80', '443'].includes(url.port)) return false;
  return true;
}

export function sanitizeUrlForLog(value, base) {
  try {
    const url = base ? new URL(value, base) : new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

export function validateRequestUrl(url, options = {}, sessionPolicy = {}) {
  const target = url instanceof URL ? url : new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('只允许 HTTP(S) 请求。');
  if (target.username || target.password) throw new Error('请求地址不能包含用户名或密码。');
  const policies = [sessionPolicy || {}, options || {}];
  for (const policy of policies) {
    if (Array.isArray(policy.allowedHosts) && !hostMatches(target.hostname, policy.allowedHosts)) {
      throw new Error(`请求目标不在允许的域名范围内：${target.hostname}。`);
    }
    if (Array.isArray(policy.allowedOrigins) && !policy.allowedOrigins.includes(target.origin)) {
      throw new Error(`请求目标不在允许的来源范围内：${target.origin}。`);
    }
    if (policy.requireSafeExternal && !isSafeExternalUrl(target.href, { allowHttp: policy.allowHttp !== false })) {
      throw new Error(`请求目标不是安全的公网 HTTP(S) 地址：${target.hostname}。`);
    }
  }
  return target;
}

const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'origin', 'referer',
  'x-api-kay', 'x-sig', 'x-sig-ts', 'x-sig-nonce', 'x-xsrf-token', 'x-csrf-token',
  'x-requested-with', 'token',
]);

export function scrubCrossOriginHeaders(headers, fromUrl, toUrl) {
  let fromOrigin;
  let toOrigin;
  try {
    fromOrigin = new URL(fromUrl).origin;
    toOrigin = new URL(toUrl).origin;
  } catch {
    return false;
  }
  if (fromOrigin === toOrigin) return false;
  for (const name of [...headers.keys()]) {
    if (SENSITIVE_CROSS_ORIGIN_HEADERS.has(name.toLowerCase())) headers.delete(name);
  }
  return true;
}

import { createVerificationLink } from './verification-store.js';

const SENSITIVE_QUERY_PARAM = /(?:token|sig(?:nature)?|apikey|api_key|auth|authorization|sid|session|ticket|nonce|expires?|password|passwd|secret|code|state)/i;

export function displayUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return value;
  try {
    const url = new URL(value.trim());
    return `${url.origin}${url.pathname}`;
  } catch {
    return value;
  }
}

export function safePublicUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return value;
  try {
    const url = new URL(value.trim());
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.href;
  } catch {
    return value;
  }
}

export function sanitizeTextUrls(value) {
  if (typeof value !== 'string' || !value) return value;
  return value.replace(/https?:\/\/[^\s)"'<>]+/g, (candidate) => {
    try {
      const url = new URL(candidate);
      return `${url.origin}${url.pathname}`;
    } catch {
      return '[URL]';
    }
  });
}

export function sanitizeFullTextLinks(links = []) {
  return (Array.isArray(links) ? links : []).map((link) => ({
    ...link,
    ...(typeof link?.url === 'string' ? { url: displayUrl(link.url) } : {}),
  }));
}

export function sanitizeSearchPayload(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.results)) return payload;
  return {
    ...payload,
    results: payload.results.map((record) => ({
      ...record,
      ...(Array.isArray(record.fullText) ? { fullText: sanitizeFullTextLinks(record.fullText) } : {}),
    })),
  };
}

export async function presentDownloadResult(result) {
  if (!result || typeof result !== 'object') return result;
  const next = { ...result };
  const rawLanding = typeof next.landingUrl === 'string' && /^https?:\/\//i.test(next.landingUrl) ? next.landingUrl : null;
  const rawVerification = typeof next.verificationUrl === 'string' && /^https?:\/\//i.test(next.verificationUrl)
    ? next.verificationUrl
    : null;
  const realTarget = rawVerification || rawLanding;
  if (!next.verificationId && realTarget) {
    const id = await createVerificationLink(realTarget);
    if (id) next.verificationId = id;
  }
  if (typeof next.landingUrl === 'string') next.landingUrl = displayUrl(next.landingUrl);
  if (typeof next.verificationUrl === 'string') next.verificationUrl = displayUrl(next.verificationUrl);
  if (typeof next.paperPageUrl === 'string') next.paperPageUrl = safePublicUrl(next.paperPageUrl);
  if (typeof next.documentUrl === 'string') next.documentUrl = displayUrl(next.documentUrl);
  if (next.reason === 'verification_required' && next.verificationId) next.verificationTool = 'human_verify';
  if (typeof next.message === 'string') next.message = sanitizeTextUrls(next.message);
  if (typeof next.tokenNotice === 'string') next.tokenNotice = sanitizeTextUrls(next.tokenNotice);
  if (Array.isArray(next.attemptedSources)) {
    next.attemptedSources = next.attemptedSources.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const copy = { ...item };
      if (typeof copy.landingUrl === 'string') copy.landingUrl = displayUrl(copy.landingUrl);
      delete copy.verificationUrl;
      if (typeof copy.message === 'string') copy.message = sanitizeTextUrls(copy.message);
      return copy;
    });
  }
  return next;
}

const URL_FIELD_NAMES = new Set(['url', 'landingUrl', 'verificationUrl', 'finalUrl', 'location', 'documentUrl', 'pageUrl']);
const MESSAGE_FIELD_NAMES = new Set(['message', 'error', 'nextStep', 'tokenNotice']);

export function sanitizeMcpPayload(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeMcpPayload(item, seen));
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    if (key === 'input' || key === 'externalIds') {
      // Caller-supplied identifiers must round-trip verbatim (even if a field name matches a URL key).
      output[key] = entry;
    } else if (typeof entry === 'string' && URL_FIELD_NAMES.has(key)) {
      output[key] = displayUrl(entry);
    } else if (typeof entry === 'string' && key === 'paperPageUrl') {
      output[key] = safePublicUrl(entry);
    } else if (typeof entry === 'string' && MESSAGE_FIELD_NAMES.has(key)) {
      output[key] = sanitizeTextUrls(entry);
    } else {
      output[key] = sanitizeMcpPayload(entry, seen);
    }
  }
  return output;
}

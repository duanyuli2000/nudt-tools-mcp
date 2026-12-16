import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dataDirectory } from './config.js';

const STORE_FILE = 'verification-links.json';
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 100;

function storePath() {
  return join(dataDirectory(), STORE_FILE);
}

function ttlMs() {
  const value = Number(process.env.NUDT_MCP_VERIFY_LINK_TTL_MS);
  return Number.isFinite(value) && value >= 60_000 ? value : DEFAULT_TTL_MS;
}

async function readStore() {
  try {
    const parsed = JSON.parse(await readFile(storePath(), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.links && typeof parsed.links === 'object'
      ? parsed
      : { version: 1, links: {} };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, links: {} };
    return { version: 1, links: {} };
  }
}

async function writeStore(store) {
  const destination = storePath();
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, destination);
    await chmod(destination, 0o600);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

let queue = Promise.resolve();
function serialize(operation) {
  const result = queue.then(operation, operation);
  queue = result.then(() => {}, () => {});
  return result;
}

function prune(store) {
  const now = Date.now();
  for (const [id, entry] of Object.entries(store.links)) {
    if (!entry || !entry.url || !entry.expiresAt || entry.expiresAt <= now) delete store.links[id];
  }
  const entries = Object.entries(store.links);
  if (entries.length > MAX_ENTRIES) {
    entries.sort((left, right) => Number(left[1].createdAt) - Number(right[1].createdAt));
    for (const [id] of entries.slice(0, entries.length - MAX_ENTRIES)) delete store.links[id];
  }
  return store;
}

function sanitizedUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export async function createVerificationLink(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  return serialize(async () => {
    const store = prune(await readStore());
    const id = randomBytes(16).toString('hex');
    const now = Date.now();
    store.links[id] = {
      url,
      sanitized: sanitizedUrl(url),
      createdAt: now,
      expiresAt: now + ttlMs(),
    };
    await writeStore(prune(store));
    return id;
  }).catch(() => null);
}

export async function resolveVerificationReference(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const reference = value.trim();
  const isUrl = /^https?:\/\//i.test(reference);
  return serialize(async () => {
    const store = prune(await readStore());
    if (!isUrl && store.links[reference]) return store.links[reference].url;
    const sanitized = isUrl ? sanitizedUrl(reference) : reference;
    // Resolve either an exact stored URL or a sanitized URL (without its query
    // string) back to the newest matching stored verification target.
    let newest = null;
    for (const entry of Object.values(store.links)) {
      if (entry.url === reference || (sanitized && entry.sanitized === sanitized)) {
        if (!newest || entry.createdAt > newest.createdAt) newest = entry;
      }
    }
    if (newest) return newest.url;
    return isUrl ? reference : null;
  }).catch(() => null);
}

export async function clearVerificationLinks() {
  await serialize(async () => {
    await rm(storePath(), { force: true });
  });
}

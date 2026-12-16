import { normalizeDoi, normalizeDoiForMatch, normalizeTitle } from './metadata.js';

const YEAR_PATTERN = /\b(19|20)\d{2}\b/;

export function extractYear(value) {
  if (value === undefined || value === null) return null;
  const match = String(value).match(YEAR_PATTERN);
  return match ? Number(match[0]) : null;
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeNameWord(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function authorText(entry) {
  if (entry === undefined || entry === null) return '';
  if (typeof entry === 'string') return entry;
  if (typeof entry === 'number') return String(entry);
  if (typeof entry === 'object') {
    if (entry.author && typeof entry.author === 'object') return authorText(entry.author);
    const parts = [entry.given, entry.family, entry.name, entry.display_name, entry.displayName, entry.literal]
      .filter((part) => part !== undefined && part !== null && String(part).trim());
    if (parts.length) return parts.join(' ');
  }
  return '';
}

function splitAuthorString(value) {
  const text = cleanText(value)
    .replace(/\bet\s*al\.?/gi, ' ')
    .replace(/等\s*$/u, ' ');
  if (!text) return [];
  return text
    .split(/[;；\n]+|(?:\s+and\s+)|(?:\s*&\s*)|[、，,]|\s{2,}/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function authorWordSets(value) {
  const entries = Array.isArray(value)
    ? value.flatMap((item) => (typeof item === 'string' ? splitAuthorString(item) : [authorText(item)]))
    : splitAuthorString(value);
  const sets = [];
  for (const entry of entries) {
    const words = cleanText(entry)
      .split(/\s+/)
      .map(normalizeNameWord)
      .filter((word) => word.length >= 1 && !['et', 'al', 'and'].includes(word));
    if (!words.length) continue;
    const compact = words.join('');
    sets.push({ words: new Set(words), compact });
  }
  return sets;
}

function authorPairMatches(left, right) {
  if (left.compact === right.compact) return true;
  for (const word of left.words) {
    if (right.words.has(word)) return true;
  }
  if (left.compact.length >= 2 && right.compact.length >= 2
    && (left.compact.includes(right.compact) || right.compact.includes(left.compact))) return true;
  return false;
}

export function authorsCompatibility(left, right) {
  const leftAuthors = authorWordSets(left);
  const rightAuthors = authorWordSets(right);
  if (!leftAuthors.length || !rightAuthors.length) return 'unknown';
  for (const a of leftAuthors) {
    for (const b of rightAuthors) {
      if (authorPairMatches(a, b)) return 'match';
    }
  }
  return 'conflict';
}

function typeKind(value) {
  const text = String(value || '').normalize('NFKC').toLowerCase();
  if (!text) return null;
  if (/会议|proceeding|conference/.test(text)) return 'conference';
  if (/期刊|journal|article/.test(text) && !/proceeding|conference/.test(text)) return 'journal';
  if (/学位论文|thesis|dissertation/.test(text)) return 'thesis';
  if (/图书|book/.test(text)) return 'book';
  return null;
}

export function matchLiteratureIdentity(left = {}, right = {}, { source = null } = {}) {
  const a = left && typeof left === 'object' ? left : {};
  const b = right && typeof right === 'object' ? right : {};
  const doiA = normalizeDoiForMatch(a.doi);
  const doiB = normalizeDoiForMatch(b.doi);
  if (doiA && doiB) {
    if (doiA === doiB) {
      return {
        decision: 'match',
        confidence: 'high',
        reason: 'doi_match',
        doiConflict: false,
        ...(source ? { source } : {}),
      };
    }
    return {
      decision: 'conflict',
      confidence: 'high',
      reason: 'doi_conflict',
      doiConflict: true,
      ...(source ? { source } : {}),
    };
  }
  const titleA = normalizeTitle(a.title);
  const titleB = normalizeTitle(b.title);
  if (!titleA || !titleB || titleA !== titleB) {
    return {
      decision: 'conflict',
      confidence: titleA && titleB ? 'high' : 'low',
      reason: 'title_conflict',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  const authorStatus = authorsCompatibility(a.authors, b.authors);
  if (authorStatus === 'conflict') {
    return {
      decision: 'conflict',
      confidence: 'high',
      reason: 'author_conflict',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  const yearA = extractYear(a.year);
  const yearB = extractYear(b.year);
  if (yearA && yearB && Math.abs(yearA - yearB) > 1) {
    return {
      decision: 'conflict',
      confidence: 'medium',
      reason: 'year_conflict',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  const kindA = typeKind(a.type);
  const kindB = typeKind(b.type);
  if (kindA && kindB && kindA !== kindB) {
    return {
      decision: 'candidate',
      confidence: 'low',
      reason: 'type_diff',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  if (authorStatus === 'match' && yearA && yearB && yearA === yearB) {
    return {
      decision: 'match',
      confidence: 'high',
      reason: 'title_author_year_match',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  if (authorStatus === 'match' && yearA && yearB && Math.abs(yearA - yearB) === 1) {
    return {
      decision: 'candidate',
      confidence: 'medium',
      reason: 'year_near_match',
      doiConflict: false,
      ...(source ? { source } : {}),
    };
  }
  return {
    decision: 'candidate',
    confidence: 'low',
    reason: 'insufficient_metadata',
    doiConflict: false,
    ...(source ? { source } : {}),
  };
}

function crossrefTitle(work) {
  const title = Array.isArray(work?.title) ? work.title[0] : work?.title;
  return cleanText(title);
}

function crossrefYear(work) {
  const parts = work?.issued?.['date-parts']?.[0] || work?.published?.['date-parts']?.[0] || work?.created?.['date-parts']?.[0];
  const year = Number(parts?.[0]);
  return Number.isFinite(year) ? String(year) : null;
}

function openAlexTitle(work) {
  return cleanText(work?.title || work?.display_name);
}

function openAlexYear(work) {
  const year = Number(work?.publication_year);
  return Number.isFinite(year) ? String(year) : null;
}

export function crossrefWorkMetadata(work) {
  if (!work) return {};
  return {
    title: crossrefTitle(work),
    doi: normalizeDoi(work.DOI) || work.DOI || null,
    authors: Array.isArray(work.author) ? work.author.map(authorText).filter(Boolean) : work.author || null,
    year: crossrefYear(work),
    type: work.type || null,
    source: work.publisher || null,
  };
}

export function openAlexWorkMetadata(work) {
  if (!work) return {};
  const authors = Array.isArray(work.authorships)
    ? work.authorships.map((authorship) => authorText(authorship?.author || authorship)).filter(Boolean)
    : Array.isArray(work.authors)
      ? work.authors.map(authorText).filter(Boolean)
      : null;
  return {
    title: openAlexTitle(work),
    doi: normalizeDoi(work.doi) || work.doi || null,
    authors,
    year: openAlexYear(work),
    type: work.type || null,
    source: work.primary_location?.source?.display_name || null,
  };
}

export function selectStrictCandidate(items = [], metadata = {}, {
  toMetadata = (item) => item,
  score = () => 0,
  source = null,
} = {}) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  if (!list.length) return null;
  const targetDoi = normalizeDoiForMatch(metadata.doi);
  const targetTitle = normalizeTitle(metadata.title);
  if (!targetDoi && !targetTitle) return null;
  if (targetDoi) {
    const match = list.find((item) => normalizeDoiForMatch(toMetadata(item).doi) === targetDoi);
    if (!match) return null;
    return {
      item: match,
      identity: matchLiteratureIdentity(metadata, toMetadata(match), { source }),
    };
  }
  const exact = list.filter((item) => {
    const candidate = toMetadata(item);
    if (normalizeTitle(candidate.title) !== targetTitle) return false;
    const identity = matchLiteratureIdentity(metadata, candidate, { source });
    return identity.decision === 'match';
  });
  if (!exact.length) return null;
  const scored = exact.map((item, index) => ({ item, index, score: score(item) }));
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  const selected = scored[0].item;
  return {
    item: selected,
    identity: matchLiteratureIdentity(metadata, toMetadata(selected), { source }),
  };
}

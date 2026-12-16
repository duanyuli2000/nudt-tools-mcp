const FIELD_ALIASES = {
  title: ['title', '题名', '标题', '论文名称', '论文题目', '篇名'],
  type: ['type', '文献类型', '类型'],
  authors: ['authors', 'author', '作者', '作者姓名'],
  source: ['source', '出处', '来源', '发表刊物/会议', '发表刊物', '刊物'],
  journal: ['journal', '期刊', '期刊名', '期刊名称', '刊名', 'journal name'],
  conference: ['conference', '会议', '会议名称', '会议名', '会议录', '会议论文集', 'proceedings'],
  book: ['book', '图书名', '书名', '专著名称'],
  publisher: ['publisher', '出版社', '出版者', '出版商'],
  year: ['year', '年份', '出版年', '出版年份', '召开年', '年'],
  volume: ['volume', '卷', '卷号'],
  issue: ['issue', '期', '期号'],
  pages: ['pages', 'page', '页码', '页数', '起止页码'],
  doi: ['doi', 'd o i'],
  issn: ['issn', 'i s s n', '国际标准刊号'],
  isbn: ['isbn', 'p_isbn', 'p isbn', 'pisbn', '国际标准书号'],
  classification: ['classification', '分类号', '中图分类号', '中图法分类号', '索引号', '分类'],
  accession: ['accession', '检索号', '收录号', 'accession number'],
  wos: ['wos', 'wos号', 'wos检索号', 'wos accession'],
  ei: ['ei', 'ei号', 'ei检索号', 'ei accession'],
  keywords: ['keywords', 'keyword', '关键词', '主题词'],
  abstract: ['abstract', '摘要', '内容提要'],
  fund: ['fund', '基金', '基金项目', '基金资助'],
  indexes: ['indexes', '收录', '收录情况', '重要收录'],
  fullTextSources: ['fulltextsources', 'full_text_sources', '全文来源', 'availablesources'],
  detailPath: ['detailpath', 'detail_path', '详情路径'],
  rawFields: ['rawfields', 'raw_fields', 'raw', '原始字段'],
};

export const STANDARD_METADATA_FIELDS = [
  'title', 'type', 'authors', 'source', 'journal', 'conference', 'book', 'publisher',
  'year', 'volume', 'issue', 'pages', 'doi', 'issn', 'isbn', 'classification',
  'accession', 'wos', 'ei', 'keywords', 'abstract', 'fund', 'indexes',
  'fullTextSources', 'detailPath',
];

export const DEFAULT_BATCH_FIELDS = [
  'title', 'type', 'authors', 'source', 'year', 'volume', 'issue', 'pages',
  'doi', 'issn', 'isbn', 'classification', 'wos', 'ei', 'publisher',
  'conference', 'journal', 'keywords', 'indexes', 'fullTextSources', 'detailPath',
];

const ALIAS_TO_CANONICAL = new Map();
for (const [canonical, aliases] of Object.entries(FIELD_ALIASES)) {
  ALIAS_TO_CANONICAL.set(normalizeFieldKey(canonical), canonical);
  for (const alias of aliases) ALIAS_TO_CANONICAL.set(normalizeFieldKey(alias), canonical);
}

export function normalizeTitle(value) {
  // Keep '+' and '#' because they distinguish real titles such as C vs C++.
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, '');
}

export function normalizeFieldKey(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[\s._:\-—–()（）[\]【】]/g, '');
}

export function normalizeDoi(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (!text) return null;
  text = text.replace(/^doi\s*[:：]\s*/i, '')
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .trim()
    .replace(/[.,;]+$/, '');
  return /^10\.\d{4,9}\/\S+$/i.test(text) ? text : null;
}

export function normalizeDoiForMatch(value) {
  const doi = normalizeDoi(value);
  return doi ? doi.toLowerCase() : null;
}

export function normalizeIssn(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const match = text.match(/\b(\d{4})\s*[-–—]?\s*(\d{3}[\dXx])\b/);
  return match ? `${match[1]}-${match[2].toUpperCase()}` : text.replace(/\s+/g, '');
}

function cleanValue(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text || null;
}

function getRawField(rawFields, keyIndex, aliases = []) {
  for (const alias of aliases) {
    const canonical = ALIAS_TO_CANONICAL.get(normalizeFieldKey(alias));
    const candidates = [
      alias,
      ...(canonical && FIELD_ALIASES[canonical] ? FIELD_ALIASES[canonical] : []),
      canonical,
    ].filter(Boolean);
    for (const key of candidates) {
      const rawKey = keyIndex.get(normalizeFieldKey(key));
      if (rawKey !== undefined) {
        const value = cleanValue(rawFields[rawKey]);
        if (value) return value;
      }
    }
  }
  return null;
}

function extractDoiFromFields(rawFields) {
  for (const [key, value] of Object.entries(rawFields || {})) {
    const keyNorm = normalizeFieldKey(key);
    if (!keyNorm.includes('doi') && keyNorm !== 'd o i') continue;
    const doi = normalizeDoi(String(value || ''));
    if (doi) return doi;
  }
  return null;
}

function splitIdentifier(rawAccession) {
  const value = cleanValue(rawAccession);
  if (!value) return { wos: null, ei: null, accession: null };
  if (/^wos\s*:/i.test(value)) return { wos: value, ei: null, accession: value };
  if (/^\d{10,17}$/.test(value) || /^ei\s*[:：]?\s*\d+/i.test(value)) {
    return { wos: null, ei: value.replace(/^ei\s*[:：]?\s*/i, ''), accession: value };
  }
  return { wos: null, ei: null, accession: value };
}

export function extractDetailMetadata(detail = {}) {
  const rawFields = {};
  for (const [key, value] of Object.entries(detail.fields || {})) {
    if (value === undefined || value === null) continue;
    rawFields[key] = String(value);
  }
  const keyIndex = new Map();
  for (const key of Object.keys(rawFields)) {
    const norm = normalizeFieldKey(key);
    if (!keyIndex.has(norm)) keyIndex.set(norm, key);
  }
  const pick = (...aliases) => getRawField(rawFields, keyIndex, aliases);

  const doi = normalizeDoi(pick('doi')) || extractDoiFromFields(rawFields);
  const explicitWos = pick('wos');
  const explicitEi = pick('ei');
  const rawAccession = pick('accession', '收录号');
  const identified = splitIdentifier(rawAccession);
  const wosValue = cleanValue(explicitWos) || identified.wos
    || (/^wos\s*:/i.test(String(rawAccession || '')) ? rawAccession : null);
  const eiValue = cleanValue(explicitEi) || identified.ei;
  const fullText = Array.isArray(detail.fullText) ? detail.fullText : [];
  const journal = pick('journal', '期刊名');
  const conference = pick('conference', '会议名称', '会议录');
  const book = pick('book', '图书名');
  const source = cleanValue(detail.source) || pick('source', '出处', '来源', '发表刊物/会议')
    || journal || conference || book;

  const metadata = {
    title: cleanValue(detail.title) || pick('title', '题名'),
    type: cleanValue(detail.type) || pick('type', '文献类型'),
    authors: cleanValue(detail.authors) || pick('authors', '作者'),
    source,
    journal,
    conference,
    book,
    publisher: pick('publisher', '出版社', '出版者'),
    year: pick('year', '出版年', '年份', '召开年'),
    volume: pick('volume', '卷号', '卷'),
    issue: pick('issue', '期号', '期'),
    pages: pick('pages', '页码'),
    doi,
    issn: normalizeIssn(pick('issn')),
    isbn: pick('isbn', 'p_isbn', 'ISBN'),
    classification: pick('classification', '分类号', '中图分类号', '索引号'),
    accession: cleanValue(rawAccession) || wosValue || eiValue,
    wos: cleanValue(wosValue),
    ei: cleanValue(eiValue),
    keywords: pick('keywords', '关键词'),
    abstract: cleanValue(detail.abstract) || pick('abstract', '摘要', '内容提要'),
    fund: pick('fund', '基金', '基金项目'),
    indexes: Array.isArray(detail.indexes) && detail.indexes.length
      ? detail.indexes.join('; ')
      : pick('indexes', '收录', '重要收录'),
    fullTextSources: fullText.map((item) => cleanValue(item?.source)).filter(Boolean),
    detailPath: cleanValue(detail.detailPath) || null,
    rawFields,
  };
  if (!metadata.keywords && detail.keywords) metadata.keywords = cleanValue(detail.keywords);
  return metadata;
}

export function canonicalFieldName(field) {
  return ALIAS_TO_CANONICAL.get(normalizeFieldKey(field)) || null;
}

export function parseFieldList(fields) {
  if (!fields) return null;
  const values = Array.isArray(fields) ? fields : String(fields).split(/[,，;；\n]+/);
  const result = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text) continue;
    const canonical = canonicalFieldName(text);
    result.push(canonical || text);
  }
  return result.length ? [...new Set(result)] : null;
}

export function configuredMetadataFields() {
  const raw = process.env.NUDT_MCP_METADATA_FIELDS;
  if (!raw || !String(raw).trim()) return null;
  return parseFieldList(raw);
}

export function resolveMetadataFields(fields, fallback = null) {
  return parseFieldList(fields) || configuredMetadataFields() || fallback;
}

export function projectMetadata(metadata, fields = null, { includeRawFields = false } = {}) {
  const raw = metadata.rawFields || {};
  const requested = parseFieldList(fields);
  const output = {};
  const readRaw = (name) => {
    const target = normalizeFieldKey(name);
    for (const [key, value] of Object.entries(raw)) {
      if (normalizeFieldKey(key) === target) return value;
    }
    return null;
  };
  const addField = (name) => {
    if (name === '*') {
      Object.assign(output, projectMetadata(metadata, STANDARD_METADATA_FIELDS, { includeRawFields: false }));
      return;
    }
    if (name === 'rawFields' || name === 'raw_fields' || name === 'raw') {
      output.rawFields = { ...raw };
      return;
    }
    const canonical = canonicalFieldName(name);
    if (canonical) {
      const value = metadata[canonical];
      if (value !== undefined && value !== null) output[canonical] = value;
      else if ((canonical === 'classification' || canonical === 'accession' || canonical === 'authors' || canonical === 'abstract'
        || canonical === 'keywords' || canonical === 'publisher' || canonical === 'conference' || canonical === 'journal'
        || canonical === 'book' || canonical === 'fund' || canonical === 'indexes' || canonical === 'year'
        || canonical === 'volume' || canonical === 'issue' || canonical === 'pages' || canonical === 'source')
        && readRaw(name)) {
        output[canonical] = readRaw(name);
      } else {
        output[canonical] = null;
      }
      return;
    }
    output[name] = readRaw(name);
  };
  const names = requested || STANDARD_METADATA_FIELDS;
  for (const name of names) addField(name);
  if (includeRawFields) output.rawFields = { ...raw };
  return output;
}

export function metadataFieldsOrDefault(fields, fallback = DEFAULT_BATCH_FIELDS) {
  return resolveMetadataFields(fields, fallback);
}

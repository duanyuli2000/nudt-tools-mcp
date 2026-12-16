import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BATCH_FIELDS,
  extractDetailMetadata,
  normalizeDoi,
  normalizeIssn,
  projectMetadata,
  resolveMetadataFields,
} from '../src/metadata.js';

test('extracts normalized bibliographic metadata from discovery detail fields', () => {
  const metadata = extractDetailMetadata({
    detailPath: '/detail_abc123',
    title: 'Example Paper',
    type: '会议',
    fields: {
      '作者': 'Alice; Bob',
      '出处': 'Proceedings of Example Conference 2024',
      '会议名称': 'Example Conference',
      '会议录': 'EXC 2024',
      '出版社': 'Example Press',
      '出版年': '2024',
      '卷号': '12',
      '期号': '3',
      '页码': '100-110',
      'I S S N': '1875 9521',
      'd o i': 'https://doi.org/10.1234/example.2024.01',
      'p_ISBN': '978-3-031-43418-1',
      '分类号': 'TP391',
      '关键词': 'graph learning; clustering',
      '摘要': 'A complete abstract.',
      '检索号': '20261520458621',
      '基金': 'National Fund',
      '自定义字段': 'custom-value',
    },
    fullText: [{ source: 'EI(包库)', url: 'https://fx.gfkd.chaoxing.com/goread?id=1' }],
  });
  assert.equal(metadata.title, 'Example Paper');
  assert.equal(metadata.type, '会议');
  assert.equal(metadata.authors, 'Alice; Bob');
  assert.equal(metadata.source, 'Proceedings of Example Conference 2024');
  assert.equal(metadata.conference, 'Example Conference');
  assert.equal(metadata.publisher, 'Example Press');
  assert.equal(metadata.year, '2024');
  assert.equal(metadata.volume, '12');
  assert.equal(metadata.issue, '3');
  assert.equal(metadata.pages, '100-110');
  assert.equal(metadata.issn, '1875-9521');
  assert.equal(metadata.doi, '10.1234/example.2024.01');
  assert.equal(metadata.isbn, '978-3-031-43418-1');
  assert.equal(metadata.classification, 'TP391');
  assert.equal(metadata.keywords, 'graph learning; clustering');
  assert.equal(metadata.abstract, 'A complete abstract.');
  assert.equal(metadata.ei, '20261520458621');
  assert.equal(metadata.wos, null);
  assert.equal(metadata.fund, 'National Fund');
  assert.deepEqual(metadata.fullTextSources, ['EI(包库)']);
  assert.equal(metadata.rawFields['自定义字段'], 'custom-value');

  const wosMeta = extractDetailMetadata({
    title: 'WOS Paper',
    fields: { '检索号': 'WOS:001848977800001' },
  });
  assert.equal(wosMeta.wos, 'WOS:001848977800001');
  assert.equal(wosMeta.ei, null);

  const derivedSource = extractDetailMetadata({
    title: 'Journal Paper',
    fields: { '作者': 'Carol', '期刊名': 'Journal of Examples', '年份': '2024' },
  });
  assert.equal(derivedSource.source, 'Journal of Examples');
  assert.equal(derivedSource.journal, 'Journal of Examples');
});

test('normalizes DOI and ISSN variants safely', () => {
  assert.equal(normalizeDoi(' doi: 10.1000/ABC.1 '), '10.1000/ABC.1');
  assert.equal(normalizeDoi('https://dx.doi.org/10.1000/xyz.'), '10.1000/xyz');
  assert.equal(normalizeDoi('not-a-doi'), null);
  assert.equal(normalizeIssn('1875 9521'), '1875-9521');
  assert.equal(normalizeIssn('12345678'), '1234-5678');
  assert.equal(normalizeIssn('1234-567x'), '1234-567X');
});

test('supports configurable fields with Chinese aliases and raw field lookup', () => {
  const metadata = extractDetailMetadata({
    detailPath: '/detail_x',
    title: 'Configurable Paper',
    fields: {
      '作者': 'Carol',
      'I S S N': '0922-6389',
      '分类号': 'TP18',
      '检索号': 'WOS:001234567890123',
      '基金': 'Grant 1',
      '特殊标注': 'keep-me',
    },
  });
  const projected = projectMetadata(metadata, ['题名', '作者', 'ISSN', '分类号', 'WOS号', 'EI号', '基金', '特殊标注', '缺失字段']);
  assert.deepEqual(projected, {
    title: 'Configurable Paper',
    authors: 'Carol',
    issn: '0922-6389',
    classification: 'TP18',
    wos: 'WOS:001234567890123',
    ei: null,
    fund: 'Grant 1',
    '特殊标注': 'keep-me',
    '缺失字段': null,
  });

  const withRaw = projectMetadata(metadata, ['title'], { includeRawFields: true });
  assert.deepEqual(withRaw.rawFields['特殊标注'], 'keep-me');

  const previous = process.env.NUDT_MCP_METADATA_FIELDS;
  try {
    process.env.NUDT_MCP_METADATA_FIELDS = '题名, DOI, 分类号';
    assert.deepEqual(resolveMetadataFields(undefined, DEFAULT_BATCH_FIELDS), ['title', 'doi', 'classification']);
    assert.deepEqual(resolveMetadataFields(['issn']), ['issn']);
  } finally {
    if (previous === undefined) delete process.env.NUDT_MCP_METADATA_FIELDS;
    else process.env.NUDT_MCP_METADATA_FIELDS = previous;
  }
  assert.deepEqual(resolveMetadataFields(null, DEFAULT_BATCH_FIELDS), DEFAULT_BATCH_FIELDS);
});

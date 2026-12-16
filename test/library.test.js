import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLiteratureDetail, parseSearchResults, sanitizeFilename, validateDetailPath } from '../src/library.js';

test('accepts discovery detail paths only', () => {
  assert.equal(validateDetailPath('/detail_abc123DEF'), '/detail_abc123DEF');
  assert.throws(() => validateDetailPath('https://example.com/detail_abc'));
  assert.throws(() => validateDetailPath('/detail_abc?next=https://example.com'));
  assert.throws(() => validateDetailPath('/other/abc'));
});

test('sanitizes filenames and prevents directory traversal', () => {
  assert.equal(sanitizeFilename('../../secret.pdf'), '_.._secret.pdf');
  assert.ok(!sanitizeFilename('../../secret.pdf').includes('/'));
  assert.equal(sanitizeFilename('a/b\\c.pdf'), 'a_b_c.pdf');
  assert.equal(sanitizeFilename(''), 'paper.pdf');
  assert.equal(sanitizeFilename('...'), 'paper.pdf');
  assert.ok(sanitizeFilename('x'.repeat(300)).length <= 160);
});

test('parses discovery search results into structured records', () => {
  const html = `<body>返回 1 条结果<div class="zyList">
    <h3 class="fx-column-title" data-id="42"><span class="col6">[期刊]</span><a href="/detail_abc123">A <font>paper</font></a></h3>
    <ul><li><span class="col9">作者</span><div class="zylist_font">Alice; Bob</div></li>
    <li><span class="col9">出处</span><div class="zylist_font">Journal 2026</div></li></ul>
    <span class="FindLabel">SCI</span><div class="mountItems"><a href="/goread?id=42">PDF</a></div>
  </div></body>`;
  const result = parseSearchResults(html, 'paper', 10);
  assert.equal(result.total, 1);
  assert.equal(result.count, 1);
  assert.deepEqual(result.results[0], {
    id: '42', type: '期刊', title: 'A paper', detailPath: '/detail_abc123',
    authors: 'Alice; Bob', source: 'Journal 2026', keywords: null, abstract: null,
    indexes: ['SCI'], fullText: [{ source: 'PDF', url: 'https://fx.gfkd.chaoxing.com/goread?id=42' }],
  });
});

test('parses the longest hidden detail value and full-text sources', () => {
  const html = `<h3 class="fl">[期刊] Example paper</h3>
    <dl><dt>摘要：</dt><dd>Short...全部展开</dd></dl><dl><dt>摘要：</dt><dd>A complete abstract.收起</dd></dl>
    <dl><dt>作者：</dt><dd>Alice</dd></dl><a href="/goread?id=42">PDF</a><a href="/gofirst?id=42">文献传递</a>`;
  const detail = parseLiteratureDetail(html, '/detail_abc123');
  assert.equal(detail.title, 'Example paper');
  assert.equal(detail.abstract, 'A complete abstract.');
  assert.equal(detail.authors, 'Alice');
  assert.deepEqual(detail.fullText.map((link) => link.source), ['PDF', '文献传递']);
});

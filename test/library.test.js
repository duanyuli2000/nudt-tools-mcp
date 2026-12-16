import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadDirectory } from '../src/config.js';
import {
  AuthenticationError,
  buildFallbackCandidates,
  classifyManualPage,
  dedupeAttemptSummaries,
  detectFormSubmission,
  detectIndexDatabasePage,
  formatDuration,
  htmlDownloadTargets,
  HttpRequestError,
  HttpSession,
  ieeeDocumentFromStaging,
  isChallengeUrl,
  isRetryableError,
  isIndexOnlySource,
  isStrongChallengeText,
  isTransientDetailFailure,
  mergeDetailMetadata,
  mergeCookieLists,
  mergeLibraryVerificationCookies,
  metadataCompletenessScore,
  pageLooksLikeChallenge,
  parseLiteratureDetail,
  parseSearchResults,
  retryTransient,
  runStage,
  sanitizeFilename,
  selectBestDetailRecord,
  selectCrossrefCandidate,
  selectOpenAlexWork,
  validateDetailPath,
} from '../src/library.js';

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
    indexes: ['SCI'], fullText: [{ source: 'PDF', url: 'https://fx.gfkd.chaoxing.com/goread?id=42', detailPath: '/detail_abc123' }],
  });
});

test('ranks exact title matches first and merges duplicate records with their sources', () => {
  const html = `<body>返回 3 条结果
    <div class="zyList"><h3 class="fx-column-title" data-id="1"><span class="col6">[期刊]</span><a href="/detail_other">Unrelated paper</a></h3>
      <div class="mountItems"><a href="/goread?id=1">EI(包库)</a></div></div>
    <div class="zyList"><h3 class="fx-column-title" data-id="2"><span class="col6">[会议]</span><a href="/detail_first">Exact Title</a></h3>
      <div class="mountItems"><a href="/goread?id=2">PDF</a><a href="/gofirst?id=2">文献传递</a></div></div>
    <div class="zyList"><h3 class="fx-column-title" data-id="3"><span class="col6">[会议]</span><a href="/detail_second">Exact Title</a></h3>
      <div class="mountItems"><a href="/goread?id=3">springerlink(包库)</a><a href="/gofirst?id=3">文献传递</a></div></div>
  </body>`;

  const ranked = parseSearchResults(html, 'Exact Title', 1);
  assert.equal(ranked.total, 3);
  assert.equal(ranked.count, 1);
  assert.equal(ranked.results[0].title, 'Exact Title');
  assert.equal(ranked.results[0].recordCount, 2);
  assert.equal(ranked.results[0].detailPath, '/detail_first');
  assert.deepEqual(ranked.results[0].otherDetailPaths, ['/detail_second']);
  assert.deepEqual(ranked.results[0].fullText.map((item) => item.source), ['PDF', '文献传递', 'springerlink(包库)']);
  assert.deepEqual(ranked.results[0].fullText.map((item) => item.detailPath), ['/detail_first', '/detail_first', '/detail_second']);

  const all = parseSearchResults(html, 'Exact Title', 10);
  assert.equal(all.results.length, 2);
  assert.equal(all.results[0].title, 'Exact Title');
  assert.equal(all.results[1].title, 'Unrelated paper');
});

test('does not merge same-title search records when authors conflict', () => {
  const card = (id, path, author) => `<div class="zyList"><h3 class="fx-column-title" data-id="${id}">
      <span class="col6">[期刊]</span><a href="${path}">Shared Title</a></h3>
      <ul><li><span class="col9">作者</span><div class="zylist_font">${author}</div></li></ul>
      <div class="mountItems"><a href="/goread?id=${id}">PDF</a></div></div>`;
  const html = `<body>返回 2 条结果${card(1, '/detail_a', 'Alice Zhang; Wei Chen')}${card(2, '/detail_b', 'Bob Li; Mei Wang')}</body>`;
  const result = parseSearchResults(html, 'Shared Title', 10);
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.results.map((item) => item.detailPath).sort(), ['/detail_a', '/detail_b']);
  assert.ok(result.results.every((item) => !item.recordCount || item.recordCount === 1));
});

test('prefers the substantive duplicate record over a weak information record', () => {
  const html = `<body>返回 2 条结果
    <div class="zyList"><h3 class="fx-column-title" data-id="1"><span class="col6">[信息资讯]</span><a href="/detail_info">Exact Title</a></h3>
      <div class="mountItems"><a href="/goread?id=1">SpecialSci</a></div></div>
    <div class="zyList"><h3 class="fx-column-title" data-id="2"><span class="col6">[会议论文]</span><a href="/detail_conf">Exact Title</a></h3>
      <ul><li><span class="col9">作者</span><div class="zylist_font">Alice</div></li>
      <li><span class="col9">出处</span><div class="zylist_font">Proc. 2024</div></li>
      <li><span class="col9">关键词</span><div class="zylist_font">clustering</div></li></ul>
      <span class="FindLabel">EI</span>
      <div class="mountItems"><a href="/goread?id=2">IEEE(包库)</a><a href="/gofirst?id=2">文献传递</a></div></div>
  </body>`;
  const result = parseSearchResults(html, 'Exact Title', 1);
  const primary = result.results[0];
  assert.equal(primary.type, '会议论文');
  assert.equal(primary.detailPath, '/detail_conf');
  assert.equal(primary.recordCount, 2);
  assert.deepEqual(primary.otherDetailPaths, ['/detail_info']);
  assert.deepEqual(primary.fullText.map((item) => item.source), ['IEEE(包库)', '文献传递', 'SpecialSci']);
  assert.deepEqual(primary.indexes, ['EI']);
});

test('scores and merges duplicate detail metadata to recover DOI and full-text sources', () => {
  const weak = {
    title: 'Exact Title',
    type: '信息资讯',
    fullTextSources: ['SpecialSci'],
  };
  const rich = {
    title: 'Exact Title',
    type: '会议论文',
    source: 'Proc. 2024',
    year: '2024',
    doi: '10.1109/EXAMPLE.2024.1',
    keywords: 'clustering',
    fullTextSources: ['IEEE(包库)', '文献传递'],
  };
  assert.ok(metadataCompletenessScore(rich) > metadataCompletenessScore(weak));
  const selected = selectBestDetailRecord([
    { detailPath: '/detail_info', metadata: weak },
    { detailPath: '/detail_conf', metadata: rich },
  ]);
  assert.equal(selected.detailPath, '/detail_conf');
  const tie = selectBestDetailRecord([
    { detailPath: '/detail_a', metadata: {} },
    { detailPath: '/detail_b', metadata: {} },
  ]);
  assert.equal(tie.detailPath, '/detail_a');
  const merged = mergeDetailMetadata(weak, [rich]);
  assert.equal(merged.doi, '10.1109/EXAMPLE.2024.1');
  assert.equal(merged.year, '2024');
  assert.deepEqual(merged.fullTextSources, ['SpecialSci', 'IEEE(包库)', '文献传递']);
  const filled = mergeDetailMetadata(rich, [weak]);
  assert.equal(filled.source, 'Proc. 2024');
  assert.deepEqual(filled.fullTextSources, ['IEEE(包库)', '文献传递', 'SpecialSci']);
});

test('classifies transient detail failures while preserving auth and permanent errors', () => {
  assert.equal(
    isTransientDetailFailure('阶段「load_detail」失败（耗时 90ms）：未解析到文献详情；请检查 detailPath 或重新登录。'),
    true,
  );
  assert.equal(isTransientDetailFailure(new AuthenticationError()), false);
  assert.equal(isTransientDetailFailure(Object.assign(new Error('阶段「load_detail」失败：登录失效'), { name: 'AuthenticationError' })), false);
  assert.equal(isTransientDetailFailure(Object.assign(new Error('socket reset'), { retryable: true })), true);
  assert.equal(isTransientDetailFailure(new Error('permanent failure')), false);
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

test('extracts publisher PDF targets from metadata, buttons and inline scripts', () => {
  const springer = `<html><head><meta name="citation_pdf_url" content="/content/pdf/10.1007/978-3-031-00000-1_1.pdf"></head></html>`;
  assert.equal(htmlDownloadTargets(springer, 'https://link.springer.com/article/10.1007/978-3-031-00000-1_1')[0].href,
    'https://link.springer.com/content/pdf/10.1007/978-3-031-00000-1_1.pdf');

  const sciencedirect = `<html><body><a class="pdf-download" href="/science/article/pii/S0167739X26003857/pdfft?isDTMRedir=true&download=true">View PDF</a></body></html>`;
  assert.equal(htmlDownloadTargets(sciencedirect, 'https://www.sciencedirect.com/science/article/pii/S0167739X26003857')[0].href,
    'https://www.sciencedirect.com/science/article/pii/S0167739X26003857/pdfft?isDTMRedir=true&download=true');

  const script = `<html><body><script>window.__DATA__ = {"pdfUrl":"https:\\/\\/example.org\\/article\\/paper.pdf?x=1"};</script><a href="javascript:;">PDF</a></body></html>`;
  assert.equal(htmlDownloadTargets(script, 'https://example.org/article')[0].href, 'https://example.org/article/paper.pdf?x=1');
  assert.deepEqual(htmlDownloadTargets('<html><body><a href="javascript:;">PDF</a></body></html>', 'https://example.org'), []);
});

test('classifies manual-action pages into actionable reasons', () => {
  const login = classifyManualPage('<html><title>Sign in</title><body><input type="password"></body></html>', 'https://example.org/login', 200);
  assert.equal(login.reason, 'login_required');
  assert.equal(login.pageTitle, 'Sign in');

  const challenge = classifyManualPage('<html><title>Client Challenge</title><body>Enable JavaScript and cookies to continue</body></html>', 'https://link.springer.com/chapter/1', 200);
  assert.equal(challenge.reason, 'verification_required');

  const wait = classifyManualPage('<html><title>OpenAthens / Please wait...</title><body>Redirecting</body></html>', 'https://go.openathens.net/redirector/nudt.edu.cn', 200);
  assert.equal(wait.reason, 'verification_required');

  const notFound = classifyManualPage('<html><title>Article</title><body>Full text</body></html>', 'https://example.org/article', 200);
  assert.equal(notFound.reason, 'pdf_link_not_found');

  const error = classifyManualPage('<html><title>Error</title><body>oops</body></html>', 'https://example.org/article', 500);
  assert.equal(error.reason, 'http_error');

  const deadLink = classifyManualPage('<html><head><title></title></head><body>您访问的链接不存在！</body></html>',
    'https://eng.gfkd.chaoxing.com/goreadFCP.jsp?dxid=1&type=20', 200);
  assert.equal(deadLink.reason, 'source_link_invalid');
  assert.equal(deadLink.pageTitle, '超星全文链接不存在');
  assert.match(deadLink.message, /goreadFCP/);

  const ieeePage = classifyManualPage('<html><head><title>IEEE Xplore</title></head><body>Article page</body></html>',
    'https://ieeexplore.ieee.org/document/1234', 200);
  assert.equal(ieeePage.reason, 'pdf_link_not_found');
  assert.match(ieeePage.message, /gateway_download_ieee/);

  const verifyHint = classifyManualPage('<html><title>Client Challenge</title><body>Enable JavaScript and cookies to continue</body></html>',
    'https://link.springer.com/chapter/1', 200);
  assert.match(verifyHint.message, /human_verify/);
});

test('identifies abstract/index database pages and proof-of-work challenge pages', () => {
  const ev = classifyManualPage(
    '<html><title>Engineering Village</title><body>Record abstract</body></html>',
    'https://www.engineeringvillage.com/app/doc/?docid=1', 200,
  );
  assert.equal(ev.reason, 'pdf_link_not_found');
  assert.equal(ev.indexDatabase, 'Engineering Village');
  assert.match(ev.message, /索引/);
  assert.equal(detectIndexDatabasePage('<title>Record</title>', 'https://www.webofscience.com/wos/woscc/full-record/WOS:1'), 'Web of Science');

  const anubis = classifyManualPage(
    '<html><title>正在确认你是不是机器人！</title><body>Making sure you\'re not a bot!</body></html>',
    'https://ojs.aaai.org/index.php/AAAI/article/download/39451/43412', 200,
  );
  assert.equal(anubis.reason, 'verification_required');
  assert.match(anubis.message, /human_verify/);

  const pmc = classifyManualPage(
    '<html><head><title>Preparing to download ...</title></head><body>Preparing to download <script>const POW_CHALLENGE=1</script></body></html>',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC9382357/pdf/', 200,
  );
  assert.equal(pmc.reason, 'verification_required');
});

test('recognizes index-only library sources and submits trusted hidden download forms', () => {
  for (const source of ['EI(包库)', 'CPCI-S(包库)', 'SSCI(包库)', 'Scopus', 'Web of Science', 'SCI']) {
    assert.equal(isIndexOnlySource(source), true, source);
  }
  for (const source of ['Elsevier ScienceDirect期刊(包库)', 'IEEE(包库)', 'OA资源', 'PDF', 'Springer电子期刊(包库)']) {
    assert.equal(isIndexOnlySource(source), false, source);
  }

  const iosPress = `<html><body><form action="/Download/Pdf" method="post">
    <input type="hidden" name="id" value="69803">
    <button type="submit">Download PDF</button>
  </form></body></html>`;
  const submission = detectFormSubmission(iosPress, 'https://ebooks.iospress.nl/DOI/10.3233/FAIA240708');
  assert.equal(submission.kind, 'download');
  assert.equal(submission.method, 'POST');
  assert.equal(submission.url.href, 'https://ebooks.iospress.nl/Download/Pdf');
  assert.equal(submission.body, 'id=69803');

  const untrusted = `<form action="https://evil.example.com/Download/Pdf" method="post"><input type="hidden" name="id" value="1"></form>`;
  assert.equal(detectFormSubmission(untrusted, 'https://ebooks.iospress.nl/DOI/1'), null);
  const visible = `<form action="/Download/Pdf" method="post"><input name="id" value="1"><span>Download PDF</span></form>`;
  assert.equal(detectFormSubmission(visible, 'https://ebooks.iospress.nl/DOI/1'), null);
});

test('matches metadata candidates strictly by title/DOI and builds safe publisher or OA fallback routes', () => {
  const metadata = {
    title: 'Incomplete Multi-view Deep Clustering with Data Imputation and Alignment',
    authors: ['Alice Zhang'],
    year: '2025',
    type: '会议',
  };
  const crossrefPayload = {
    message: {
      items: [
        { DOI: '10.1016/j.neunet.2024.106851', title: ['Deep Incomplete Multi-view Clustering via Multi-level Imputation and Contrastive Alignment'], 'issued': { 'date-parts': [[2025]] }, type: 'journal-article' },
        { DOI: '10.52202/085713-2981', title: ['Incomplete Multi-view Deep Clustering with Data Imputation and Alignment'], author: [{ given: 'Alice', family: 'Zhang' }], 'issued': { 'date-parts': [[2025]] }, type: 'proceedings-article', publisher: 'NeurIPS', resource: { primary: { URL: 'http://www.proceedings.com/085713-2981.html' } } },
      ],
    },
  };
  const crossref = selectCrossrefCandidate(crossrefPayload, metadata);
  assert.equal(crossref.DOI, '10.52202/085713-2981');
  assert.equal(selectCrossrefCandidate({ message: { items: [crossrefPayload.message.items[0]] } }, metadata), null);

  const openAlexPayload = {
    results: [
      { doi: 'https://doi.org/10.1016/j.neunet.2024.106851', title: crossrefPayload.message.items[0].title[0], publication_year: 2025 },
      {
        doi: 'https://doi.org/10.52202/085713-2981',
        title: metadata.title,
        authorships: [{ author: { display_name: 'Alice Zhang' } }],
        publication_year: 2025,
        type: 'conference-paper',
        open_access: { is_oa: true },
        best_oa_location: {
          is_oa: true,
          pdf_url: 'https://proceedings.neurips.cc/paper_files/paper/2025/file/paper.pdf',
          landing_page_url: 'https://proceedings.neurips.cc/paper_files/paper/2025/hash/paper-Abstract-Conference.html',
        },
      },
    ],
  };
  const openAlex = selectOpenAlexWork(openAlexPayload, metadata);
  assert.equal(openAlex.doi, 'https://doi.org/10.52202/085713-2981');
  const built = buildFallbackCandidates({ metadata, crossrefWork: crossref, openAlexWork: openAlex });
  assert.equal(built.matched, true);
  assert.equal(built.doi, '10.52202/085713-2981');
  assert.equal(built.candidates[0].url, 'https://proceedings.neurips.cc/paper_files/paper/2025/file/paper.pdf');
  assert.equal(built.candidates[0].route, 'direct');
  assert.match(built.candidates[0].source, /开放获取 PDF/);

  const closedSpringer = buildFallbackCandidates({
    metadata: { title: 'Closed Chapter', year: '2023', type: '会议' },
    crossrefWork: {
      DOI: '10.1007/978-3-031-43418-1_9',
      title: ['Closed Chapter'],
      resource: { primary: { URL: 'https://link.springer.com/10.1007/978-3-031-43418-1_9' } },
      link: [{ URL: 'https://link.springer.com/content/pdf/10.1007/978-3-031-43418-1_9', 'content-type': 'unspecified' }],
    },
    openAlexWork: {
      title: 'Closed Chapter',
      doi: 'https://doi.org/10.1007/978-3-031-43418-1_9',
      open_access: { is_oa: false },
      primary_location: { is_oa: false, landing_page_url: 'https://doi.org/10.1007/978-3-031-43418-1_9' },
    },
  });
  assert.equal(closedSpringer.paperPageUrl, 'https://link.springer.com/10.1007/978-3-031-43418-1_9');
  assert.ok(closedSpringer.candidates.every((candidate) => candidate.url.startsWith('https://libyc.nudt.edu.cn/go?url=')));
  assert.match(closedSpringer.candidates[0].source, /出版社 PDF/);

  const unsafe = buildFallbackCandidates({
    metadata: { title: 'Unsafe' },
    openAlexWork: {
      title: 'Unsafe',
      open_access: { is_oa: true },
      best_oa_location: { is_oa: true, pdf_url: 'http://127.0.0.1/secret.pdf', landing_page_url: 'http://192.168.1.5/admin' },
      locations: [{ is_oa: true, pdf_url: 'http://localhost/x.pdf' }],
    },
  });
  assert.equal(unsafe.candidates.length, 0);

  const stagingUrl = 'https://xplorestaging.ieee.org/ielx8/71/11261373/11275857.pdf?arnumber=11275857';
  assert.equal(ieeeDocumentFromStaging(stagingUrl), 'https://ieeexplore.ieee.org/document/11275857');
  assert.equal(ieeeDocumentFromStaging('https://example.org/paper.pdf'), null);
  const ieeeOa = buildFallbackCandidates({
    metadata: { title: 'IEEE OA Paper', year: '2024', type: '会议' },
    openAlexWork: {
      title: 'IEEE OA Paper',
      doi: 'https://doi.org/10.1109/EXAMPLE.2024.1',
      open_access: { is_oa: true, oa_url: stagingUrl },
      best_oa_location: {
        is_oa: true,
        pdf_url: stagingUrl,
        landing_page_url: 'https://ieeexplore.ieee.org/document/11275857',
      },
    },
  });
  assert.equal(ieeeOa.ieeeDocumentId, '11275857');
  assert.ok(ieeeOa.candidates.every((candidate) => !candidate.url.includes('xplorestaging')));
  assert.ok(ieeeOa.candidates.every((candidate) => !JSON.stringify(candidate).includes('xplorestaging')));
  assert.ok(ieeeOa.candidates.some((candidate) => candidate.url === 'https://libyc.nudt.edu.cn/go?url='
    + encodeURIComponent('https://ieeexplore.ieee.org/document/11275857')));
  assert.ok(!String(ieeeOa.paperPageUrl || '').includes('xplorestaging'));
});

test('distinguishes real challenge pages from academic text mentioning CAPTCHA', () => {
  assert.equal(isChallengeUrl('https://example.org/cdn-cgi/challenge-platform/h/b/orchestrate'), true);
  assert.equal(isChallengeUrl('https://example.org/article/123'), false);
  assert.equal(isStrongChallengeText('Just a moment...'), true);
  assert.equal(isStrongChallengeText('Verify you are human'), true);
  assert.equal(isStrongChallengeText('A survey of CAPTCHA recognition methods'), false);
  assert.equal(pageLooksLikeChallenge(
    '<html><title>A paper about CAPTCHA</title><body>We evaluate CAPTCHA recognition.</body></html>',
    'https://example.org/article/123', 200,
  ), false);
  assert.equal(pageLooksLikeChallenge(
    '<html><title>Client Challenge</title><body>Enable JavaScript and cookies to continue</body></html>',
    'https://link.springer.com/chapter/1', 200,
  ), true);
});

test('merges cookies by domain, path and name while preserving unrelated entries', async () => {
  const existing = [
    { name: 'a', value: '1', domain: '.example.org', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'keep', value: 'same', domain: 'other.org', path: '/', expires: 4000000000, httpOnly: false, secure: true, sameSite: 'Strict' },
  ];
  const merged = mergeCookieLists(existing, [
    { name: 'a', value: '2', domain: '.example.org', path: '/', expires: 4000000000, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'b', value: '3', domain: '.example.org', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
  ]);
  assert.equal(merged.updated, 2);
  assert.equal(merged.cookies.find((item) => item.name === 'a').value, '2');
  assert.equal(merged.cookies.find((item) => item.name === 'b').value, '3');
  assert.equal(merged.cookies.find((item) => item.name === 'keep').value, 'same');

  const previous = process.env.NUDT_MCP_DATA_DIR;
  const directory = await mkdtemp(join(tmpdir(), 'nudt-session-'));
  try {
    process.env.NUDT_MCP_DATA_DIR = directory;
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      cookies: existing, origins: ['https://example.org'], userAgent: 'old-agent',
    }));
    const result = await mergeLibraryVerificationCookies([
      { name: 'cf_clearance', value: 'token', domain: '.example.org', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'None' },
    ], { userAgent: 'new-agent' });
    assert.equal(result.updated, 1);
    const saved = JSON.parse(await readFile(join(directory, 'session.json'), 'utf8'));
    assert.equal(saved.userAgent, 'new-agent');
    assert.deepEqual(saved.origins, ['https://example.org']);
    assert.equal(saved.cookies.find((item) => item.name === 'cf_clearance').value, 'token');
  } finally {
    if (previous === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('deduplicates attempted source summaries by source name keeping the stronger failure', () => {
  const deduped = dedupeAttemptSummaries([
    { source: 'EI(包库)', reason: 'pdf_link_not_found', landingUrl: 'https://a.example/1' },
    { source: 'EI(包库)', reason: 'verification_required', landingUrl: 'https://a.example/2' },
    { source: 'IEL(包库)', reason: 'login_required', landingUrl: 'https://b.example/1' },
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped.find((item) => item.source === 'EI(包库)').reason, 'verification_required');
  assert.deepEqual(deduped.map((item) => item.source), ['EI(包库)', 'IEL(包库)']);
});

test('download directory supports environment override and custom subdirectories', () => {
  const previous = process.env.NUDT_MCP_DOWNLOAD_DIR;
  try {
    process.env.NUDT_MCP_DOWNLOAD_DIR = '/tmp/nudt-base';
    assert.equal(downloadDirectory(), '/tmp/nudt-base');
    assert.equal(downloadDirectory('batch-1'), '/tmp/nudt-base/batch-1');
    assert.equal(downloadDirectory('/absolute/dir'), '/absolute/dir');
    assert.equal(downloadDirectory('~'), process.env.HOME);
    assert.equal(downloadDirectory('~/papers'), `${process.env.HOME}/papers`);
  } finally {
    if (previous === undefined) delete process.env.NUDT_MCP_DOWNLOAD_DIR;
    else process.env.NUDT_MCP_DOWNLOAD_DIR = previous;
  }
});

test('retries transient HTTP failures with exponential backoff', async (t) => {
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    if (requests < 3) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const session = await new HttpSession({ cookies: [], userAgent: 'test' }).initialize();
  const response = await session.request(`http://127.0.0.1:${port}/retry`, { maxAttempts: 4, retryDelayMs: 2 });
  assert.equal(await response.text(), 'ok');
  assert.equal(requests, 3);
});

test('reports host, cause code and retryability for exhausted network retries', async (t) => {
  const server = http.createServer((request) => request.socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const session = await new HttpSession({ cookies: [], userAgent: 'test' }).initialize();
  await assert.rejects(
    () => session.request(`http://127.0.0.1:${port}/fail`, { maxAttempts: 2, retryDelayMs: 2 }),
    (error) => {
      assert.ok(error instanceof HttpRequestError);
      assert.equal(error.host, `127.0.0.1:${port}`);
      assert.equal(error.retryable, true);
      assert.match(error.code, /ECONNRESET|UND_ERR_SOCKET/);
      assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.match(error.message, /可直接重试/);
      return true;
    },
  );
  assert.equal(isRetryableError(Object.assign(new Error('reset'), { retryable: true })), true);
  assert.equal(isRetryableError(Object.assign(new Error('bad cert'), { retryable: false })), false);
});

test('retryTransient stops on non-retryable errors and succeeds after transient attempts', async () => {
  let attempts = 0;
  const value = await retryTransient(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('temporary'), { retryable: true });
    return 'ok';
  }, { attempts: 4, baseDelayMs: 1, maxDelayMs: 2 });
  assert.equal(value, 'ok');
  assert.equal(attempts, 3);
  assert.equal(formatDuration(1500), '1.5s');

  let failures = 0;
  await assert.rejects(() => retryTransient(async () => {
    failures += 1;
    throw Object.assign(new Error('permanent'), { retryable: false });
  }, { attempts: 4, baseDelayMs: 1 }), /permanent/);
  assert.equal(failures, 1);
});

test('runStage adds stage name and elapsed time while keeping error metadata', async () => {
  await assert.rejects(
    () => runStage('pdf_download', async () => {
      throw Object.assign(new Error('读取下载响应超时'), { code: 'TIMEOUT', retryable: true, host: 'example.org' });
    }),
    (error) => {
      assert.match(error.message, /^阶段「pdf_download」失败（耗时 \d+(?:ms|\.\ds)）：读取下载响应超时$/);
      assert.equal(error.stage, 'pdf_download');
      assert.equal(error.retryable, true);
      assert.equal(error.host, 'example.org');
      assert.equal(error.code, 'TIMEOUT');
      assert.ok(error.elapsedMs >= 0);
      return true;
    },
  );
});
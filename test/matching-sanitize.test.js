import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeTitle } from '../src/metadata.js';
import {
  authorsCompatibility,
  crossrefWorkMetadata,
  matchLiteratureIdentity,
  openAlexWorkMetadata,
  selectStrictCandidate,
} from '../src/matching.js';
import {
  displayUrl,
  presentDownloadResult,
  safePublicUrl,
  sanitizeFullTextLinks,
  sanitizeMcpPayload,
  sanitizeTextUrls,
} from '../src/sanitize.js';
import {
  clearVerificationLinks,
  createVerificationLink,
  resolveVerificationReference,
} from '../src/verification-store.js';
import { humanVerify } from '../src/verify.js';

test('normalizeTitle preserves meaningful C/C++ and C# differences', () => {
  assert.equal(normalizeTitle('C'), 'c');
  assert.notEqual(normalizeTitle('C'), normalizeTitle('C++'));
  assert.notEqual(normalizeTitle('C'), normalizeTitle('C#'));
  assert.equal(normalizeTitle('  C++  '), normalizeTitle('c ++'));
  assert.notEqual(normalizeTitle('A+B'), normalizeTitle('AB'));
});

test('literature identity requires DOI equality or title+author+year before high-confidence match', () => {
  const base = { title: 'Incomplete Multi-view Clustering', authors: ['Alice Zhang'], year: '2025', type: '会议' };

  const doiMatch = matchLiteratureIdentity({ ...base, doi: '10.1000/ABC' }, { title: 'Different title', doi: 'https://doi.org/10.1000/abc', authors: ['Bob'] });
  assert.equal(doiMatch.decision, 'match');
  assert.equal(doiMatch.confidence, 'high');
  assert.equal(doiMatch.reason, 'doi_match');

  const doiConflict = matchLiteratureIdentity({ ...base, doi: '10.1000/a' }, { ...base, doi: '10.1000/b' });
  assert.equal(doiConflict.decision, 'conflict');
  assert.equal(doiConflict.confidence, 'high');
  assert.equal(doiConflict.reason, 'doi_conflict');
  assert.equal(doiConflict.doiConflict, true);

  const strong = matchLiteratureIdentity(base, { ...base, doi: '10.1000/a' });
  assert.equal(strong.decision, 'match');
  assert.equal(strong.confidence, 'high');
  assert.equal(strong.reason, 'title_author_year_match');

  const titleOnly = matchLiteratureIdentity({ title: base.title }, { title: base.title });
  assert.equal(titleOnly.decision, 'candidate');
  assert.equal(titleOnly.confidence, 'low');
  assert.equal(titleOnly.reason, 'insufficient_metadata');

  const authorConflict = matchLiteratureIdentity(base, { ...base, authors: ['Bob Smith'] });
  assert.equal(authorConflict.decision, 'conflict');
  assert.equal(authorConflict.reason, 'author_conflict');

  const yearConflict = matchLiteratureIdentity(base, { ...base, year: '2022' });
  assert.equal(yearConflict.decision, 'conflict');
  assert.equal(yearConflict.reason, 'year_conflict');

  const yearNear = matchLiteratureIdentity(base, { ...base, year: '2024' });
  assert.equal(yearNear.decision, 'candidate');
  assert.equal(yearNear.reason, 'year_near_match');

  const typeDiff = matchLiteratureIdentity(base, { ...base, type: '期刊' });
  assert.equal(typeDiff.decision, 'candidate');
  assert.equal(typeDiff.reason, 'type_diff');

  assert.equal(authorsCompatibility(['Alice Zhang'], ['Bob Smith']), 'conflict');
  assert.equal(authorsCompatibility(['Alice Zhang'], ['A. Zhang']), 'match');
  assert.equal(authorsCompatibility(null, ['Alice']), 'unknown');
});

test('strict metadata candidate selection never substitutes a missing-DOI or title-only record', () => {
  const target = { title: 'C++ Memory Safety', authors: ['Alice Zhang'], year: '2024', type: '期刊' };
  const items = [
    { title: 'C++ Memory Safety', authors: ['Mallory'], year: '2024', type: 'journal-article', DOI: '10.1000/mallory' },
    { title: 'C++ Memory Safety', authors: ['Alice Zhang'], year: '2024', type: 'journal-article' },
  ];
  assert.equal(selectStrictCandidate(items, { ...target, doi: '10.1000/target' }, {
    toMetadata: crossrefWorkMetadata,
    source: 'crossref',
  }), null);
  assert.equal(selectStrictCandidate(items, target, { toMetadata: crossrefWorkMetadata }), null);

  const matchingDoi = { title: 'Different display title', authors: ['Other'], DOI: '10.1000/TARGET' };
  const selected = selectStrictCandidate([...items, matchingDoi], { ...target, doi: '10.1000/target' }, {
    toMetadata: crossrefWorkMetadata,
    source: 'crossref',
  });
  assert.equal(selected.item, matchingDoi);
  assert.equal(selected.identity.decision, 'match');
  assert.equal(selected.identity.reason, 'doi_match');

  const openAlexItems = [{
    title: 'C++ Memory Safety',
    publication_year: 2024,
    type: 'journal-article',
    authorships: [{ author: { display_name: 'Alice Zhang' } }],
    doi: 'https://doi.org/10.1000/oa',
  }];
  const openAlex = selectStrictCandidate(openAlexItems, target, { toMetadata: openAlexWorkMetadata, source: 'openalex' });
  assert.equal(openAlex.item, openAlexItems[0]);
  assert.equal(openAlex.identity.decision, 'match');
  assert.equal(openAlex.identity.source, 'openalex');

  assert.equal(selectStrictCandidate([{ title: 'C', author: [{ given: 'Alice', family: 'Zhang' }], issued: { 'date-parts': [[2024]] } }], {
    title: 'C++', authors: ['Alice Zhang'], year: '2024',
  }, { toMetadata: crossrefWorkMetadata }), null);
});

test('sanitizers remove query tokens and nested sensitive URLs while keeping verification ids', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nudt-sanitize-test-'));
  const previous = process.env.NUDT_MCP_DATA_DIR;
  process.env.NUDT_MCP_DATA_DIR = directory;
  t.after(async () => {
    await clearVerificationLinks().catch(() => {});
    if (previous === undefined) delete process.env.NUDT_MCP_DATA_DIR;
    else process.env.NUDT_MCP_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });

  assert.equal(displayUrl('https://x.test/path?token=secret#hash'), 'https://x.test/path');
  assert.equal(safePublicUrl('https://x.test/path?id=1&token=secret#hash'), 'https://x.test/path?id=1');
  assert.equal(sanitizeTextUrls('see https://x.test/p?token=abc and more'), 'see https://x.test/p and more');
  assert.deepEqual(sanitizeFullTextLinks([{ source: 'PDF', url: 'https://x.test/goread?id=9&token=secret' }]), [
    { source: 'PDF', url: 'https://x.test/goread' },
  ]);

  const raw = 'https://link.springer.com/chapter/1?token=secret-token&sid=abc';
  const presented = await presentDownloadResult({
    status: 'manual_action_required',
    reason: 'verification_required',
    landingUrl: raw,
  });
  assert.match(presented.verificationId, /^[a-f0-9]{32}$/);
  assert.equal(presented.landingUrl, 'https://link.springer.com/chapter/1');
  assert.equal(presented.verificationTool, 'human_verify');
  assert.ok(!JSON.stringify(presented).includes('secret-token'));
  assert.equal(await resolveVerificationReference(presented.verificationId), raw);
  assert.equal(await resolveVerificationReference(presented.landingUrl), raw);
  assert.equal(await resolveVerificationReference(raw), raw);
  assert.equal(await resolveVerificationReference('0123456789abcdef0123456789abcdef'), null);
  assert.equal(await resolveVerificationReference('https://example.org/other?token=x'), 'https://example.org/other?token=x');
  const storePath = join(directory, 'verification-links.json');
  assert.equal((await stat(storePath)).mode & 0o777, 0o600);
  assert.match(await readFile(storePath, 'utf8'), /secret-token/);

  const again = await presentDownloadResult(presented);
  assert.equal(again.verificationId, presented.verificationId);

  const sanitized = sanitizeMcpPayload({
    landingUrl: raw,
    nested: { verificationUrl: raw, url: 'https://x.test/p?sid=1', message: `open ${raw}` },
    items: [{ pageUrl: 'https://y.test/a?token=1', finalUrl: 'https://y.test/b?code=2' }],
    verificationId: presented.verificationId,
  });
  assert.equal(sanitized.landingUrl, 'https://link.springer.com/chapter/1');
  assert.equal(sanitized.nested.verificationUrl, 'https://link.springer.com/chapter/1');
  assert.equal(sanitized.nested.url, 'https://x.test/p');
  assert.equal(sanitized.nested.message, 'open https://link.springer.com/chapter/1');
  assert.equal(sanitized.items[0].pageUrl, 'https://y.test/a');
  assert.equal(sanitized.items[0].finalUrl, 'https://y.test/b');
  assert.equal(sanitized.verificationId, presented.verificationId);
  assert.ok(!JSON.stringify(sanitized).includes('secret-token'));

  const directId = await createVerificationLink('https://www.sciencedirect.com/science/article/pii/S1?token=abc');
  assert.match(directId, /^[a-f0-9]{32}$/);

  await assert.rejects(humanVerify({ verificationId: 'ffffffffffffffffffffffffffffffff' }), /无效或已过期/);
  await assert.rejects(humanVerify({}), /请提供 verificationId/);
});

test('sanitizeMcpPayload preserves caller input and externalIds verbatim', () => {
  const sanitized = sanitizeMcpPayload({
    url: 'https://x.test/p?token=secret',
    input: { url: 'https://external.test/x?code=abc', raw: 'A+B' },
    externalIds: { url: 'https://spreadsheet.example/row?token=keep', wos: 'WOS-1' },
  });
  assert.equal(sanitized.url, 'https://x.test/p');
  assert.deepEqual(sanitized.input, { url: 'https://external.test/x?code=abc', raw: 'A+B' });
  assert.deepEqual(sanitized.externalIds, { url: 'https://spreadsheet.example/row?token=keep', wos: 'WOS-1' });
});

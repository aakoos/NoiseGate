import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoiseGateError } from '../src/errors.js';
import { createOsvClient, dedupeByAlias, findFixedVersion, normalizeVuln } from '../src/osv.js';
import { OSV_DB, fakeOsvFetch, jsonResponse, osvRecord } from './helpers.js';

test('queryBatch sends only names and versions, and maps hits back', async () => {
  const { fetchImpl, calls } = fakeOsvFetch();
  const osv = createOsvClient({ fetchImpl });
  const hits = await osv.queryBatch([
    { name: 'lodash', version: '4.17.20', paths: ['secret/path'] },
    { name: 'left-pad', version: '1.3.0' },
  ]);
  assert.deepEqual([...hits.keys()], ['lodash@4.17.20']);
  assert.deepEqual(hits.get('lodash@4.17.20'), ['GHSA-tmpl-0000-0001', 'GHSA-trim-0000-0002']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    queries: [
      { package: { name: 'lodash', ecosystem: 'npm' }, version: '4.17.20' },
      { package: { name: 'left-pad', ecosystem: 'npm' }, version: '1.3.0' },
    ],
  });
});

test('queryBatch splits large inputs into calls of 1000', async () => {
  const { fetchImpl, calls } = fakeOsvFetch({});
  const osv = createOsvClient({ fetchImpl });
  const packages = Array.from({ length: 2300 }, (_, i) => ({ name: `pkg-${i}`, version: '1.0.0' }));
  await osv.queryBatch(packages);
  assert.deepEqual(calls.map((c) => c.body.queries.length), [1000, 1000, 300]);
});

test('queryBatch follows pagination for packages with many advisories', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length === 1) {
      return jsonResponse({ results: [{ vulns: [{ id: 'A-1' }], next_page_token: 'page2' }, { vulns: [{ id: 'B-1' }] }] });
    }
    return jsonResponse({ results: [{ vulns: [{ id: 'A-2' }, { id: 'A-1' }] }] });
  };
  const osv = createOsvClient({ fetchImpl });
  const hits = await osv.queryBatch([{ name: 'a', version: '1.0.0' }, { name: 'b', version: '1.0.0' }]);
  assert.deepEqual(hits.get('a@1.0.0'), ['A-1', 'A-2']);
  assert.deepEqual(hits.get('b@1.0.0'), ['B-1']);
  assert.equal(bodies[1].queries.length, 1, 'only the paginated package is asked again');
  assert.equal(bodies[1].queries[0].page_token, 'page2');
});

test('answers are cached, including "no vulnerabilities"', async () => {
  const { fetchImpl, calls } = fakeOsvFetch();
  const osv = createOsvClient({ fetchImpl });
  const packages = [{ name: 'lodash', version: '4.17.20' }, { name: 'clean', version: '1.0.0' }];
  await osv.queryBatch(packages);
  await osv.queryBatch(packages);
  await osv.getVuln('GHSA-tmpl-0000-0001');
  await osv.getVuln('GHSA-tmpl-0000-0001');
  assert.equal(calls.length, 2, 'one batch query and one detail request in total');
});

test('getVulns fetches each id once and skips ids that no longer exist', async () => {
  const { fetchImpl, calls } = fakeOsvFetch();
  const osv = createOsvClient({ fetchImpl });
  const progress = [];
  const records = await osv.getVulns(['GHSA-mini-0000-0004', 'GHSA-gone', 'GHSA-mini-0000-0004'], (done, total) => progress.push(`${done}/${total}`));
  assert.deepEqual([...records.keys()], ['GHSA-mini-0000-0004']);
  assert.equal(calls.length, 2);
  assert.deepEqual(progress.sort(), ['1/2', '2/2']);
});

test('transient failures are retried, lasting ones reported as OSV_UNAVAILABLE', async () => {
  let attempts = 0;
  const flaky = createOsvClient({
    retries: 2,
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) return jsonResponse({}, 503);
      if (attempts === 2) throw new Error('socket hang up');
      return jsonResponse({ results: [{}] });
    },
  });
  const hits = await flaky.queryBatch([{ name: 'a', version: '1.0.0' }]);
  assert.equal(hits.size, 0);
  assert.equal(attempts, 3);

  const down = createOsvClient({ retries: 0, fetchImpl: async () => jsonResponse({}, 500) });
  await assert.rejects(down.queryBatch([{ name: 'a', version: '1.0.0' }]), (err) => err instanceof NoiseGateError && err.code === 'OSV_UNAVAILABLE');
  const refused = createOsvClient({ retries: 0, fetchImpl: async () => jsonResponse({}, 400) });
  await assert.rejects(refused.queryBatch([{ name: 'a', version: '1.0.0' }]), (err) => err.code === 'OSV_UNAVAILABLE');
});

const range = (...events) => ({ ranges: [{ type: 'SEMVER', events }] });

test('findFixedVersion picks the fix of the range the installed version is in', () => {
  // One advisory, three maintained lines (semver's real ReDoS advisory looks like this).
  const entries = [
    range({ introduced: '7.0.0' }, { fixed: '7.5.2' }),
    range({ introduced: '6.0.0' }, { fixed: '6.3.1' }),
    range({ introduced: '0' }, { fixed: '5.7.2' }),
  ];
  assert.equal(findFixedVersion(entries, '5.7.1'), '5.7.2');
  assert.equal(findFixedVersion(entries, '6.3.0'), '6.3.1');
  assert.equal(findFixedVersion(entries, '7.3.4'), '7.5.2');
});

test('findFixedVersion: several intervals in one range, open ranges, last_affected', () => {
  const multi = [range({ introduced: '0' }, { fixed: '1.2.0' }, { introduced: '2.0.0' }, { fixed: '2.1.5' })];
  assert.equal(findFixedVersion(multi, '1.0.0'), '1.2.0');
  assert.equal(findFixedVersion(multi, '2.0.3'), '2.1.5');
  assert.equal(findFixedVersion([range({ introduced: '0' })], '3.0.0'), null, 'no fix released');
  assert.equal(findFixedVersion([range({ introduced: '1.0.0' }, { last_affected: '1.9.9' })], '1.5.0'), null);
  assert.equal(findFixedVersion([], '1.0.0'), null);
  assert.equal(findFixedVersion([range({ introduced: '0' }, { fixed: '1.0.0' })], 'not-semver'), null);
  // Listed as affected only by an explicit version list: the nearest later fix.
  assert.equal(findFixedVersion([range({ introduced: '5.0.0' }, { fixed: '5.0.1' }), range({ introduced: '4.0.0' }, { fixed: '4.2.0' })], '3.0.0'), '4.2.0');
  // GIT ranges carry commits, not versions.
  assert.equal(findFixedVersion([{ ranges: [{ type: 'GIT', events: [{ introduced: '0' }, { fixed: 'abc123' }] }] }], '1.0.0'), null);
});

test('normalizeVuln extracts what the triage and the plan need', () => {
  const raw = osvRecord({ id: 'GHSA-tmpl-0000-0001', name: 'lodash', fixed: '4.17.21', aliases: ['CVE-2021-23337'], summary: ' Command Injection in lodash ' });
  raw.affected.push({ package: { name: 'lodash-es', ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '9.9.9' }] }] });
  const vuln = normalizeVuln(raw, 'lodash', '4.17.20', { curated: { 'GHSA-tmpl-0000-0001': { package: 'lodash', functions: ['template'] } } });
  assert.equal(vuln.id, 'GHSA-tmpl-0000-0001');
  assert.equal(vuln.summary, 'Command Injection in lodash');
  assert.equal(vuln.url, 'https://github.com/advisories/GHSA-tmpl-0000-0001');
  assert.equal(vuln.fixedIn, '4.17.21', 'ranges of other packages in the same advisory are ignored');
  assert.equal(vuln.severity.score, 9.8);
  assert.deepEqual(vuln.functions, ['template']);
  assert.equal(vuln.functionsSource, 'curated');
  assert.equal(vuln.malware, false);
});

test('function data: OSV wins over the supplement, and the supplement must name the same package', () => {
  const raw = osvRecord({ id: 'GHSA-x', name: 'pkg', fixed: '2.0.0' });
  raw.affected[0].ecosystem_specific = { affected_functions: ['pkg.dangerous'] };
  const fromOsv = normalizeVuln(raw, 'pkg', '1.0.0', { curated: { 'GHSA-x': { package: 'pkg', functions: ['other'] } } });
  assert.deepEqual([fromOsv.functions, fromOsv.functionsSource], [['pkg.dangerous'], 'osv']);

  const plain = osvRecord({ id: 'GHSA-y', name: 'pkg', fixed: '2.0.0' });
  const wrongPackage = normalizeVuln(plain, 'pkg', '1.0.0', { curated: { 'GHSA-y': { package: 'another', functions: ['f'] } } });
  assert.deepEqual([wrongPackage.functions, wrongPackage.functionsSource], [[], null]);
});

test('malware and non-GitHub ids', () => {
  const vuln = normalizeVuln({ id: 'MAL-2025-99', details: 'Malicious code in evil\nmore text', affected: [{ package: { name: 'evil', ecosystem: 'npm' }, versions: ['1.0.0'] }] }, 'evil', '1.0.0');
  assert.equal(vuln.malware, true);
  assert.equal(vuln.severity.source, 'malware');
  assert.equal(vuln.summary, 'Malicious code in evil');
  assert.equal(vuln.url, 'https://osv.dev/vulnerability/MAL-2025-99');
  assert.equal(vuln.fixedIn, null);
});

test('dedupeByAlias merges mirrors of the same issue, keeping the GitHub advisory', () => {
  const make = (id, aliases, fixedIn = null, functions = []) => ({ id, aliases, fixedIn, functions, functionsSource: functions.length ? 'osv' : null });
  const out = dedupeByAlias([
    make('CVE-2021-1', ['GHSA-aaaa'], '1.2.3', ['f']),
    make('GHSA-aaaa', ['CVE-2021-1']),
    make('GHSA-bbbb', []),
    make('OSV-2021-7', ['CVE-2021-1']),
  ]);
  assert.deepEqual(out.map((v) => v.id), ['GHSA-aaaa', 'GHSA-bbbb']);
  assert.deepEqual(out[0].aliases.sort(), ['CVE-2021-1', 'OSV-2021-7']);
  assert.equal(out[0].fixedIn, '1.2.3');
  assert.deepEqual(out[0].functions, ['f']);
});

test('the shared fixture database is internally consistent', () => {
  for (const [key, records] of Object.entries(OSV_DB)) {
    const [name, version] = [key.slice(0, key.lastIndexOf('@')), key.slice(key.lastIndexOf('@') + 1)];
    for (const record of records) assert.ok(normalizeVuln(record, name, version).fixedIn, `${record.id} has a fix for ${key}`);
  }
});

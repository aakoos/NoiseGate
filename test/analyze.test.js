import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { analyze } from '../src/analyze.js';
import { parseArgs } from '../src/cli.js';
import { errorMessage, messages, pickLanguage } from '../src/cli/messages.js';
import { renderReport } from '../src/cli/render.js';
import { NoiseGateError } from '../src/errors.js';
import { createOsvClient } from '../src/osv.js';
import { dict } from '../web/i18n.js';
import { CURATED, OSV_DB, fakeOsvFetch, osvRecord, project } from './helpers.js';

function run(overrides = {}, options = {}, db = OSV_DB) {
  const fake = fakeOsvFetch(db);
  const events = [];
  const promise = analyze(project(overrides), {
    osv: createOsvClient({ fetchImpl: fake.fetchImpl }),
    useRegistry: false,
    curated: CURATED,
    onProgress: (event) => events.push(event),
    ...options,
  });
  return promise.then((result) => ({ result, events, calls: fake.calls }));
}

test('end to end: every alert gets a verdict, a reason and evidence', async () => {
  const { result } = await run();
  const verdicts = Object.fromEntries(result.alerts.map((a) => [a.key, `${a.verdict}/${a.reason}`]));
  assert.deepEqual(verdicts, {
    'jest-cli@26.6.3:GHSA-jest-0000-0005': 'noise/dev-only',
    'lodash@4.17.20:GHSA-tmpl-0000-0001': 'real/called',
    'lodash@4.17.20:GHSA-trim-0000-0002': 'noise/not-called',
    'minimist@1.2.5:GHSA-mini-0000-0004': 'noise/not-imported',
    'qs@6.5.2:GHSA-qs00-0000-0003': 'noise/dev-only',
    'qs@6.7.0:GHSA-qs00-0000-0003': 'real/transitive',
  });
  assert.deepEqual(result.stats, {
    packages: 11,
    prodPackages: 6,
    devPackages: 5,
    directPackages: 6,
    files: { prod: 2, tooling: 0, test: 1 },
    vulnerablePackages: 5,
    alerts: 6,
    real: 2,
    noise: 4,
    byReason: { 'dev-only': 2, called: 1, 'not-called': 1, 'not-imported': 1, transitive: 1 },
  });
  const called = result.alerts.find((a) => a.reason === 'called');
  assert.equal(called.severity.score, 7.2);
  assert.equal(called.fixedIn, '4.17.21');
  assert.equal(called.functionsSource, 'curated');
  assert.equal(called.evidence.calls[0].code, 'return _.template(text)({});');
  assert.deepEqual(result.project, {
    name: 'demo', source: { type: 'test', label: 'demo' }, ecosystem: 'npm', manager: 'npm', lockfile: 'package-lock.json', lockfileVersion: 3,
  });
  assert.equal(result.schema, 1);
  assert.deepEqual(result.warnings, []);
});

test('the plan covers the real alerts and is checked against OSV', async () => {
  const { result } = await run();
  assert.deepEqual(result.plan.map((s) => [s.package, s.from, s.to, s.strategy]), [
    ['lodash', '4.17.20', '4.17.21', 'install'],
    ['qs', '6.7.0', '6.7.3', 'override'],
  ]);
  assert.deepEqual(result.plan[0].alsoFixes, ['lodash@4.17.20:GHSA-trim-0000-0002']);
  assert.deepEqual(result.plan.map((s) => s.remaining), [[], []], 'verified: nothing known remains in the targets');
  assert.deepEqual(result.unfixable, []);
});

test('only package names and versions are sent to OSV', async () => {
  const { calls } = await run();
  const sent = JSON.stringify(calls);
  for (const secret of ['render', 'server.js', 'template(text)', 'express()', 'node_modules']) {
    assert.ok(!sent.includes(secret), `"${secret}" must not leave the machine`);
  }
  const first = calls[0].body.queries[0];
  assert.deepEqual(Object.keys(first).sort(), ['package', 'version']);
  assert.deepEqual(Object.keys(first.package).sort(), ['ecosystem', 'name']);
});

test('progress events arrive in pipeline order', async () => {
  const { events } = await run();
  const stages = events.map((e) => e.stage).filter((s, i, all) => s !== all[i - 1]);
  assert.deepEqual(stages, ['parsed', 'queried', 'details', 'alerts', 'scanned', 'plan', 'done']);
  assert.equal(events.find((e) => e.stage === 'parsed').packages, 11);
  const spikes = events.find((e) => e.stage === 'alerts').alerts;
  assert.equal(spikes.length, 6);
  assert.deepEqual(Object.keys(spikes[0]).sort(), ['key', 'label', 'package', 'score'], 'no verdict yet: the gate has not closed');
});

test('withdrawn advisories are dropped, duplicates merged', async () => {
  const db = {
    'lodash@4.17.20': [
      osvRecord({ id: 'GHSA-keep-0000-0001', name: 'lodash', fixed: '4.17.21', aliases: ['CVE-2021-1'] }),
      osvRecord({ id: 'CVE-2021-1', name: 'lodash', fixed: '4.17.21', aliases: ['GHSA-keep-0000-0001'] }),
      osvRecord({ id: 'GHSA-gone-0000-0002', name: 'lodash', fixed: '4.17.21', extra: { withdrawn: '2024-01-01T00:00:00Z' } }),
    ],
  };
  const { result } = await run({}, {}, db);
  assert.deepEqual(result.alerts.map((a) => a.id), ['GHSA-keep-0000-0001']);
  assert.deepEqual(result.alerts[0].aliases, ['CVE-2021-1']);
});

test('warnings: no source code, truncated input, old lockfile', async () => {
  const noSource = await run({ files: [] });
  assert.deepEqual(noSource.result.warnings, [{ code: 'NO_SOURCE' }]);
  assert.equal(noSource.result.alerts.find((a) => a.package.name === 'minimist').reason, 'no-source');
  assert.equal(noSource.result.stats.real, 4, 'nothing in production is ruled out without source');

  const truncated = await run({ truncated: true });
  assert.deepEqual(truncated.result.warnings, [{ code: 'TRUNCATED' }]);

  const v1 = await run({
    lockfile: { path: 'package-lock.json', text: JSON.stringify({ lockfileVersion: 1, dependencies: { lodash: { version: '4.17.20' } } }) },
  });
  assert.deepEqual(v1.result.warnings, [{ code: 'LOCK_V1' }]);
  assert.equal(v1.result.alerts.find((a) => a.reason === 'called').package.direct, true);
});

test('a clean project yields an empty, well-formed result', async () => {
  const { result } = await run({}, {}, {});
  assert.deepEqual([result.alerts, result.plan, result.unfixable], [[], [], []]);
  assert.deepEqual([result.stats.alerts, result.stats.real, result.stats.noise], [0, 0, 0]);
});

test('unknown lockfile names and OSV outages surface as coded errors', async () => {
  await assert.rejects(
    analyze(project({ lockfile: { path: 'bun.lockb', text: '' } }), { useRegistry: false }),
    (err) => err instanceof NoiseGateError && err.code === 'LOCK_UNSUPPORTED',
  );
  const down = createOsvClient({ retries: 0, fetchImpl: async () => { throw new Error('offline'); } });
  await assert.rejects(analyze(project(), { osv: down, useRegistry: false }), (err) => err.code === 'OSV_UNAVAILABLE');
});

// --- command line ---------------------------------------------------------------

test('renderReport prints the headline, the plan, the call path and the noise summary', async () => {
  const { result } = await run();
  const hu = renderReport(result, { lang: 'hu', color: false, width: 100 });
  assert.match(hu, /6 riasztás\. 2 valódi veszély\./);
  assert.match(hu, /npm install lodash@4\.17\.21/);
  assert.match(hu, /"overrides": \{ "qs": "\^6\.7\.3" \}/);
  assert.match(hu, /src\/render\.js:4 {2}return _\.template\(text\)\(\{\}\);/);
  assert.match(hu, /lodash › template\(\)/);
  assert.match(hu, /express@4\.17\.1 → qs@6\.7\.0/);
  assert.match(hu, /2 {2}csak fejlesztői eszközben/);
  assert.ok(!hu.includes('\x1b['), 'no colour codes unless asked for');
  assert.ok(!hu.includes('GHSA-mini-0000-0004'), 'noise details are opt-in');

  const en = renderReport(result, { lang: 'en', color: true, width: 100, showNoise: true });
  assert.match(en, /6 alerts\. 2 real threats\./);
  assert.ok(en.includes('\x1b[1;38;5;214m'));
  assert.match(en, /GHSA-mini-0000-0004/);
  assert.match(en, /functions searched for: trim, trimEnd/);

  const clean = renderReport((await run({}, {}, {})).result, { lang: 'en' });
  assert.match(clean, /No known vulnerabilities\./);
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['./app', '--json', '--lang', 'en']), { flags: { '--json': true, '--lang': 'en' }, positional: ['./app'] });
  assert.deepEqual(parseArgs(['serve', '--port=9000']), { flags: { '--port': '9000' }, positional: ['serve'] });
  assert.throws(() => parseArgs(['--frobnicate']), /Unknown option/);
});

test('language and error messages', () => {
  assert.equal(pickLanguage('en', {}), 'en');
  assert.equal(pickLanguage(undefined, { NOISEGATE_LANG: 'hu' }), 'hu');
  assert.equal(pickLanguage('xx', { NOISEGATE_LANG: 'hu' }), 'hu', 'an unknown language falls through');
  assert.match(errorMessage(new NoiseGateError('LOCK_UNSUPPORTED', 'x', { found: ['yarn.lock'] }), 'en'), /yarn\.lock/);
  assert.match(errorMessage(new Error('boom'), 'hu'), /Váratlan hiba: boom/);
});

const sameShape = (a, b, path = '') => {
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `keys differ at ${path || 'top level'}`);
  for (const key of Object.keys(a)) {
    assert.equal(typeof a[key], typeof b[key], `type differs at ${path}${key}`);
    if (a[key] && typeof a[key] === 'object') sameShape(a[key], b[key], `${path}${key}.`);
  }
};

test('Hungarian and English texts cover the same keys', () => {
  sameShape(messages.hu, messages.en);
  sameShape(dict.hu, dict.en);
});

test('the binary answers --version and --help, and exits 2 on a bad path', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const exec = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, NOISEGATE_LANG: 'en' } });
  const version = exec('--version');
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
  const help = exec('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const missing = exec('./definitely/not/here');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /No such file or directory/);
  assert.equal(exec('--nope').status, 2);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseNpmLock } from '../src/parsers/index.js';
import { scanProject } from '../src/reachability/javascript.js';
import { createTriage } from '../src/triage.js';
import { LOCK_V3, MANIFEST, SOURCES } from './helpers.js';

function triage(files = SOURCES, manifest = MANIFEST, lockJson = LOCK_V3) {
  const manifestText = JSON.stringify(manifest, null, 2);
  const lock = parseNpmLock(JSON.stringify(lockJson), manifestText);
  return createTriage({ lock, index: scanProject(files), manifestText });
}

const vuln = (functions = [], malware = false) => ({ functions, malware });
const NM = 'node_modules/';

test('called: the vulnerable function is used, with the path to it', () => {
  const outcome = triage().classify([`${NM}lodash`], vuln(['template']));
  assert.equal(outcome.verdict, 'real');
  assert.equal(outcome.reason, 'called');
  assert.deepEqual(outcome.evidence.calls.map((c) => `${c.file}:${c.line}`), ['src/render.js:4']);
  assert.deepEqual(outcome.evidence.imports.map((i) => `${i.file}:${i.line}`), ['src/render.js:1']);
  assert.deepEqual(outcome.evidence.entry, ['server.js', 'src/render.js']);
});

test('not-called: imported, every use accounted for, the function never used', () => {
  const outcome = triage().classify([`${NM}lodash`], vuln(['trim', 'trimEnd']));
  assert.equal(outcome.verdict, 'noise');
  assert.equal(outcome.reason, 'not-called');
  assert.deepEqual(outcome.evidence.searched, ['trim', 'trimEnd']);
});

test('imported: without function-level data, loading the package is enough', () => {
  const outcome = triage().classify([`${NM}lodash`], vuln());
  assert.deepEqual([outcome.verdict, outcome.reason], ['real', 'imported']);
  assert.equal(outcome.evidence.imports[0].code, "const _ = require('lodash');");
});

test('transitive: arrives through a direct dependency the code uses', () => {
  const outcome = triage().classify([`${NM}qs`], vuln());
  assert.deepEqual([outcome.verdict, outcome.reason], ['real', 'transitive']);
  assert.equal(outcome.evidence.via, 'express');
  assert.deepEqual(outcome.evidence.chain.map((p) => p.name), ['express', 'qs']);
  assert.equal(outcome.evidence.imports[0].file, 'server.js');
});

test('transitive stays real even when the advisory names a function', () => {
  // We cannot see what express does with qs, so function data must not filter it out.
  assert.equal(triage().classify([`${NM}qs`], vuln(['parse'])).reason, 'transitive');
});

test('not-imported: a production dependency nothing loads (tests do not count)', () => {
  const outcome = triage().classify([`${NM}minimist`], vuln());
  assert.deepEqual([outcome.verdict, outcome.reason], ['noise', 'not-imported']);
  assert.deepEqual(outcome.evidence.roots.sort(), ['jest', 'minimist']);
});

test('dev-only: in the development tree and not imported by shipping code', () => {
  const t = triage();
  assert.equal(t.classify([`${NM}jest-cli`], vuln()).reason, 'dev-only');
  assert.equal(t.classify([`${NM}jest-cli/${NM}qs`], vuln()).reason, 'dev-only');
});

test('an alert is as real as its most exposed installed copy', () => {
  const outcome = triage().classify([`${NM}jest-cli/${NM}qs`, `${NM}qs`], vuln());
  assert.equal(outcome.reason, 'transitive');
});

test('a command run from package.json scripts counts as use', () => {
  const outcome = triage().classify([`${NM}next`], vuln());
  assert.deepEqual([outcome.verdict, outcome.reason], ['real', 'imported']);
  assert.equal(outcome.evidence.imports[0].kind, 'script');
  assert.equal(outcome.evidence.imports[0].file, 'package.json');
  assert.match(outcome.evidence.imports[0].code, /"build": "next build"/);
  // ...but running a dev tool from a script does not make it production code.
  assert.equal(triage().classify([`${NM}jest`], vuln()).reason, 'dev-only');
});

test('malware is never filtered, not even in the dev tree', () => {
  const outcome = triage().classify([`${NM}jest-cli`], vuln([], true));
  assert.deepEqual([outcome.verdict, outcome.reason], ['real', 'malware']);
});

test('without source code nothing in production can be ruled out', () => {
  const t = triage([]);
  assert.equal(t.hasSource, false);
  assert.deepEqual([t.classify([`${NM}minimist`], vuln()).verdict, t.classify([`${NM}minimist`], vuln()).reason], ['real', 'no-source']);
  assert.equal(t.classify([`${NM}jest-cli`], vuln()).reason, 'dev-only');
});

test('a devDependency imported by shipping code is treated as production', () => {
  // Bundled front-ends routinely list runtime libraries under devDependencies.
  const files = [...SOURCES, { path: 'src/ui.js', text: "import { Button } from 'dev-ui';\nexport default Button;\n" }];
  const t = triage(files);
  const direct = t.classify([`${NM}dev-ui`], vuln());
  assert.deepEqual([direct.verdict, direct.reason, direct.devInProd], ['real', 'imported', true]);
  const inner = t.classify([`${NM}ui-core`], vuln());
  assert.deepEqual([inner.reason, inner.evidence.via, inner.devInProd], ['transitive', 'dev-ui', true]);
});

test('a loose config or preset file does not promote a whole dev tree', () => {
  // Regression: jest.preset.js in the project root once turned 91 dev-only alerts into real ones.
  const loose = [
    { path: 'jest.preset.js', text: "module.exports = require('jest/preset');\n" },
    { path: 'tailwind.config.js', text: "module.exports = { plugins: [require('dev-ui')] };\n" },
    { path: 'scripts/release.js', text: "const ui = require('dev-ui');\n" },
    { path: 'src/widget.test.js', text: "import { Button } from 'dev-ui';\n" },
  ];
  const t = triage([...SOURCES, ...loose]);
  assert.equal(t.classify([`${NM}jest-cli`], vuln()).reason, 'dev-only');
  assert.equal(t.classify([`${NM}dev-ui`], vuln()).reason, 'dev-only');
  assert.equal(t.classify([`${NM}ui-core`], vuln()).reason, 'dev-only');
});

test('a root-level file counts as shipping only when something points at it', () => {
  const file = { path: 'worker.js', text: "const ui = require('dev-ui');\n" };
  assert.equal(triage([...SOURCES, file]).classify([`${NM}dev-ui`], vuln()).reason, 'dev-only');
  const viaScript = { ...MANIFEST, scripts: { ...MANIFEST.scripts, work: 'node worker.js' } };
  assert.equal(triage([...SOURCES, file], viaScript).classify([`${NM}dev-ui`], vuln()).reason, 'imported');
  const viaMain = { ...MANIFEST, main: './worker.js' };
  assert.equal(triage([...SOURCES, file], viaMain).classify([`${NM}dev-ui`], vuln()).reason, 'imported');
  const importer = { path: 'src/boot.js', text: "require('../worker');\n" };
  assert.equal(triage([...SOURCES, file, importer]).classify([`${NM}dev-ui`], vuln()).reason, 'imported');
});

test('production packages imported from build scripts still count as used', () => {
  const files = [{ path: 'src/index.js', text: 'export const x = 1;\n' }, { path: 'scripts/seed.js', text: "const argv = require('minimist')(process.argv);\n" }];
  assert.equal(triage(files).classify([`${NM}minimist`], vuln()).reason, 'imported');
});

test('not-called is withheld when a used dependency could still call the function', () => {
  // The project imports qs itself without calling parse(), but express (which it uses) depends on qs too.
  const files = [...SOURCES, { path: 'src/query.js', text: "const qs = require('qs');\nmodule.exports = (o) => qs.stringify(o);\n" }];
  const outcome = triage(files).classify([`${NM}qs`], vuln(['parse']));
  assert.deepEqual([outcome.verdict, outcome.reason, outcome.evidence.via], ['real', 'transitive', 'express']);
});

test('a nested copy is not what the project’s own import resolves to', () => {
  const files = [{ path: 'src/index.js', text: "const qs = require('qs');\n" }];
  const lockJson = structuredClone(LOCK_V3);
  delete lockJson.packages[''].dependencies.express;
  const t = triage(files, { ...MANIFEST, dependencies: { lodash: '4.17.20' } }, lockJson);
  assert.equal(t.classify([`${NM}jest-cli/${NM}qs`], vuln()).reason, 'dev-only');
  assert.equal(t.classify([`${NM}qs`], vuln()).reason, 'imported', 'the hoisted copy is the one a phantom import loads');
});

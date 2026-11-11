import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consolidatePlan, verifyTargets } from '../src/consolidate.js';
import { createOsvClient } from '../src/osv.js';
import { parseNpmLock } from '../src/parsers/index.js';
import { buildPlan, riskOf } from '../src/plan.js';
import { LOCK_V3, MANIFEST, fakeOsvFetch, fakeRegistry, osvRecord } from './helpers.js';

const lockOf = (json = LOCK_V3) => parseNpmLock(JSON.stringify(json), JSON.stringify(MANIFEST));

/** A triaged alert, as analyze.js would hand it to the planner. */
function alert(lock, name, version, { id, verdict = 'real', fixedIn = null, score = 7.5 }) {
  const nodes = [...lock.packages.values()].filter((n) => n.name === name && n.version === version);
  return {
    key: `${name}@${version}:${id}`,
    id,
    package: { name, version, direct: nodes.some((n) => n.direct), dev: nodes.every((n) => n.dev), paths: nodes.map((n) => n.path) },
    severity: { score },
    fixedIn,
    verdict,
  };
}

test('riskOf: patch 1, minor 1.5, major 4, and 0.x minors are priced as breaking', () => {
  assert.deepEqual(riskOf('1.2.3', '1.2.9'), { bump: 'patch', breaking: false, risk: 1 });
  assert.deepEqual(riskOf('1.2.3', '1.4.0'), { bump: 'minor', breaking: false, risk: 1.5 });
  assert.deepEqual(riskOf('1.2.3', '2.0.0'), { bump: 'major', breaking: true, risk: 4 });
  assert.deepEqual(riskOf('0.21.1', '0.21.2'), { bump: 'patch', breaking: false, risk: 1 });
  assert.deepEqual(riskOf('0.21.1', '0.30.0'), { bump: 'minor', breaking: true, risk: 4 });
});

test('one step per package, aimed at the highest fix among its real alerts', () => {
  const lock = lockOf();
  const { plan, unfixable } = buildPlan({
    lock,
    alerts: [
      alert(lock, 'lodash', '4.17.20', { id: 'A', fixedIn: '4.17.21', score: 7.2 }),
      alert(lock, 'lodash', '4.17.20', { id: 'B', fixedIn: '4.17.23', score: 6.5 }),
      alert(lock, 'lodash', '4.17.20', { id: 'C', fixedIn: '4.17.21', score: 5.3, verdict: 'noise' }),
      alert(lock, 'lodash', '4.17.20', { id: 'D', fixedIn: '5.0.0', score: 9.8, verdict: 'noise' }),
    ],
  });
  assert.equal(unfixable.length, 0);
  assert.equal(plan.length, 1);
  const [step] = plan;
  assert.equal(step.to, '4.17.23', 'noise must not drag the target to a major version');
  assert.equal(step.command, 'npm install lodash@4.17.23');
  assert.deepEqual(step.fixes, ['lodash@4.17.20:A', 'lodash@4.17.20:B']);
  assert.deepEqual(step.alsoFixes, ['lodash@4.17.20:C'], 'noise that the same upgrade closes is reported, D is not');
  assert.equal(step.severitySum, 13.7);
  assert.deepEqual([step.bump, step.risk, step.score], ['patch', 1, 13.7]);
});

test('packages with only filtered alerts are not in the plan', () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'minimist', '1.2.5', { id: 'A', fixedIn: '1.2.6', verdict: 'noise' })] });
  assert.deepEqual(plan, []);
});

test('real alerts without a fixed version are listed separately', () => {
  const lock = lockOf();
  const { plan, unfixable } = buildPlan({
    lock,
    alerts: [
      alert(lock, 'minimist', '1.2.5', { id: 'NOFIX' }),
      alert(lock, 'lodash', '4.17.20', { id: 'A', fixedIn: '4.17.21' }),
      alert(lock, 'lodash', '4.17.20', { id: 'B' }),
    ],
  });
  assert.deepEqual(unfixable, [{ id: 'minimist@1.2.5', package: 'minimist', version: '1.2.5', alerts: ['minimist@1.2.5:NOFIX'] }]);
  assert.deepEqual(plan[0].leftover, ['lodash@4.17.20:B']);
});

test('ranking: severity fixed divided by risk', () => {
  const lock = lockOf();
  const { plan } = buildPlan({
    lock,
    alerts: [
      alert(lock, 'lodash', '4.17.20', { id: 'A', fixedIn: '5.0.0', score: 9.8 }), // 9.8 / 4 = 2.45
      alert(lock, 'minimist', '1.2.5', { id: 'B', fixedIn: '1.2.6', score: 5.3 }), // 5.3 / 1 = 5.3
      alert(lock, 'express', '4.17.1', { id: 'C', fixedIn: '4.19.0', score: 6.0 }), // 6.0 / 1.5 = 4
    ],
  });
  assert.deepEqual(plan.map((s) => [s.package, s.score]), [['minimist', 5.3], ['express', 4], ['lodash', 2.45]]);
});

test('dev-only direct dependencies are installed with --save-dev', () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'jest', '26.6.3', { id: 'A', fixedIn: '27.0.0' })] });
  assert.equal(plan[0].command, 'npm install --save-dev jest@27.0.0');
});

test('a transitive package is updated in place when its parents allow the fixed version', () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.5.2', { id: 'A', fixedIn: '6.5.3' })] });
  assert.deepEqual([plan[0].strategy, plan[0].command, plan[0].manifestPatch], ['update', 'npm update qs', null]);
  assert.deepEqual(plan[0].roots.map((r) => r.name), ['jest']);
});

test('...and overridden when a parent pins the vulnerable version', () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.7.0', { id: 'A', fixedIn: '6.7.3', score: 7.5 })] });
  const [step] = plan;
  assert.equal(step.strategy, 'override');
  assert.deepEqual(step.manifestPatch, { overrides: { qs: '^6.7.3' } });
  assert.equal(step.command, 'npm install');
  assert.deepEqual(step.blockers.map((b) => `${b.parent}@${b.parentVersion} ${b.range} ${b.direct}`).sort(), [
    'body-parser@1.19.0 6.7.0 false',
    'express@4.17.1 6.7.0 true',
  ]);
  assert.equal(step.risk, 1.5, 'forcing a version a parent did not ask for is never priced as a plain patch');
  assert.equal(step.score, 5);
});

// --- consolidation -------------------------------------------------------------

const REGISTRY = {
  express: {
    '4.17.1': { dependencies: { qs: '6.7.0', 'body-parser': '1.19.0' } },
    '4.17.3': { dependencies: { qs: '6.9.7', 'body-parser': '1.19.2' } },
    '4.18.2': { dependencies: { qs: '6.11.0', 'body-parser': '1.20.1' } },
    '4.19.0-beta.1': { dependencies: { qs: '6.11.0', 'body-parser': '1.20.1' } },
    '5.0.0': { dependencies: { qs: '6.13.0', 'body-parser': '^2.0.1' } },
  },
  'body-parser': {
    '1.19.0': { dependencies: { qs: '6.7.0' } },
    '1.19.2': { dependencies: { qs: '6.9.7' } },
    '1.20.1': { dependencies: { qs: '6.11.0' } },
    '2.0.1': { dependencies: { qs: '^6.13.0' } },
  },
  qs: { '6.7.0': {}, '6.7.3': {}, '6.9.7': {}, '6.11.0': {}, '6.13.0': {} },
};

test('consolidation folds a pinned transitive package into its parent’s upgrade', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({
    lock,
    alerts: [
      alert(lock, 'express', '4.17.1', { id: 'E', fixedIn: '4.17.3', score: 6.1 }),
      alert(lock, 'qs', '6.7.0', { id: 'Q', fixedIn: '6.7.3', score: 7.5 }),
      alert(lock, 'body-parser', '1.19.0', { id: 'B', fixedIn: '1.19.2', score: 7.5 }),
    ],
  });
  assert.equal(plan.length, 3);
  const merged = await consolidatePlan({ plan, lock, registry: fakeRegistry(REGISTRY) });
  assert.equal(merged.length, 1);
  const [step] = merged;
  assert.equal(step.package, 'express');
  assert.equal(step.to, '4.17.3', 'the lowest version that already brings everything, not the newest');
  assert.equal(step.command, 'npm install express@4.17.3');
  assert.deepEqual(step.includes.map((i) => `${i.package} ${i.from}>${i.to}`).sort(), ['body-parser 1.19.0>1.19.2', 'qs 6.7.0>6.9.7']);
  assert.deepEqual(step.fixes, ['express@4.17.1:E']);
  assert.equal(step.score, 21.1, '(6.1 + 7.5 + 7.5) / 1 for a patch bump');
});

test('consolidation creates a parent step when only its children are vulnerable', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.7.0', { id: 'Q', fixedIn: '6.7.3', score: 7.5 })] });
  const merged = await consolidatePlan({ plan, lock, registry: fakeRegistry(REGISTRY) });
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].package, merged[0].from, merged[0].to, merged[0].strategy], ['express', '4.17.1', '4.17.3', 'install']);
  assert.deepEqual(merged[0].fixes, []);
  assert.deepEqual(merged[0].includes[0].fixes, ['qs@6.7.0:Q']);
});

test('a breaking parent upgrade is offered as an alternative, not imposed', async () => {
  const lock = lockOf();
  const registry = fakeRegistry({ ...REGISTRY, express: { '4.17.1': REGISTRY.express['4.17.1'], '5.0.0': REGISTRY.express['5.0.0'] } });
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.7.0', { id: 'Q', fixedIn: '6.7.3' })] });
  const merged = await consolidatePlan({ plan, lock, registry });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].strategy, 'override', 'the override stays the primary fix');
  assert.deepEqual(merged[0].alternative, {
    package: 'express', from: '4.17.1', to: '5.0.0', bump: 'major', breaking: true, command: 'npm install express@5.0.0',
  });
});

test('an in-range update is left alone when the parent has no alert of its own', async () => {
  const lock = lockOf();
  const registry = fakeRegistry({});
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.5.2', { id: 'Q', fixedIn: '6.5.3' })] });
  const merged = await consolidatePlan({ plan, lock, registry });
  assert.deepEqual(merged.map((s) => s.command), ['npm update qs']);
  assert.deepEqual(registry.asked, [], 'no registry lookups when there is nothing to gain');
});

test('without registry data the plan is returned unchanged', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'qs', '6.7.0', { id: 'Q', fixedIn: '6.7.3' })] });
  const merged = await consolidatePlan({ plan, lock, registry: fakeRegistry({}) });
  assert.deepEqual(merged.map((s) => [s.package, s.strategy]), [['qs', 'override']]);
});

// --- verification against OSV ----------------------------------------------------

test('verifyTargets steps past a fix version that a newer advisory hits', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'lodash', '4.17.20', { id: 'OLD', fixedIn: '4.18.0', score: 8 })] });
  const db = {
    'lodash@4.18.0': [osvRecord({ id: 'GHSA-new0-0000-0001', name: 'lodash', introduced: '4.18.0', fixed: '4.18.1' })],
  };
  const osv = createOsvClient({ fetchImpl: fakeOsvFetch(db).fetchImpl });
  const [step] = await verifyTargets({ plan, osv, ecosystem: 'npm' });
  assert.equal(step.to, '4.18.1');
  assert.equal(step.command, 'npm install lodash@4.18.1');
  assert.deepEqual(step.remaining, []);
});

test('verifyTargets reports what it cannot clear instead of escalating the risk', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'lodash', '4.17.20', { id: 'OLD', fixedIn: '4.17.21' })] });
  const db = {
    'lodash@4.17.21': [osvRecord({ id: 'GHSA-big0-0000-0001', name: 'lodash', introduced: '0', fixed: '5.0.0' })],
  };
  const osv = createOsvClient({ fetchImpl: fakeOsvFetch(db).fetchImpl });
  const [step] = await verifyTargets({ plan, osv, ecosystem: 'npm' });
  assert.equal(step.to, '4.17.21', 'a patch is not silently turned into a major upgrade');
  assert.deepEqual(step.remaining, ['GHSA-big0-0000-0001']);
});

test('verifyTargets is best-effort: OSV being down leaves the plan intact', async () => {
  const lock = lockOf();
  const { plan } = buildPlan({ lock, alerts: [alert(lock, 'lodash', '4.17.20', { id: 'OLD', fixedIn: '4.17.21' })] });
  const osv = createOsvClient({ retries: 0, fetchImpl: async () => { throw new Error('offline'); } });
  const [step] = await verifyTargets({ plan, osv, ecosystem: 'npm' });
  assert.equal(step.to, '4.17.21');
  assert.equal(step.remaining, null, 'null means "not verified", an empty list means "verified clean"');
});

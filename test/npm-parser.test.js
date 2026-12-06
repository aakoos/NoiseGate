import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoiseGateError } from '../src/errors.js';
import { createGraph, isHoisted } from '../src/graph.js';
import { lockfileSpec, parseNpmLock } from '../src/parsers/index.js';
import { LOCK_V3, MANIFEST } from './helpers.js';

const parseDemo = () => parseNpmLock(JSON.stringify(LOCK_V3), JSON.stringify(MANIFEST));

test('reads every package with its dev flag', () => {
  const lock = parseDemo();
  assert.equal(lock.ecosystem, 'npm');
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, 'demo');
  assert.equal(lock.packages.size, 11);
  assert.equal(lock.packages.get('node_modules/jest').dev, true);
  assert.equal(lock.packages.get('node_modules/express').dev, false);
  assert.equal(lock.packages.get('node_modules/jest-cli/node_modules/qs').version, '6.5.2');
  assert.deepEqual(lock.packages.get('node_modules/next').bin, ['next']);
});

test('finds the direct dependencies and whether they are dev-only', () => {
  const lock = parseDemo();
  const roots = Object.fromEntries(lock.roots.map((r) => [r.name, r.dev]));
  assert.deepEqual(roots, { express: false, lodash: false, minimist: false, next: false, jest: true, 'dev-ui': true });
  assert.equal(lock.packages.get('node_modules/lodash').direct, true);
  assert.equal(lock.packages.get('node_modules/qs').direct, false);
});

test('resolves dependencies the way Node does: nearest node_modules first', () => {
  const lock = parseDemo();
  const jestCli = lock.packages.get('node_modules/jest-cli');
  assert.equal(jestCli.deps.find((d) => d.name === 'qs').to, 'node_modules/jest-cli/node_modules/qs');
  assert.equal(jestCli.deps.find((d) => d.name === 'minimist').to, 'node_modules/minimist');
  const express = lock.packages.get('node_modules/express');
  assert.equal(express.deps.find((d) => d.name === 'qs').to, 'node_modules/qs');
});

test('records who depends on a package, with the declared range', () => {
  const lock = parseDemo();
  const edges = lock.dependents.get('node_modules/qs').map((e) => `${e.from}:${e.range}`).sort();
  assert.deepEqual(edges, ['node_modules/body-parser:6.7.0', 'node_modules/express:6.7.0']);
  const minimist = lock.dependents.get('node_modules/minimist');
  assert.ok(minimist.some((e) => e.from === null && e.range === '1.2.5'), 'declared by the project itself');
  assert.ok(minimist.some((e) => e.from === 'node_modules/jest-cli'));
});

test('graph: which direct dependencies lead to a package, by the shortest chain', () => {
  const lock = parseDemo();
  const graph = createGraph(lock);
  const reach = graph.rootsOf('node_modules/qs');
  assert.deepEqual(reach.map((r) => r.root.name), ['express']);
  assert.deepEqual(graph.describeChain(reach[0].chain), [
    { name: 'express', version: '4.17.1' },
    { name: 'qs', version: '6.7.0' },
  ]);
  const nested = graph.rootsOf('node_modules/jest-cli/node_modules/qs');
  assert.deepEqual(nested.map((r) => r.root.name), ['jest']);
  assert.equal(nested[0].chain.length, 3);
  const both = graph.rootsOf('node_modules/minimist').map((r) => r.root.name).sort();
  assert.deepEqual(both, ['jest', 'minimist']);
  assert.equal(isHoisted('node_modules/qs'), true);
  assert.equal(isHoisted('node_modules/jest-cli/node_modules/qs'), false);
});

test('aliases, workspaces, links and git dependencies', () => {
  const lock = parseNpmLock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'mono', workspaces: ['packages/*'], dependencies: { 'my-alias': 'npm:real-name@^1.0.0' } },
        'packages/app': { name: '@mono/app', version: '1.0.0', dependencies: { left: '^1.0.0', '@mono/lib': '*' } },
        'packages/lib': { name: '@mono/lib', version: '1.0.0', devDependencies: { right: '^2.0.0' } },
        'node_modules/@mono/app': { resolved: 'packages/app', link: true },
        'node_modules/@mono/lib': { resolved: 'packages/lib', link: true },
        'node_modules/my-alias': { name: 'real-name', version: '1.4.0' },
        'node_modules/left': { version: '1.0.0', peerDependencies: { right: '>=2' } },
        'node_modules/right': { version: '2.0.0', dev: true },
        'node_modules/from-git': { version: 'git+ssh://git@github.com/a/b.git#abc' },
        'packages/app/node_modules/pinned': { version: '3.0.0' },
      },
    }),
  );
  assert.equal(lock.packages.get('node_modules/my-alias').name, 'real-name', 'an alias is looked up under its real name');
  assert.equal(lock.packages.has('node_modules/@mono/app'), false, 'workspace links are the user’s own code');
  assert.equal(lock.packages.get('node_modules/from-git').queryable, false);
  assert.equal(lock.packages.get('node_modules/left').deps.find((d) => d.name === 'right').kind, 'peer');
  const roots = Object.fromEntries(lock.roots.map((r) => [r.name, r.dev]));
  assert.deepEqual(roots, { 'real-name': false, left: false, right: true }, 'workspace dependencies count as direct');
});

test('v1 lockfiles are converted, using package.json for the direct dependencies', () => {
  const v1 = {
    name: 'old',
    lockfileVersion: 1,
    dependencies: {
      express: { version: '4.16.0', requires: { qs: '6.5.1' } },
      qs: { version: '6.5.1' },
      mocha: { version: '5.0.0', dev: true, requires: { debug: '3.1.0' }, dependencies: { debug: { version: '3.1.0', dev: true } } },
      forked: { version: 'github:someone/forked#abc' },
    },
  };
  const manifest = { name: 'old', dependencies: { express: '^4.16.0' }, devDependencies: { mocha: '^5.0.0' } };
  const lock = parseNpmLock(JSON.stringify(v1), JSON.stringify(manifest));
  assert.equal(lock.lockfileVersion, 1);
  assert.equal(lock.packages.get('node_modules/mocha/node_modules/debug').dev, true);
  assert.equal(lock.packages.get('node_modules/express').deps[0].to, 'node_modules/qs');
  assert.deepEqual(Object.fromEntries(lock.roots.map((r) => [r.name, r.dev])), { express: false, mocha: true });

  const guessed = parseNpmLock(JSON.stringify(v1));
  assert.deepEqual(guessed.roots.map((r) => r.name).sort(), ['express', 'forked', 'mocha'], 'without package.json: whatever nobody else requires');
});

test('rejects files that are not npm lockfiles', () => {
  assert.throws(() => parseNpmLock('{ not json'), (err) => err instanceof NoiseGateError && err.code === 'LOCK_INVALID_JSON');
  assert.throws(() => parseNpmLock('[]'), (err) => err.code === 'LOCK_UNSUPPORTED_FORMAT');
  assert.throws(() => parseNpmLock('{"name":"x"}'), (err) => err.code === 'LOCK_UNSUPPORTED_FORMAT');
  assert.throws(() => parseNpmLock('null'), (err) => err.code === 'LOCK_INVALID_JSON');
});

test('lockfile names map to parsers', () => {
  assert.equal(lockfileSpec('package-lock.json').ecosystem, 'npm');
  assert.equal(lockfileSpec('npm-shrinkwrap.json').ecosystem, 'npm');
  assert.equal(lockfileSpec('pnpm-lock.yaml').ecosystem, 'npm');
  assert.equal(lockfileSpec('yarn.lock').ecosystem, 'npm');
  assert.equal(lockfileSpec('bun.lock'), null);
});

/**
 * pnpm-lock.yaml and yarn.lock readers.
 *
 * test/fixtures/lockfiles holds real lockfiles that pnpm 7, 8, 10 and Yarn 1, 4
 * wrote for test/fixtures/lockfiles/package.json. All five must describe the same graph.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { analyze } from '../src/analyze.js';
import { NoiseGateError } from '../src/errors.js';
import { createOsvClient } from '../src/osv.js';
import { lockfileSpec, parsePnpmLock, parseYarnLock } from '../src/parsers/index.js';
import { parseYaml, parseYamlDocuments } from '../src/parsers/yaml.js';
import { isHoisted } from '../src/graph.js';
import { buildPlan, patchText } from '../src/plan.js';
import { CURATED, OSV_DB, fakeOsvFetch, fakeRegistry, project } from './helpers.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/lockfiles/${name}`, import.meta.url), 'utf8');
const MANIFEST_TEXT = fixture('package.json');

const REAL = [
  ['pnpm-v9.yaml', parsePnpmLock, 'pnpm', 9],
  ['pnpm-v6.yaml', parsePnpmLock, 'pnpm', 6],
  ['pnpm-v5.yaml', parsePnpmLock, 'pnpm', 5.4],
  ['yarn-v1.lock', parseYarnLock, 'yarn', 1],
  ['yarn-berry.lock', parseYarnLock, 'yarn-berry', 10],
];

/** name@version -> "dev direct" flags, the part every format must agree on. */
function summary(lock) {
  const out = {};
  for (const node of lock.packages.values()) {
    out[`${node.name}@${node.version}`] = [node.dev ? 'dev' : 'prod', node.direct ? 'direct' : ''].join(' ').trim();
  }
  return out;
}

const EXPECTED = {
  'agent-base@6.0.2': 'dev direct',
  'ansi-regex@5.0.1': 'prod',
  'debug@2.6.9': 'prod direct',
  'debug@4.4.3': 'dev',
  'emoji-regex@8.0.0': 'prod',
  'is-fullwidth-code-point@3.0.0': 'prod',
  'js-tokens@4.0.0': 'prod',
  'lodash@4.17.20': 'prod direct',
  'loose-envify@1.4.0': 'prod',
  'minimist@1.2.8': 'dev',
  'mkdirp@0.5.5': 'dev direct',
  'ms@2.0.0': 'prod',
  'ms@2.1.3': 'dev',
  'react-dom@18.2.0': 'prod direct',
  'react@18.2.0': 'prod direct',
  'scheduler@0.23.2': 'prod',
  'string-width@4.2.3': 'prod direct',
  'strip-ansi@6.0.1': 'prod',
};

for (const [file, parse, manager, version] of REAL) {
  test(`${file}: real lockfile gives the same graph as every other format`, () => {
    const lock = parse(fixture(file), MANIFEST_TEXT);
    assert.equal(lock.ecosystem, 'npm');
    assert.equal(lock.manager, manager);
    assert.equal(lock.lockfileVersion, version);
    assert.equal(lock.name, 'real-demo');
    assert.deepEqual(summary(lock), EXPECTED);

    const roots = Object.fromEntries(lock.roots.map((r) => [r.name, r.dev]));
    assert.deepEqual(roots, {
      'agent-base': true,
      debug: false,
      lodash: false,
      mkdirp: true,
      react: false,
      'react-dom': false,
      'string-width': false,
    });

    // The project's own require('debug') finds 2.6.9; 4.4.3 belongs to agent-base.
    const debugs = [...lock.packages.values()].filter((n) => n.name === 'debug');
    const hoisted = debugs.filter((n) => isHoisted(n.path)).map((n) => n.version);
    assert.deepEqual(hoisted, ['2.6.9']);

    // Edges point both ways and agree.
    const ms = [...lock.packages.values()].find((n) => n.name === 'ms' && n.version === '2.1.3');
    const [edge] = lock.dependents.get(ms.path);
    assert.equal(lock.packages.get(edge.from).name, 'debug');
    assert.equal(lock.packages.get(edge.from).version, '4.4.3');
  });
}

test('yarn.lock keeps the ranges parents ask for; pnpm does not record them', () => {
  for (const [file, parse] of REAL) {
    const lock = parse(fixture(file), MANIFEST_TEXT);
    const minimist = [...lock.packages.values()].find((n) => n.name === 'minimist');
    const [edge] = lock.dependents.get(minimist.path);
    assert.equal(edge.range, file.startsWith('yarn') ? '^1.2.5' : null, file);
  }
});

test('Yarn 1 without package.json: packages nobody depends on count as direct', () => {
  const lock = parseYarnLock(fixture('yarn-v1.lock'), null);
  assert.deepEqual(lock.roots.map((r) => r.name).sort(), ['agent-base', 'debug', 'lodash', 'mkdirp', 'react', 'react-dom', 'string-width']);
  assert.ok(lock.roots.every((r) => r.dev === false), 'without a manifest nothing is known to be dev-only');
});

test('pnpm workspaces: every importer declares roots, link: points at own code', () => {
  const text = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^5.0.0
        version: 5.4.5

  packages/api:
    dependencies:
      shared:
        specifier: workspace:*
        version: link:../shared
      qs:
        specifier: ^6.7.0
        version: 6.7.0

  packages/shared:
    dependencies:
      qs:
        specifier: 6.5.2
        version: 6.5.2

packages:

  qs@6.5.2:
    resolution: {integrity: sha512-a}

  qs@6.7.0:
    resolution: {integrity: sha512-b}

  typescript@5.4.5:
    resolution: {integrity: sha512-c}
    hasBin: true

snapshots:

  qs@6.5.2: {}

  qs@6.7.0: {}

  typescript@5.4.5: {}
`;
  const lock = parsePnpmLock(text);
  const roots = Object.fromEntries(lock.roots.map((r) => [`${r.name}@${lock.packages.get(r.path).version}`, r]));
  assert.deepEqual(Object.keys(roots).sort(), ['qs@6.5.2', 'qs@6.7.0', 'typescript@5.4.5']);
  assert.deepEqual(roots['qs@6.7.0'].declaredIn, ['packages/api']);
  assert.equal(roots['typescript@5.4.5'].dev, true);
  assert.equal(lock.packages.size, 3, 'the linked workspace package is not a dependency');
  // Two versions of qs are both importable, each from its own workspace package.
  const qsPaths = lock.roots.filter((r) => r.name === 'qs').map((r) => r.path).sort();
  assert.deepEqual(qsPaths, ['node_modules/qs', 'packages/shared/node_modules/qs']);
});

test('pnpm 12 lockfiles with a boot document are read from the last document', () => {
  const text = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.3.4
        version: 12.3.4

packages:

  pnpm@12.3.4:
    resolution: {integrity: sha512-p}

snapshots:

  pnpm@12.3.4: {}
---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lodash:
        specifier: ^4.17.20
        version: 4.17.20

packages:

  lodash@4.17.20:
    resolution: {integrity: sha512-l}

snapshots:

  lodash@4.17.20: {}
`;
  const lock = parsePnpmLock(text);
  assert.deepEqual([...lock.packages.values()].map((n) => `${n.name}@${n.version}`), ['lodash@4.17.20']);
});

test('pnpm peer and patch suffixes collapse to one package per version', () => {
  const text = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0(patch_hash=abc123)(react@18.2.0)
      b:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-a}
    peerDependencies:
      react: '>=17'

  b@1.0.0:
    resolution: {integrity: sha512-b}

  react@18.2.0:
    resolution: {integrity: sha512-r}

snapshots:

  a@1.0.0(patch_hash=abc123)(react@18.2.0):
    dependencies:
      react: 18.2.0

  b@1.0.0:
    dependencies:
      a: 1.0.0(patch_hash=abc123)(react@18.2.0)

  react@18.2.0: {}
`;
  const lock = parsePnpmLock(text);
  assert.equal(lock.packages.size, 3);
  const react = [...lock.packages.values()].find((n) => n.name === 'react');
  assert.deepEqual(lock.dependents.get(react.path).map((e) => e.range), ['>=17']);
  const a = [...lock.packages.values()].find((n) => n.name === 'a');
  assert.equal(lock.dependents.get(a.path).length, 2, 'b and the project');
});

test('unsupported or broken pnpm and Yarn lockfiles raise coded errors', () => {
  const code = (c) => (err) => err instanceof NoiseGateError && err.code === c;
  assert.throws(() => parsePnpmLock('lockfileVersion: "13.0"\nprojects: {}\n'), code('LOCK_UNSUPPORTED_FORMAT'));
  assert.throws(() => parsePnpmLock('foo: bar\n'), code('LOCK_UNSUPPORTED_FORMAT'));
  assert.throws(() => parsePnpmLock('lockfileVersion: 9\n  bad: indent\n'), code('LOCK_PARSE'));
  assert.throws(() => parseYarnLock('  version "1.0.0"\n'), code('LOCK_PARSE'));
  assert.throws(() => parseYarnLock('__metadata:\n  version: 8\n"a@npm:1": "unterminated\n'), code('LOCK_PARSE'));
  const err = (() => {
    try {
      parsePnpmLock('lockfileVersion: 9\n  bad: indent\n');
    } catch (e) {
      return e;
    }
  })();
  assert.equal(err.details.file, 'pnpm-lock.yaml');
  assert.match(err.details.reason, /line 2/);
});

test('lockfile registry knows pnpm and Yarn', () => {
  assert.equal(lockfileSpec('pnpm-lock.yaml').parse, parsePnpmLock);
  assert.equal(lockfileSpec('yarn.lock').parse, parseYarnLock);
});

// --- YAML subset -------------------------------------------------------------------

test('YAML reader: the subset lockfiles use', () => {
  const doc = parseYaml(`# comment
lockfileVersion: 5.10
quoted: 'it''s'
double: "a\\"b"
flow: {integrity: sha512-x==, engines: {node: '>=8'}}
list: [x64, arm64]
empty: {}
yes: true
nothing: null
nested:
  "@scope/pkg@npm:1.0.0, @scope/pkg@npm:^1.0.0":
    version: 1.0.0
seq:
  - one
  - two: 2
    three: 3
same-indent-seq:
- a
- b
url@https://example.com/x.tgz:
  version: 1.0.0
`);
  assert.deepEqual(doc, {
    lockfileVersion: '5.10',
    quoted: "it's",
    double: 'a"b',
    flow: { integrity: 'sha512-x==', engines: { node: '>=8' } },
    list: ['x64', 'arm64'],
    empty: {},
    yes: true,
    nothing: null,
    nested: { '@scope/pkg@npm:1.0.0, @scope/pkg@npm:^1.0.0': { version: '1.0.0' } },
    seq: ['one', { two: '2', three: '3' }],
    'same-indent-seq': ['a', 'b'],
    'url@https://example.com/x.tgz': { version: '1.0.0' },
  });
  assert.equal(parseYamlDocuments('---\na: 1\n---\nb: 2\n').length, 2);
  assert.deepEqual(parseYaml('a: 1\r\nb:\r\n  c: 2\r\n'), { a: '1', b: { c: '2' } });
});

// --- the whole pipeline ---------------------------------------------------------------

/** The demo project of helpers.js (package-lock.json v3), written as pnpm and Yarn would. */
const DEMO_PNPM = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      express:
        specifier: 4.17.1
        version: 4.17.1
      lodash:
        specifier: 4.17.20
        version: 4.17.20
      minimist:
        specifier: 1.2.5
        version: 1.2.5
      next:
        specifier: 13.0.0
        version: 13.0.0
    devDependencies:
      dev-ui:
        specifier: 1.0.0
        version: 1.0.0
      jest:
        specifier: 26.6.3
        version: 26.6.3

packages:

  body-parser@1.19.0:
    resolution: {integrity: sha512-1}

  dev-ui@1.0.0:
    resolution: {integrity: sha512-2}

  express@4.17.1:
    resolution: {integrity: sha512-3}

  jest-cli@26.6.3:
    resolution: {integrity: sha512-4}

  jest@26.6.3:
    resolution: {integrity: sha512-5}
    hasBin: true

  lodash@4.17.20:
    resolution: {integrity: sha512-6}

  minimist@1.2.5:
    resolution: {integrity: sha512-7}

  next@13.0.0:
    resolution: {integrity: sha512-8}
    hasBin: true

  qs@6.5.2:
    resolution: {integrity: sha512-9}

  qs@6.7.0:
    resolution: {integrity: sha512-10}

  ui-core@2.0.0:
    resolution: {integrity: sha512-11}

snapshots:

  body-parser@1.19.0:
    dependencies:
      qs: 6.7.0

  dev-ui@1.0.0:
    dependencies:
      ui-core: 2.0.0

  express@4.17.1:
    dependencies:
      body-parser: 1.19.0
      qs: 6.7.0

  jest-cli@26.6.3:
    dependencies:
      minimist: 1.2.5
      qs: 6.5.2

  jest@26.6.3:
    dependencies:
      jest-cli: 26.6.3

  lodash@4.17.20: {}

  minimist@1.2.5: {}

  next@13.0.0: {}

  qs@6.5.2: {}

  qs@6.7.0: {}

  ui-core@2.0.0: {}
`;

const DEMO_YARN1 = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


body-parser@1.19.0:
  version "1.19.0"
  dependencies:
    qs "6.7.0"

dev-ui@1.0.0:
  version "1.0.0"
  dependencies:
    ui-core "^2.0.0"

express@4.17.1:
  version "4.17.1"
  dependencies:
    body-parser "1.19.0"
    qs "6.7.0"

jest-cli@^26.6.3:
  version "26.6.3"
  dependencies:
    minimist "^1.2.0"
    qs "^6.5.0"

jest@26.6.3:
  version "26.6.3"
  dependencies:
    jest-cli "^26.6.3"

lodash@4.17.20:
  version "4.17.20"

minimist@1.2.5, minimist@^1.2.0:
  version "1.2.5"

next@13.0.0:
  version "13.0.0"

qs@6.7.0:
  version "6.7.0"

qs@^6.5.0:
  version "6.5.2"

ui-core@^2.0.0:
  version "2.0.0"
`;

const DEMO_BERRY = `__metadata:
  version: 8
  cacheKey: 10c0

"body-parser@npm:1.19.0":
  version: 1.19.0
  resolution: "body-parser@npm:1.19.0"
  dependencies:
    qs: "npm:6.7.0"
  languageName: node
  linkType: hard

"demo@workspace:.":
  version: 0.0.0-use.local
  resolution: "demo@workspace:."
  dependencies:
    dev-ui: "npm:1.0.0"
    express: "npm:4.17.1"
    jest: "npm:26.6.3"
    lodash: "npm:4.17.20"
    minimist: "npm:1.2.5"
    next: "npm:13.0.0"
  languageName: unknown
  linkType: soft

"dev-ui@npm:1.0.0":
  version: 1.0.0
  resolution: "dev-ui@npm:1.0.0"
  dependencies:
    ui-core: "npm:^2.0.0"
  languageName: node
  linkType: hard

"express@npm:4.17.1":
  version: 4.17.1
  resolution: "express@npm:4.17.1"
  dependencies:
    body-parser: "npm:1.19.0"
    qs: "npm:6.7.0"
  languageName: node
  linkType: hard

"jest-cli@npm:^26.6.3":
  version: 26.6.3
  resolution: "jest-cli@npm:26.6.3"
  dependencies:
    minimist: "npm:^1.2.0"
    qs: "npm:^6.5.0"
  languageName: node
  linkType: hard

"jest@npm:26.6.3":
  version: 26.6.3
  resolution: "jest@npm:26.6.3"
  dependencies:
    jest-cli: "npm:^26.6.3"
  bin:
    jest: bin/jest.js
  languageName: node
  linkType: hard

"lodash@npm:4.17.20":
  version: 4.17.20
  resolution: "lodash@npm:4.17.20"
  languageName: node
  linkType: hard

"minimist@npm:1.2.5, minimist@npm:^1.2.0":
  version: 1.2.5
  resolution: "minimist@npm:1.2.5"
  languageName: node
  linkType: hard

"next@npm:13.0.0":
  version: 13.0.0
  resolution: "next@npm:13.0.0"
  bin:
    next: dist/bin/next
  languageName: node
  linkType: hard

"qs@npm:6.7.0":
  version: 6.7.0
  resolution: "qs@npm:6.7.0"
  languageName: node
  linkType: hard

"qs@npm:^6.5.0":
  version: 6.5.2
  resolution: "qs@npm:6.5.2"
  languageName: node
  linkType: hard

"ui-core@npm:^2.0.0":
  version: 2.0.0
  resolution: "ui-core@npm:2.0.0"
  languageName: node
  linkType: hard
`;

async function runDemo(path, text, options = {}) {
  const fake = fakeOsvFetch(OSV_DB);
  return analyze(project({ lockfile: { path, text } }), {
    osv: createOsvClient({ fetchImpl: fake.fetchImpl }),
    useRegistry: false,
    curated: CURATED,
    ...options,
  });
}

const verdictsOf = (result) => Object.fromEntries(result.alerts.map((a) => [a.key, `${a.verdict}/${a.reason}`]));

test('end to end: pnpm and Yarn lockfiles of the demo project get the same verdicts as package-lock.json', async () => {
  const npm = await runDemo('package-lock.json', project().lockfile.text);
  for (const [path, text, manager] of [
    ['pnpm-lock.yaml', DEMO_PNPM, 'pnpm'],
    ['yarn.lock', DEMO_YARN1, 'yarn'],
    ['yarn.lock', DEMO_BERRY, 'yarn-berry'],
  ]) {
    const result = await runDemo(path, text);
    assert.equal(result.project.manager, manager);
    assert.equal(result.project.lockfile, path);
    assert.deepEqual(verdictsOf(result), verdictsOf(npm), manager);
    assert.deepEqual(result.stats, npm.stats, manager);
    assert.deepEqual(result.warnings, [], `${manager}: no LOCK_V1 warning`);
  }
});

test('the fix plan speaks the package manager of the lockfile', async () => {
  const commands = async (path, text, options) => {
    const result = await runDemo(path, text, options);
    return Object.fromEntries(result.plan.map((item) => [item.package, item]));
  };

  const pnpm = await commands('pnpm-lock.yaml', DEMO_PNPM);
  assert.equal(pnpm.lodash.command, 'pnpm add lodash@4.17.21');
  // pnpm records no ranges and the registry is off: the safe route is an override.
  assert.equal(pnpm.qs.strategy, 'override');
  assert.equal(pnpm.qs.patchFile, 'pnpm-workspace.yaml');
  assert.equal(patchText(pnpm.qs.patchFile, pnpm.qs.manifestPatch), 'overrides:\n  "qs": "^6.7.3"');
  assert.equal(pnpm.qs.command, 'pnpm install');

  // With the registry, the ranges express and body-parser really declare come back.
  const registry = fakeRegistry({
    express: { '4.17.1': { dependencies: { qs: '6.7.0', 'body-parser': '1.19.0' } } },
    'body-parser': { '1.19.0': { dependencies: { qs: '6.7.0' } } },
  });
  const pnpmOnline = await commands('pnpm-lock.yaml', DEMO_PNPM, { useRegistry: true, registry });
  assert.deepEqual(
    pnpmOnline.qs.blockers.map((b) => `${b.parent} ${b.range}`).sort(),
    ['body-parser 6.7.0', 'express 6.7.0'],
  );

  const yarn1 = await commands('yarn.lock', DEMO_YARN1);
  assert.equal(yarn1.lodash.command, 'yarn add lodash@4.17.21');
  assert.equal(yarn1.qs.strategy, 'override');
  assert.equal(patchText(yarn1.qs.patchFile, yarn1.qs.manifestPatch), '"resolutions": { "qs": "^6.7.3" }');
  assert.equal(yarn1.qs.command, 'yarn install');

  const berry = await commands('yarn.lock', DEMO_BERRY);
  assert.equal(berry.lodash.command, 'yarn add lodash@4.17.21');
  assert.deepEqual(berry.qs.manifestPatch, { resolutions: { qs: '^6.7.3' } });
});

test('in-range transitive updates use each manager’s own command', () => {
  const alert = (paths) => ({
    key: 'qs@6.5.2:X',
    verdict: 'real',
    fixedIn: '6.5.3',
    severity: { score: 7 },
    package: { name: 'qs', version: '6.5.2', direct: false, dev: false, paths },
  });
  for (const [parse, text, expected] of [
    [parsePnpmLock, DEMO_PNPM, null],
    [parseYarnLock, DEMO_BERRY, 'yarn up -R qs'],
    [parseYarnLock, DEMO_YARN1, null],
  ]) {
    const lock = parse(text, project().manifest.text);
    const qs = [...lock.packages.values()].find((n) => n.name === 'qs' && n.version === '6.5.2');
    if (lock.manager === 'pnpm') for (const edge of lock.dependents.get(qs.path)) edge.range = '^6.5.0';
    const [item] = buildPlan({ alerts: [alert([qs.path])], lock }).plan;
    if (lock.manager === 'pnpm') assert.equal(item.command, 'pnpm update qs');
    else if (expected) assert.equal(item.command, expected);
    else {
      assert.equal(item.strategy, 'override', 'Yarn 1 has no in-range update for indirect dependencies');
      assert.deepEqual(item.blockers, []);
    }
  }
});

test('the command line report shows where the override goes and why', async () => {
  const { renderReport } = await import('../src/cli/render.js');
  const text = renderReport(await runDemo('pnpm-lock.yaml', DEMO_PNPM), { lang: 'en', color: false, width: 100 });
  assert.match(text, /pnpm add lodash@4\.17\.21/);
  assert.match(text, /add to pnpm-workspace\.yaml:\n {8}overrides:\n {10}"qs": "\^6\.7\.3"\n {6}then: pnpm install/);
  assert.match(text, /does not record which range the parent asks for \(body-parser, express\)/);
});

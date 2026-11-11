/**
 * Shared fixtures for the tests. Nothing here touches the network: OSV, the npm
 * registry and GitHub are replaced by in-memory fakes.
 *
 * Fixture source code lives in strings, not in .js files, so that the test
 * runner never tries to execute it.
 */

import { gzipSync } from 'node:zlib';

/** A small lockfile (v3) that exercises every branch of the triage. */
export const LOCK_V3 = {
  name: 'demo',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: 'demo',
      version: '1.0.0',
      dependencies: { express: '4.17.1', lodash: '4.17.20', minimist: '1.2.5', next: '13.0.0' },
      devDependencies: { jest: '26.6.3', 'dev-ui': '1.0.0' },
    },
    'node_modules/express': { version: '4.17.1', dependencies: { qs: '6.7.0', 'body-parser': '1.19.0' } },
    'node_modules/body-parser': { version: '1.19.0', dependencies: { qs: '6.7.0' } },
    'node_modules/qs': { version: '6.7.0' },
    'node_modules/lodash': { version: '4.17.20' },
    'node_modules/minimist': { version: '1.2.5' },
    'node_modules/next': { version: '13.0.0', bin: { next: 'dist/bin/next' } },
    'node_modules/jest': { version: '26.6.3', dev: true, dependencies: { 'jest-cli': '^26.6.3' }, bin: { jest: 'bin/jest.js' } },
    'node_modules/jest-cli': { version: '26.6.3', dev: true, dependencies: { minimist: '^1.2.0', qs: '^6.5.0' } },
    'node_modules/jest-cli/node_modules/qs': { version: '6.5.2', dev: true },
    'node_modules/dev-ui': { version: '1.0.0', dev: true, dependencies: { 'ui-core': '^2.0.0' } },
    'node_modules/ui-core': { version: '2.0.0', dev: true },
  },
};

export const MANIFEST = {
  name: 'demo',
  version: '1.0.0',
  main: 'server.js',
  scripts: { start: 'node server.js', build: 'next build', test: 'jest' },
  dependencies: { express: '4.17.1', lodash: '4.17.20', minimist: '1.2.5', next: '13.0.0' },
  devDependencies: { jest: '26.6.3', 'dev-ui': '1.0.0' },
};

/** Source files of the demo project. */
export const SOURCES = [
  {
    path: 'server.js',
    text: [
      "const express = require('express');",
      "const { render } = require('./src/render');",
      'const app = express();',
      "app.get('/', (req, res) => res.send(render(req.query.t)));",
      'app.listen(3000);',
    ].join('\n'),
  },
  {
    path: 'src/render.js',
    text: [
      "const _ = require('lodash');",
      '// _.trim is mentioned only in this comment',
      'function render(text) {',
      '  return _.template(text)({});',
      '}',
      'module.exports = { render };',
    ].join('\n'),
  },
  { path: 'test/render.test.js', text: "const minimist = require('minimist');\nminimist([]);\n" },
];

export const project = (overrides = {}) => ({
  name: 'demo',
  source: { type: 'test', label: 'demo' },
  lockfile: { path: 'package-lock.json', text: JSON.stringify(LOCK_V3) },
  manifest: { path: 'package.json', text: JSON.stringify(MANIFEST, null, 2) },
  files: SOURCES,
  truncated: false,
  ...overrides,
});

const CRITICAL = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'; // 9.8
const MODERATE = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L'; // 5.3

/** An OSV record with a single SEMVER range. */
export function osvRecord({ id, name, introduced = '0', fixed = null, lastAffected = null, vector = CRITICAL, label = null, aliases = [], summary = `${id} in ${name}`, extra = {} }) {
  const events = [{ introduced }];
  if (fixed) events.push({ fixed });
  if (lastAffected) events.push({ last_affected: lastAffected });
  return {
    id,
    summary,
    aliases,
    severity: vector ? [{ type: 'CVSS_V3', score: vector }] : [],
    database_specific: label ? { severity: label } : {},
    affected: [{ package: { name, ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events }] }],
    ...extra,
  };
}

/** What OSV "knows" in the tests, keyed by name@version. */
export const OSV_DB = {
  'lodash@4.17.20': [
    osvRecord({ id: 'GHSA-tmpl-0000-0001', name: 'lodash', fixed: '4.17.21', vector: 'CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H' }),
    osvRecord({ id: 'GHSA-trim-0000-0002', name: 'lodash', fixed: '4.17.21', vector: MODERATE }),
  ],
  'qs@6.7.0': [osvRecord({ id: 'GHSA-qs00-0000-0003', name: 'qs', introduced: '6.7.0', fixed: '6.7.3', vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' })],
  'qs@6.5.2': [osvRecord({ id: 'GHSA-qs00-0000-0003', name: 'qs', introduced: '6.5.0', fixed: '6.5.3', vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' })],
  'minimist@1.2.5': [osvRecord({ id: 'GHSA-mini-0000-0004', name: 'minimist', fixed: '1.2.6' })],
  'jest-cli@26.6.3': [osvRecord({ id: 'GHSA-jest-0000-0005', name: 'jest-cli', fixed: '27.0.0', vector: MODERATE })],
};

/** Function-level supplement used by the tests instead of data/affected-functions.json. */
export const CURATED = {
  'GHSA-tmpl-0000-0001': { package: 'lodash', functions: ['template'] },
  'GHSA-trim-0000-0002': { package: 'lodash', functions: ['trim', 'trimEnd'] },
};

export const jsonResponse = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body,
  body: null,
});

/** fetch() stand-in that answers like api.osv.dev from an in-memory database. */
export function fakeOsvFetch(db = OSV_DB) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/v1/querybatch')) {
      return jsonResponse({
        results: body.queries.map((q) => {
          const records = db[`${q.package.name}@${q.version}`] ?? [];
          return records.length ? { vulns: records.map((r) => ({ id: r.id, modified: '2026-01-01T00:00:00Z' })) } : {};
        }),
      });
    }
    const id = decodeURIComponent(String(url).split('/v1/vulns/')[1] ?? '');
    const record = Object.values(db).flat().find((r) => r.id === id);
    return record ? jsonResponse(record) : jsonResponse({}, 404);
  };
  return { fetchImpl, calls };
}

/** Registry stand-in: { name: { version: { dependencies } } } */
export function fakeRegistry(packages) {
  const asked = [];
  return {
    asked,
    getPackument: async (name) => {
      asked.push(name);
      const versions = packages[name];
      return versions ? { name, versions } : null;
    },
  };
}

// --- tar ---------------------------------------------------------------------

function tarHeader(name, size, type = '0') {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write('00000000000\0', 136);
  block.write('        ', 148);
  block.write(type, 156);
  block.write('ustar\0', 257);
  block.write('00', 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

function tarEntry(name, content, type = '0') {
  const data = Buffer.from(content);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([tarHeader(name, data.length, type), data, padding]);
}

const paxRecord = (key, value) => {
  let length = `${key}=${value}\n`.length + 3;
  while (`${length} ${key}=${value}\n`.length !== length) length = `${length} ${key}=${value}\n`.length;
  return `${length} ${key}=${value}\n`;
};

/**
 * Build a tar archive the way GitHub does: a pax global header carrying the
 * commit id, then every file under one wrapper folder. Names over 100 bytes
 * get a pax "path" record.
 */
export function makeTar(files, { commit = 'a'.repeat(40), wrapper = 'owner-repo-aaaaaaa' } = {}) {
  const parts = [];
  if (commit) parts.push(tarEntry('pax_global_header', paxRecord('comment', commit), 'g'));
  for (const [path, content] of Object.entries(files)) {
    const full = wrapper ? `${wrapper}/${path}` : path;
    if (Buffer.byteLength(full) > 100) parts.push(tarEntry('PaxHeader', paxRecord('path', full), 'x'));
    parts.push(tarEntry(full, content));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export const makeTarGz = (files, options) => gzipSync(makeTar(files, options));

/** Async iterable that yields a buffer in pieces of the given size. */
export async function* inChunks(buffer, size) {
  for (let i = 0; i < buffer.length; i += size) yield buffer.subarray(i, i + size);
}

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { NoiseGateError } from '../src/errors.js';
import { loadDirectory } from '../src/sources/fs.js';
import { GITHUB_LIMITS, loadGitHubRepo, parseGitHubUrl } from '../src/sources/github.js';
import { untar } from '../src/sources/tar.js';
import { LOCK_V3, MANIFEST, inChunks, makeTar, makeTarGz } from './helpers.js';

const hasCode = (code) => (err) => err instanceof NoiseGateError && err.code === code;

// --- tar -----------------------------------------------------------------------

async function readTar(buffer, chunkSize, want) {
  const entries = [];
  for await (const entry of untar(inChunks(buffer, chunkSize), want)) entries.push(entry);
  return entries;
}

test('untar reads files, whatever way the stream is cut into chunks', async () => {
  const files = { 'a.txt': 'alpha', 'dir/b.js': 'x'.repeat(1300), 'empty.txt': '' };
  const tar = makeTar(files, { commit: null, wrapper: '' });
  for (const chunkSize of [1, 7, 512, 513, 4096, tar.length]) {
    const entries = await readTar(tar, chunkSize);
    assert.deepEqual(
      Object.fromEntries(entries.map((e) => [e.path, e.data.toString()])),
      files,
      `chunk size ${chunkSize}`,
    );
  }
});

test('untar skips unwanted entries without buffering them', async () => {
  const tar = makeTar({ 'keep.js': 'keep', 'big.bin': 'z'.repeat(5000), 'also.js': 'also' }, { commit: null, wrapper: '' });
  const asked = [];
  const entries = await readTar(tar, 100, (path, size) => {
    asked.push(`${path}:${size}`);
    return path.endsWith('.js');
  });
  assert.deepEqual(entries.map((e) => e.path), ['keep.js', 'also.js']);
  assert.deepEqual(asked, ['keep.js:4', 'big.bin:5000', 'also.js:4']);
});

test('untar understands pax headers: the commit id and long paths', async () => {
  const long = `${'deep/'.repeat(30)}file.js`;
  const tar = makeTar({ [long]: 'long', 'short.js': 'short' }, { commit: 'c'.repeat(40) });
  const entries = await readTar(tar, 333);
  assert.deepEqual(entries[0], { type: 'global', pax: { comment: 'c'.repeat(40) } });
  assert.deepEqual(entries.slice(1).map((e) => e.path), [`owner-repo-aaaaaaa/${long}`, 'owner-repo-aaaaaaa/short.js']);
});

test('untar stops quietly on a truncated archive', async () => {
  const tar = makeTar({ 'a.js': 'a'.repeat(2000) }, { commit: null, wrapper: '' });
  assert.deepEqual(await readTar(tar.subarray(0, 900), 64), []);
});

// --- GitHub URLs ----------------------------------------------------------------

test('parseGitHubUrl accepts the usual ways of writing a repository', () => {
  const plain = { owner: 'OWASP', repo: 'NodeGoat', candidates: [{ ref: null, subdir: '' }] };
  for (const input of [
    'https://github.com/OWASP/NodeGoat',
    'https://github.com/OWASP/NodeGoat/',
    'https://github.com/OWASP/NodeGoat.git',
    'http://www.github.com/OWASP/NodeGoat',
    'github.com/OWASP/NodeGoat',
    'OWASP/NodeGoat',
    'git@github.com:OWASP/NodeGoat.git',
    '  https://github.com/OWASP/NodeGoat?tab=readme#top  ',
    'https://github.com/OWASP/NodeGoat/issues',
  ]) {
    assert.deepEqual(parseGitHubUrl(input), plain, input);
  }
});

test('parseGitHubUrl offers every way to split a branch name from a folder', () => {
  assert.deepEqual(parseGitHubUrl('https://github.com/a/b/tree/main').candidates, [{ ref: 'main', subdir: '' }]);
  assert.deepEqual(parseGitHubUrl('https://github.com/a/b/tree/feature/x/packages/app').candidates, [
    { ref: 'feature', subdir: 'x/packages/app' },
    { ref: 'feature/x', subdir: 'packages/app' },
    { ref: 'feature/x/packages', subdir: 'app' },
    { ref: 'feature/x/packages/app', subdir: '' },
  ]);
  assert.deepEqual(parseGitHubUrl('https://github.com/a/b/blob/main/apps/web/package-lock.json').candidates, [
    { ref: 'main', subdir: 'apps/web' },
    { ref: 'main/apps', subdir: 'web' },
    { ref: 'main/apps/web', subdir: '' },
  ]);
});

test('parseGitHubUrl refuses everything else', () => {
  for (const input of [
    '',
    'not a url',
    'https://gitlab.com/a/b',
    'https://github.com.evil.example/a/b',
    'https://evil.example/github.com/a/b',
    'https://github.com/only-owner',
    'https://github.com/a/..',
    'https://github.com/a/b/tree/main/x%2F..%2F..%2F..%2Fuser',
    'https://github.com/a/b/tree/main%5C..%5C..',
    'https://github.com/a/b/tree/ma%20in',
    'https://github.com/-bad/b',
    'file:///etc/passwd',
    'javascript:alert(1)',
    `https://github.com/a/${'b'.repeat(600)}`,
    null,
    42,
  ]) {
    assert.throws(() => parseGitHubUrl(input), hasCode('URL_INVALID'), String(input));
  }
  // Plain dot segments are resolved by the URL parser before we look, and cannot leave the repository.
  assert.deepEqual(parseGitHubUrl('https://github.com/a/b/tree/main/../../etc'), {
    owner: 'a', repo: 'b', candidates: [{ ref: null, subdir: '' }],
  });
});

// --- GitHub download --------------------------------------------------------------

const lockText = JSON.stringify(LOCK_V3);
const manifestText = JSON.stringify(MANIFEST);

/** fetch() stand-in serving archives by URL; anything unknown is a 404. */
function fakeGitHub(archives) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers ?? {} });
    const body = archives[String(url)];
    if (body instanceof Response) return body;
    return body ? new Response(body, { status: 200 }) : new Response('Not Found', { status: 404 });
  };
  return { fetchImpl, requests };
}

const HEAD_URL = 'https://codeload.github.com/owner/repo/tar.gz/HEAD';

test('loadGitHubRepo downloads one archive and keeps only what the analysis needs', async () => {
  const { fetchImpl, requests } = fakeGitHub({
    [HEAD_URL]: makeTarGz({
      'package-lock.json': lockText,
      'package.json': manifestText,
      'server.js': "require('express');",
      'src/render.ts': "import _ from 'lodash';",
      'README.md': '# readme',
      'dist/bundle.js': 'built',
      'node_modules/qs/package-lock.json': '{"bogus":true}',
      'node_modules/qs/index.js': 'vendored',
      'assets/logo.png': 'binary',
    }, { commit: 'd'.repeat(40) }),
  });
  const project = await loadGitHubRepo('https://github.com/owner/repo', { fetchImpl });
  assert.equal(requests.length, 1, 'one request, no API quota used');
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(project.name, 'demo');
  assert.deepEqual(project.lockfile, { path: 'package-lock.json', text: lockText });
  assert.equal(project.manifest.text, manifestText);
  assert.deepEqual(project.files.map((f) => f.path).sort(), ['server.js', 'src/render.ts']);
  assert.deepEqual(project.source, {
    type: 'github', label: 'owner/repo', url: 'https://github.com/owner/repo', owner: 'owner', repo: 'repo',
    ref: null, commit: 'd'.repeat(40), subdir: '', otherLockfiles: [],
  });
  assert.equal(project.truncated, false);
});

test('a folder URL analyses that folder, with paths relative to it', async () => {
  const { fetchImpl } = fakeGitHub({
    'https://codeload.github.com/owner/repo/tar.gz/main': makeTarGz({
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'index.js': 'root file',
      'apps/web/package-lock.json': lockText,
      'apps/web/package.json': manifestText,
      'apps/web/src/a.js': 'web file',
      'apps/api/package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    }),
  });
  const project = await loadGitHubRepo('https://github.com/owner/repo/tree/main/apps/web', { fetchImpl });
  assert.equal(project.lockfile.text, lockText);
  assert.deepEqual(project.files.map((f) => f.path), ['src/a.js']);
  assert.deepEqual([project.source.ref, project.source.subdir], ['main', 'apps/web']);
});

test('branch names with slashes are found by trying the possible splits', async () => {
  const { fetchImpl, requests } = fakeGitHub({
    'https://codeload.github.com/owner/repo/tar.gz/feature/login': makeTarGz({ 'app/package-lock.json': lockText, 'app/main.js': 'x' }),
  });
  const project = await loadGitHubRepo('https://github.com/owner/repo/tree/feature/login/app', { fetchImpl });
  assert.deepEqual(requests.map((r) => r.url.split('/tar.gz/')[1]), ['feature', 'feature/login']);
  assert.deepEqual([project.source.ref, project.source.subdir], ['feature/login', 'app']);
});

test('without a lockfile in the root, the shallowest one is used and the others are listed', async () => {
  const { fetchImpl } = fakeGitHub({
    [HEAD_URL]: makeTarGz({
      'services/deep/nested/package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'web/package-lock.json': lockText,
      'web/app.js': 'x',
      'api/npm-shrinkwrap.json': '{"lockfileVersion":3,"packages":{}}',
    }),
  });
  const project = await loadGitHubRepo('owner/repo', { fetchImpl });
  assert.equal(project.source.subdir, 'api');
  assert.equal(project.lockfile.path, 'npm-shrinkwrap.json');
  assert.deepEqual(project.source.otherLockfiles, ['web/package-lock.json', 'services/deep/nested/package-lock.json']);
});

test('a signed-in user’s token goes to the REST API, never to codeload', async () => {
  const { fetchImpl, requests } = fakeGitHub({
    'https://api.github.com/repos/owner/repo/tarball': makeTarGz({ 'package-lock.json': lockText }),
  });
  await loadGitHubRepo('owner/repo', { fetchImpl, token: 'ghu_secret' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.authorization, 'Bearer ghu_secret');
});

test('helpful errors: missing repository, missing or unsupported lockfile', async () => {
  const empty = fakeGitHub({});
  await assert.rejects(loadGitHubRepo('owner/repo', { fetchImpl: empty.fetchImpl }), hasCode('REPO_NOT_FOUND'));

  const noLock = fakeGitHub({ [HEAD_URL]: makeTarGz({ 'index.js': 'x', 'sub/yarn.lock': 'x' }) });
  await assert.rejects(loadGitHubRepo('owner/repo', { fetchImpl: noLock.fetchImpl }), hasCode('LOCK_NOT_FOUND'));

  const yarn = fakeGitHub({ [HEAD_URL]: makeTarGz({ 'yarn.lock': '# yarn', 'package.json': '{}' }) });
  await assert.rejects(loadGitHubRepo('owner/repo', { fetchImpl: yarn.fetchImpl }), (err) => {
    assert.equal(err.code, 'LOCK_UNSUPPORTED');
    assert.deepEqual(err.details.found, ['yarn.lock']);
    return true;
  });

  const wrongFolder = fakeGitHub({ 'https://codeload.github.com/owner/repo/tar.gz/main': makeTarGz({ 'package-lock.json': lockText }) });
  await assert.rejects(loadGitHubRepo('https://github.com/owner/repo/tree/main/missing', { fetchImpl: wrongFolder.fetchImpl }), hasCode('LOCK_NOT_FOUND'));
});

test('GitHub failures are told apart', async () => {
  const respond = (status, headers = {}) => ({ fetchImpl: async () => new Response('x', { status, headers }) });
  await assert.rejects(loadGitHubRepo('owner/repo', respond(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' })), (err) => {
    assert.equal(err.code, 'GITHUB_RATE_LIMITED');
    assert.equal(err.details.resetAt, 1700000000000);
    return true;
  });
  await assert.rejects(loadGitHubRepo('owner/repo', respond(401)), hasCode('AUTH_REQUIRED'));
  await assert.rejects(loadGitHubRepo('owner/repo', respond(502)), hasCode('GITHUB_UNAVAILABLE'));
  await assert.rejects(loadGitHubRepo('owner/repo', { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), hasCode('GITHUB_UNAVAILABLE'));
  const notGzip = { fetchImpl: async () => new Response('this is not gzip', { status: 200 }) };
  await assert.rejects(loadGitHubRepo('owner/repo', notGzip), hasCode('GITHUB_UNAVAILABLE'));
});

test('size limits protect the server', async () => {
  const archive = makeTarGz({
    'package-lock.json': lockText,
    'src/small.js': 's'.repeat(100),
    'src/large.js': 'l'.repeat(5000),
    'src/second.js': 't'.repeat(100),
    'src/third.js': 'u'.repeat(100),
  });
  const { fetchImpl } = fakeGitHub({ [HEAD_URL]: archive });
  const limits = { ...GITHUB_LIMITS, maxFileBytes: 1000, maxFiles: 2 };
  const project = await loadGitHubRepo('owner/repo', { fetchImpl, limits });
  assert.deepEqual(project.files.map((f) => f.path), ['src/small.js', 'src/second.js'], 'oversized files are skipped, the file count is capped');
  assert.equal(project.truncated, true);

  const tooBig = fakeGitHub({ [HEAD_URL]: archive });
  await assert.rejects(
    loadGitHubRepo('owner/repo', { fetchImpl: tooBig.fetchImpl, limits: { ...GITHUB_LIMITS, maxArchiveBytes: 50 } }),
    hasCode('REPO_TOO_LARGE'),
  );
  const bomb = fakeGitHub({ [HEAD_URL]: archive });
  await assert.rejects(
    loadGitHubRepo('owner/repo', { fetchImpl: bomb.fetchImpl, limits: { ...GITHUB_LIMITS, maxUnpackedBytes: 2000 } }),
    hasCode('REPO_TOO_LARGE'),
  );
});

// --- folder on disk ---------------------------------------------------------------

const scratch = await mkdtemp(join(tmpdir(), 'noisegate-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

async function makeProject(name, files) {
  const root = join(scratch, name);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

test('loadDirectory reads the lockfile, package.json and the source files', async () => {
  const root = await makeProject('app', {
    'package-lock.json': lockText,
    'package.json': manifestText,
    'server.js': "require('express');",
    'src/deep/util.ts': 'export {};',
    'src/styles.css': 'body {}',
    'node_modules/express/index.js': 'vendored',
    'dist/out.js': 'built',
    '.git/hooks/pre-commit.js': 'hook',
    'coverage/lcov.js': 'report',
  });
  const project = await loadDirectory(root);
  assert.equal(project.name, 'demo');
  assert.equal(project.lockfile.path, 'package-lock.json');
  assert.equal(project.manifest.path, 'package.json');
  assert.deepEqual(project.files.map((f) => f.path), ['server.js', 'src/deep/util.ts'], 'forward slashes on every platform');
  assert.equal(project.source.type, 'directory');
  assert.equal(project.truncated, false);

  const viaFile = await loadDirectory(join(root, 'package-lock.json'));
  assert.equal(viaFile.lockfile.text, lockText, 'the path of the lockfile itself works too');
});

test('loadDirectory works without package.json and respects limits', async () => {
  const root = await makeProject('bare', { 'npm-shrinkwrap.json': lockText, 'a.js': 'a'.repeat(50), 'b.js': 'b'.repeat(500), 'c.js': 'c' });
  const project = await loadDirectory(root, { maxFileBytes: 100, maxTotalBytes: 1000, maxFiles: 10 });
  assert.equal(project.manifest, null);
  assert.equal(project.name, 'bare');
  assert.equal(project.lockfile.path, 'npm-shrinkwrap.json');
  assert.deepEqual(project.files.map((f) => f.path), ['a.js', 'c.js']);
  const capped = await loadDirectory(root, { maxFileBytes: 1000, maxTotalBytes: 1000, maxFiles: 1 });
  assert.equal(capped.files.length, 1);
  assert.equal(capped.truncated, true);
});

test('loadDirectory explains what is missing', async () => {
  await assert.rejects(loadDirectory(join(scratch, 'does-not-exist')), hasCode('PATH_NOT_FOUND'));
  const empty = await makeProject('empty', { 'index.js': 'x' });
  await assert.rejects(loadDirectory(empty), hasCode('LOCK_NOT_FOUND'));
  const pnpm = await makeProject('pnpm', { 'pnpm-lock.yaml': 'lockfileVersion: 9', 'package.json': '{}' });
  await assert.rejects(loadDirectory(pnpm), (err) => {
    assert.equal(err.code, 'LOCK_UNSUPPORTED');
    assert.deepEqual(err.details.ecosystems, ['pnpm']);
    return true;
  });
  await assert.rejects(loadDirectory(join(pnpm, 'pnpm-lock.yaml')), hasCode('LOCK_UNSUPPORTED'));
});

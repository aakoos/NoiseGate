/**
 * Source: a GitHub repository.
 *
 * The repository is downloaded once, as a single compressed archive, and read
 * as a stream: only the lockfile, package.json files and source files are kept,
 * in memory, for the duration of the analysis. Nothing is written to disk.
 *
 * Rate limits:
 *   - without a token we fetch the archive from codeload.github.com, the endpoint
 *     behind the "Download ZIP" button, which does not use the REST API quota
 *   - with a token (private repositories, GitHub App sign-in) we use the REST API,
 *     one request per analysis, counted against that user's own quota
 */

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { NoiseGateError } from '../errors.js';
import { LOCKFILES, MANIFEST_FOR, UNSUPPORTED_LOCKFILES } from '../parsers/index.js';
import { DEFAULT_LIMITS, isSourcePath } from './filter.js';
import { untar } from './tar.js';

export const GITHUB_LIMITS = {
  ...DEFAULT_LIMITS,
  maxArchiveBytes: 150 * 1024 * 1024, // compressed
  maxUnpackedBytes: 2 * 1024 * 1024 * 1024,
  maxLockfileBytes: 50 * 1024 * 1024,
  timeoutMs: 120000,
};

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
// One path segment of a ref or folder, after percent-decoding. A decoded "/" would let
// "x%2F..%2F.." smuggle dot segments into the URL we build, so it is refused outright.
const SAFE_SEGMENT = /^[^\s/~^:?*[\]\\\u0000-\u001f\u007f]+$/;

/**
 * Accepts https://github.com/owner/repo, .../tree/<ref>/<folder>, .../blob/<ref>/<file>,
 * git@github.com:owner/repo.git and the short form owner/repo.
 *
 * A ref may contain slashes, so for /tree/ URLs `rest` keeps the undivided tail and
 * `candidates` lists the possible ref / folder splits, most likely first.
 */
export function parseGitHubUrl(input) {
  const fail = () => {
    throw new NoiseGateError('URL_INVALID', 'Not a GitHub repository URL', { input: String(input).slice(0, 200) });
  };
  if (typeof input !== 'string') fail();
  let text = input.trim();
  if (!text || text.length > 500) fail();

  const ssh = /^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/.exec(text);
  if (ssh) text = `https://github.com/${ssh[1]}/${ssh[2]}`;
  if (/^(www\.)?github\.com\//i.test(text)) text = `https://${text}`;
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(text)) text = `https://github.com/${text}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    fail();
  }
  if (!/^https?:$/.test(url.protocol) || !/^(www\.)?github\.com$/i.test(url.hostname)) fail();

  let segments;
  try {
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    fail();
  }
  const [owner, rawRepo, kind, ...rest] = segments;
  const repo = (rawRepo ?? '').replace(/\.git$/, '');
  if (!owner || !OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') fail();
  if (rest.some((s) => s === '.' || s === '..' || !SAFE_SEGMENT.test(s))) fail();

  const candidates = [];
  if ((kind === 'tree' || kind === 'blob') && rest.length) {
    const tail = kind === 'blob' ? rest.slice(0, -1) : rest;
    const max = Math.min(kind === 'blob' ? tail.length : rest.length, 4);
    for (let i = 1; i <= Math.max(max, 1); i++) {
      candidates.push({ ref: rest.slice(0, i).join('/'), subdir: tail.slice(i).join('/') });
    }
  } else {
    candidates.push({ ref: null, subdir: '' });
  }
  return { owner, repo, candidates };
}

const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

async function download({ owner, repo, ref, token, fetchImpl, signal }) {
  const headers = { 'user-agent': 'noisegate' };
  let url;
  if (token) {
    url = `https://api.github.com/repos/${owner}/${repo}/tarball${ref ? `/${encodePath(ref)}` : ''}`;
    headers.authorization = `Bearer ${token}`;
    headers.accept = 'application/vnd.github+json';
    headers['x-github-api-version'] = '2022-11-28';
  } else {
    url = `https://codeload.github.com/${owner}/${repo}/tar.gz/${ref ? encodePath(ref) : 'HEAD'}`;
  }

  let res;
  try {
    res = await fetchImpl(url, { headers, signal, redirect: 'follow' });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new NoiseGateError('TIMEOUT', 'Downloading the repository took too long');
    }
    throw new NoiseGateError('GITHUB_UNAVAILABLE', `Could not reach GitHub: ${err.message}`);
  }
  if (res.ok) return res;
  await res.body?.cancel?.().catch(() => {});

  if (res.status === 404) return null;
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    throw new NoiseGateError('GITHUB_RATE_LIMITED', 'GitHub API rate limit reached', {
      resetAt: Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000 || null,
    });
  }
  if (res.status === 401) throw new NoiseGateError('AUTH_REQUIRED', 'GitHub rejected the credentials');
  if (res.status === 429) throw new NoiseGateError('GITHUB_RATE_LIMITED', 'GitHub is throttling downloads');
  throw new NoiseGateError('GITHUB_UNAVAILABLE', `GitHub responded with HTTP ${res.status}`);
}

/** Counts bytes flowing through and fails once a limit is crossed. */
async function* limited(stream, maxBytes, code) {
  let seen = 0;
  for await (const chunk of stream) {
    seen += chunk.length;
    if (seen > maxBytes) throw new NoiseGateError(code, 'Repository archive is too large', { maxBytes });
    yield chunk;
  }
}

const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const baseOf = (path) => path.slice(path.lastIndexOf('/') + 1);
const depthOf = (path) => (path ? path.split('/').length : 0);

async function readArchive(res, limits) {
  const lockNames = new Set(LOCKFILES.map((l) => l.file));
  const manifestNames = new Set(Object.values(MANIFEST_FOR));
  const locks = new Map();
  const manifests = new Map();
  const unsupported = new Map();
  const sources = [];
  let commit = null;
  let total = 0;
  let truncated = false;

  // Paths inside the archive start with one wrapper folder: "<owner>-<repo>-<sha>/".
  const strip = (path) => path.slice(path.indexOf('/') + 1);
  const want = (rawPath, size) => {
    const path = strip(rawPath);
    if (path.split('/').includes('node_modules')) return false;
    const base = baseOf(path);
    if (lockNames.has(base)) return size <= limits.maxLockfileBytes;
    if (manifestNames.has(base)) return size <= limits.maxFileBytes;
    if (base in UNSUPPORTED_LOCKFILES) {
      unsupported.set(path, base);
      return false;
    }
    if (!isSourcePath(path) || size > limits.maxFileBytes) return false;
    if (sources.length >= limits.maxFiles || total + size > limits.maxTotalBytes) {
      truncated = true;
      return false;
    }
    total += size; // reserve now: `want` runs before the data is read
    return true;
  };

  const compressed = Readable.from(limited(Readable.fromWeb(res.body), limits.maxArchiveBytes, 'REPO_TOO_LARGE'));
  const gunzip = createGunzip();
  // pipeline() handles backpressure and tears both ends down when either side stops.
  // Its rejection is expected when we stop reading early; real errors surface through `gunzip`.
  const pump = pipeline(compressed, gunzip).catch(() => {});

  try {
    for await (const entry of untar(limited(gunzip, limits.maxUnpackedBytes, 'REPO_TOO_LARGE'), want)) {
      if (entry.type === 'global') {
        if (/^[0-9a-f]{40}$/.test(entry.pax.comment ?? '')) commit = entry.pax.comment;
        continue;
      }
      const path = strip(entry.path);
      const base = baseOf(path);
      const text = entry.data.toString('utf8');
      if (lockNames.has(base)) locks.set(path, text);
      else if (manifestNames.has(base)) manifests.set(path, text);
      else sources.push({ path, text });
    }
  } catch (err) {
    if (err instanceof NoiseGateError) throw err;
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new NoiseGateError('TIMEOUT', 'Downloading the repository took too long');
    }
    throw new NoiseGateError('GITHUB_UNAVAILABLE', `Could not read the repository archive: ${err.message}`);
  } finally {
    gunzip.destroy();
    await pump;
  }

  return { locks, manifests, unsupported, sources, commit, truncated };
}

/**
 * @param {string} input  repository URL (see parseGitHubUrl)
 * @param {object} [options]
 * @param {string} [options.token]  GitHub token of the signed-in user, for private repositories
 */
export async function loadGitHubRepo(input, { token = null, fetchImpl = globalThis.fetch, limits = GITHUB_LIMITS } = {}) {
  const { owner, repo, candidates } = parseGitHubUrl(input);
  const signal = AbortSignal.timeout(limits.timeoutMs);

  let res = null;
  let chosen = candidates[0];
  for (const candidate of candidates) {
    res = await download({ owner, repo, ref: candidate.ref, token, fetchImpl, signal });
    if (res) {
      chosen = candidate;
      break;
    }
  }
  if (!res) {
    throw new NoiseGateError(
      'REPO_NOT_FOUND',
      `Repository ${owner}/${repo} was not found. It may be private, or the branch does not exist.`,
      { owner, repo, authenticated: Boolean(token) },
    );
  }

  const archive = await readArchive(res, limits);
  const { subdir } = chosen;
  const inScope = (path) => !subdir || path.startsWith(`${subdir}/`);

  const lockPaths = [...archive.locks.keys()]
    .filter(inScope)
    .sort((a, b) => depthOf(dirOf(a)) - depthOf(dirOf(b)) || a.localeCompare(b));
  // Prefer package-lock.json over npm-shrinkwrap.json in the same folder, as the CLI does.
  const lockPath =
    lockPaths.find((p) => dirOf(p) === subdir && baseOf(p) === LOCKFILES[0].file) ??
    lockPaths.find((p) => dirOf(p) === subdir) ??
    (subdir ? undefined : lockPaths[0]);

  if (!lockPath) {
    const found = [...archive.unsupported.entries()].filter(([path]) => dirOf(path) === subdir).map(([, base]) => base);
    if (found.length) {
      throw new NoiseGateError(
        'LOCK_UNSUPPORTED',
        `Found ${found.join(', ')}, but only npm, pnpm and Yarn lockfiles are supported so far.`,
        { found, ecosystems: [...new Set(found.map((f) => UNSUPPORTED_LOCKFILES[f]))] },
      );
    }
    throw new NoiseGateError('LOCK_NOT_FOUND', `No lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock) in ${owner}/${repo}${subdir ? `/${subdir}` : ''}`, {
      owner,
      repo,
      subdir,
    });
  }

  const root = dirOf(lockPath);
  const prefix = root ? `${root}/` : '';
  const spec = LOCKFILES.find((l) => l.file === baseOf(lockPath));
  const manifestName = MANIFEST_FOR[spec.ecosystem];
  const manifestText = archive.manifests.get(`${prefix}${manifestName}`) ?? null;
  const files = archive.sources
    .filter((f) => f.path.startsWith(prefix))
    .map((f) => ({ path: f.path.slice(prefix.length), text: f.text }));

  let name = root ? baseOf(root) : repo;
  try {
    name = JSON.parse(manifestText ?? '{}').name || name;
  } catch {
    // keep the repository name
  }

  return {
    name,
    source: {
      type: 'github',
      label: `${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      ref: chosen.ref,
      commit: archive.commit,
      subdir: root,
      otherLockfiles: lockPaths.filter((p) => p !== lockPath).slice(0, 20),
    },
    lockfile: { path: baseOf(lockPath), text: archive.locks.get(lockPath) },
    manifest: manifestText === null ? null : { path: manifestName, text: manifestText },
    files,
    truncated: archive.truncated,
  };
}

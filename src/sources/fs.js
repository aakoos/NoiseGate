/**
 * Source: a folder on disk. Used by the CLI; nothing leaves the machine here.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { NoiseGateError } from '../errors.js';
import { LOCKFILES, MANIFEST_FOR, UNSUPPORTED_LOCKFILES } from '../parsers/index.js';
import { DEFAULT_LIMITS, SKIP_DIRS, isSourcePath } from './filter.js';

async function readIfExists(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') return null;
    throw err;
  }
}

async function walk(root, limits) {
  const files = [];
  let total = 0;
  let truncated = false;
  const queue = [''];

  while (queue.length && !truncated) {
    const rel = queue.shift();
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip it rather than fail the whole scan
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(path);
        continue;
      }
      if (!entry.isFile() || !isSourcePath(path)) continue;
      let info;
      try {
        info = await stat(join(root, path));
      } catch {
        continue;
      }
      if (info.size > limits.maxFileBytes) continue;
      if (files.length >= limits.maxFiles || total + info.size > limits.maxTotalBytes) {
        truncated = true;
        break;
      }
      const text = await readIfExists(join(root, path));
      if (text === null) continue;
      total += info.size;
      files.push({ path, text });
    }
  }
  return { files, truncated };
}

/**
 * @param {string} target  a project folder, or the path of a lockfile inside it
 */
export async function loadDirectory(target, limits = DEFAULT_LIMITS) {
  let root = resolve(target);
  let info;
  try {
    info = await stat(root);
  } catch {
    throw new NoiseGateError('PATH_NOT_FOUND', `No such file or directory: ${target}`, { path: target });
  }

  let lockName = null;
  if (info.isFile()) {
    lockName = basename(root);
    root = dirname(root);
  }

  const candidates = lockName ? LOCKFILES.filter((l) => l.file === lockName) : LOCKFILES;
  let lockfile = null;
  let ecosystem = null;
  for (const spec of candidates) {
    const text = await readIfExists(join(root, spec.file));
    if (text !== null) {
      lockfile = { path: spec.file, text };
      ecosystem = spec.ecosystem;
      break;
    }
  }

  if (!lockfile) {
    const names = lockName ? [lockName] : await readdir(root).catch(() => []);
    const found = names.filter((name) => name in UNSUPPORTED_LOCKFILES);
    if (found.length) {
      throw new NoiseGateError(
        'LOCK_UNSUPPORTED',
        `Found ${found.join(', ')}, but only npm, pnpm and Yarn lockfiles are supported so far.`,
        { found, ecosystems: [...new Set(found.map((f) => UNSUPPORTED_LOCKFILES[f]))] },
      );
    }
    throw new NoiseGateError('LOCK_NOT_FOUND', `No lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock) in ${root}`, { path: root });
  }

  const manifestName = MANIFEST_FOR[ecosystem];
  const manifestText = await readIfExists(join(root, manifestName));
  const { files, truncated } = await walk(root, limits);

  let name = basename(root);
  try {
    name = JSON.parse(manifestText ?? '{}').name || name;
  } catch {
    // keep the folder name
  }

  return {
    name,
    source: { type: 'directory', label: root },
    lockfile,
    manifest: manifestText === null ? null : { path: manifestName, text: manifestText },
    files,
    truncated,
  };
}

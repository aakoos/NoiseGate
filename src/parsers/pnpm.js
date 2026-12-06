/**
 * pnpm-lock.yaml reader: lockfileVersion 5.x, 6.x and 9.x (the format pnpm 9 to 12
 * write by default). A lockfile with a boot document (pnpm 12+) is read from its last
 * document, which holds the project's own graph.
 *
 * Package keys by version:
 *   5.x  /name/1.0.0            /name/1.0.0_peer@2.0.0
 *   6.x  /name@1.0.0            /name@1.0.0(peer@2.0.0)
 *   9.x  name@1.0.0             name@1.0.0(peer@2.0.0)   (resolved deps live in "snapshots")
 *
 * Peer variants of one name@version are one package for our purposes: OSV only cares
 * about the version, and the dependency graph is the union of the variants.
 */

import { NoiseGateError } from '../errors.js';
import { buildLock, safeJson } from './build.js';
import { parseYamlDocuments, YamlError } from './yaml.js';

const KINDS = [
  ['dependencies', 'prod'],
  ['optionalDependencies', 'optional'],
  ['devDependencies', 'dev'],
];

/** Index of the first "(" that is not part of the name, or -1. */
const suffixStart = (text) => text.indexOf('(');

/** Splits "name@version" (name may be scoped). */
function splitAt(text) {
  const at = text.indexOf('@', 1);
  if (at <= 0) return null;
  return { name: text.slice(0, at), version: text.slice(at + 1) };
}

/** Package key (any version) -> { name, version } without peer or patch suffixes. */
function parseKey(key, v5) {
  let text = key.startsWith('/') ? key.slice(1) : key;
  if (v5) {
    const slash = text.startsWith('@') ? text.indexOf('/', text.indexOf('/') + 1) : text.indexOf('/');
    if (slash === -1) return null;
    const name = text.slice(0, slash);
    let version = text.slice(slash + 1);
    const underscore = version.indexOf('_');
    if (underscore !== -1) version = version.slice(0, underscore);
    const paren = suffixStart(version);
    if (paren !== -1) version = version.slice(0, paren);
    return { name, version };
  }
  const paren = suffixStart(text);
  if (paren !== -1) text = text.slice(0, paren);
  return splitAt(text);
}

/** Lockfile version as a number: '9.0' -> 9, 5.4 -> 5.4. */
function versionOf(doc) {
  const n = Number.parseFloat(String(doc?.lockfileVersion ?? ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {string} lockText      contents of pnpm-lock.yaml
 * @param {string|null} manifestText contents of package.json (only used for the project name)
 */
export function parsePnpmLock(lockText, manifestText = null) {
  let docs;
  try {
    docs = parseYamlDocuments(lockText);
  } catch (err) {
    if (err instanceof YamlError) {
      throw new NoiseGateError('LOCK_PARSE', `pnpm-lock.yaml could not be read: ${err.message}`, { file: 'pnpm-lock.yaml', reason: err.message });
    }
    throw err;
  }
  const doc = docs[docs.length - 1];
  const lockfileVersion = versionOf(doc);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || lockfileVersion === null) {
    throw new NoiseGateError('LOCK_UNSUPPORTED_FORMAT', 'pnpm-lock.yaml has no lockfileVersion; is it a pnpm lockfile?', {
      file: 'pnpm-lock.yaml',
    });
  }
  if (lockfileVersion < 5 || lockfileVersion >= 13 || doc.projects) {
    throw new NoiseGateError(
      'LOCK_UNSUPPORTED_FORMAT',
      `pnpm-lock.yaml lockfileVersion ${doc.lockfileVersion} is not supported (5.x, 6.x and 9.x are).`,
      { file: 'pnpm-lock.yaml', version: String(doc.lockfileVersion) },
    );
  }
  const v5 = lockfileVersion < 6;
  const packagesSection = doc.packages ?? {};
  const snapshots = doc.snapshots ?? null; // 9.x only

  /** Every key, with suffixes, that describes resolved dependencies. */
  const graphEntries = snapshots ?? packagesSection;

  const instances = new Map();
  const idOf = (name, version) => `${name}@${version}`;
  const ensure = (name, version) => {
    const id = idOf(name, version);
    if (!instances.has(id)) instances.set(id, { name, version, deps: [], bin: [], seen: new Set() });
    return id;
  };

  const stripSuffix = (text) => (suffixStart(text) === -1 ? text : text.slice(0, suffixStart(text)));

  /**
   * Package key -> instance id. Before 9.x, keys of packages that do not come from the
   * registry (tarballs, git) have no "/" prefix and carry name and version in the entry.
   */
  const keyToId = new Map();
  const identify = (key) => {
    if (keyToId.has(key)) return keyToId.get(key);
    let id = null;
    if (lockfileVersion < 9 && !key.startsWith('/')) {
      const meta = packagesSection[key] ?? {};
      const name = typeof meta.name === 'string' ? meta.name : stripSuffix(key);
      const version = meta.version === undefined ? stripSuffix(key) : String(meta.version);
      id = stripSuffix(key);
      if (!instances.has(id)) instances.set(id, { name, version, deps: [], bin: [], seen: new Set() });
    } else {
      const parsed = parseKey(key, v5);
      if (parsed) id = ensure(parsed.name, parsed.version);
    }
    keyToId.set(key, id);
    return id;
  };

  /** A dependency reference ("1.0.0(peer@1)", "/alias@1.0.0", "link:../x") -> instance id. */
  const resolveRef = (depName, ref) => {
    if (ref === null || ref === undefined) return null;
    const text = String(ref);
    if (text.startsWith('link:')) return null; // a workspace package: the user's own code
    if (text.startsWith('/')) {
      const parsed = parseKey(text, v5);
      return parsed ? idOf(parsed.name, parsed.version) : null;
    }
    const head = stripSuffix(text);
    if (lockfileVersion < 9) {
      if (head.includes('/')) return head; // tarball or git: the key itself
      return idOf(depName, v5 && head.includes('_') ? head.slice(0, head.indexOf('_')) : head);
    }
    const colon = head.indexOf(':');
    const at = head.indexOf('@', 1);
    if (head.startsWith('@') || (at > 0 && (colon === -1 || at < colon))) {
      const parsed = splitAt(head);
      return parsed ? idOf(parsed.name, parsed.version) : null;
    }
    return idOf(depName, head);
  };

  for (const key of new Set([...Object.keys(packagesSection), ...Object.keys(graphEntries)])) identify(key);

  for (const [key, entry] of Object.entries(graphEntries)) {
    const inst = instances.get(identify(key));
    if (!inst || !entry || typeof entry !== 'object') continue;
    for (const [field, kind] of KINDS.slice(0, 2)) {
      for (const [depName, ref] of Object.entries(entry[field] ?? {})) {
        const to = resolveRef(depName, ref);
        const marker = `${depName}>${to}`;
        if (inst.seen.has(marker)) continue;
        inst.seen.add(marker);
        // pnpm records what was resolved, not the range the parent asked for (only peer ranges
        // survive). null means "unknown": the fix plan asks the registry, or falls back to an override.
        const meta = packagesSection[key] ?? packagesSection[stripSuffix(key)] ?? {};
        const peerRange = meta?.peerDependencies?.[depName];
        inst.deps.push({ name: depName, range: peerRange === undefined ? null : String(peerRange), kind, to });
      }
    }
  }

  // What the project and its workspace packages declare.
  const importers = doc.importers ?? { '.': doc };
  const declarations = [];
  for (const [dir, importer] of Object.entries(importers)) {
    if (!importer || typeof importer !== 'object') continue;
    const from = dir === '.' ? '' : dir.replace(/^\.\//, '');
    for (const [field, kind] of KINDS) {
      for (const [depName, value] of Object.entries(importer[field] ?? {})) {
        // 5.x: dependencies: { name: version } + specifiers: { name: range }
        // 6.x+: dependencies: { name: { specifier, version } }
        const isObject = value && typeof value === 'object';
        const ref = isObject ? value.version : value;
        const range = isObject ? value.specifier : importer.specifiers?.[depName];
        const to = resolveRef(depName, ref);
        if (!to) continue;
        declarations.push({ from, name: depName, range: range === undefined ? null : String(range), kind, to });
      }
    }
  }

  for (const inst of instances.values()) {
    delete inst.seen;
    for (const dep of inst.deps) if (dep.to && !instances.has(dep.to)) dep.to = null;
  }

  const manifest = safeJson(manifestText);
  return {
    ecosystem: 'npm',
    manager: 'pnpm',
    lockfileVersion,
    name: manifest?.name ?? null,
    ...buildLock({ manager: 'pnpm', instances, declarations }),
    manifest,
  };
}

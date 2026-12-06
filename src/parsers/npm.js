/**
 * package-lock.json reader (lockfileVersion 1, 2 and 3; npm-shrinkwrap.json too).
 *
 * Output is ecosystem-neutral so that other parsers (PyPI, Maven) can produce the same shape:
 *
 *   packages    Map<path, node>   every installed package instance
 *   roots       direct dependencies declared by the project (or its workspaces)
 *   dependents  Map<path, edge[]> who depends on an instance, with the declared range
 *
 * A node: { path, name, version, dev, optional, direct, queryable, deps[], bin[] }
 */

import { NoiseGateError } from '../errors.js';
import { parse as parseVersion } from '../semver.js';

const DEP_FIELDS = [
  ['dependencies', 'prod'],
  ['optionalDependencies', 'optional'],
  ['peerDependencies', 'peer'],
];
const ROOT_FIELDS = [...DEP_FIELDS, ['devDependencies', 'dev']];
const NM = 'node_modules/';

function safeJson(text) {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function collectDeps(entry, fields = DEP_FIELDS) {
  const deps = [];
  const seen = new Set();
  for (const [field, kind] of fields) {
    const map = entry?.[field];
    if (!map || typeof map !== 'object') continue;
    for (const [name, range] of Object.entries(map)) {
      if (seen.has(name)) continue;
      seen.add(name);
      deps.push({ name, range: String(range), kind, to: null });
    }
  }
  return deps;
}

function makeNode(path, name, entry, deps) {
  return {
    path,
    name,
    version: String(entry.version),
    dev: entry.dev === true,
    optional: entry.optional === true || entry.devOptional === true,
    direct: false,
    queryable: parseVersion(String(entry.version)) !== null,
    deps,
    bin: entry.bin && typeof entry.bin === 'object' ? Object.keys(entry.bin) : [],
  };
}

/** Node's resolution: look in the package's own node_modules, then walk up to the root. */
function resolveFrom(packages, links, fromPath, name) {
  let base = fromPath;
  for (;;) {
    const candidate = `${base ? `${base}/` : ''}${NM}${name}`;
    if (packages.has(candidate)) return candidate;
    if (links.has(candidate)) return null; // workspace link: the user's own code, not a dependency
    if (!base) return null;
    const idx = base.lastIndexOf(NM);
    base = idx === -1 ? '' : base.slice(0, idx).replace(/\/$/, '');
  }
}

function readV2(lock, packages, links, declarations) {
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!entry || typeof entry !== 'object') continue;
    if (path === '' || !path.includes(NM)) {
      // The project itself, or one of its workspace packages.
      for (const dep of collectDeps(entry, ROOT_FIELDS)) declarations.push({ from: path, ...dep });
      continue;
    }
    if (entry.link === true) {
      links.set(path, entry.resolved ?? null);
      continue;
    }
    if (entry.version === undefined) continue;
    const name = typeof entry.name === 'string' ? entry.name : path.slice(path.lastIndexOf(NM) + NM.length);
    packages.set(path, makeNode(path, name, entry, collectDeps(entry)));
  }
}

function readV1(deps, prefix, packages) {
  for (const [name, entry] of Object.entries(deps ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const path = `${prefix}${NM}${name}`;
    if (entry.version !== undefined) {
      const requires = Object.entries(entry.requires ?? {}).map(([depName, range]) => ({
        name: depName,
        range: String(range),
        kind: 'prod',
        to: null,
      }));
      packages.set(path, makeNode(path, name, entry, requires));
    }
    readV1(entry.dependencies, `${path}/`, packages);
  }
}

/**
 * @param {string} lockText      contents of package-lock.json
 * @param {string|null} manifestText contents of package.json (optional, improves v1 lockfiles)
 */
export function parseNpmLock(lockText, manifestText = null) {
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch (err) {
    throw new NoiseGateError('LOCK_INVALID_JSON', `package-lock.json is not valid JSON: ${err.message}`);
  }
  if (!lock || typeof lock !== 'object') {
    throw new NoiseGateError('LOCK_INVALID_JSON', 'package-lock.json is not a JSON object');
  }

  const manifest = safeJson(manifestText);
  const packages = new Map();
  const links = new Map();
  const declarations = [];
  const hasPackages = lock.packages && typeof lock.packages === 'object';

  if (hasPackages) {
    readV2(lock, packages, links, declarations);
  } else if (lock.dependencies && typeof lock.dependencies === 'object') {
    readV1(lock.dependencies, '', packages);
  } else {
    throw new NoiseGateError(
      'LOCK_UNSUPPORTED_FORMAT',
      'package-lock.json has neither "packages" nor "dependencies"; is it an npm lockfile?',
    );
  }

  // v1 lockfiles do not record what the project itself declares: take it from package.json.
  if (!declarations.length && manifest) {
    for (const dep of collectDeps(manifest, ROOT_FIELDS)) declarations.push({ from: '', ...dep });
  }

  const dependents = new Map();
  const addEdge = (to, edge) => {
    if (!dependents.has(to)) dependents.set(to, []);
    dependents.get(to).push(edge);
  };

  for (const node of packages.values()) {
    for (const dep of node.deps) {
      dep.to = resolveFrom(packages, links, node.path, dep.name);
      if (dep.to) addEdge(dep.to, { from: node.path, range: dep.range, kind: dep.kind });
    }
  }

  const rootByPath = new Map();
  const addRoot = (path, decl) => {
    const node = packages.get(path);
    let root = rootByPath.get(path);
    if (!root) {
      root = { name: node.name, path, dev: true, ranges: [], declaredIn: [] };
      rootByPath.set(path, root);
    }
    if (decl.kind !== 'dev') root.dev = false;
    if (decl.range && !root.ranges.includes(decl.range)) root.ranges.push(decl.range);
    if (!root.declaredIn.includes(decl.from)) root.declaredIn.push(decl.from);
    node.direct = true;
  };

  for (const decl of declarations) {
    const path = resolveFrom(packages, links, decl.from, decl.name);
    if (!path) continue;
    addRoot(path, decl);
    addEdge(path, { from: null, range: decl.range, kind: decl.kind });
  }

  // No manifest and a v1 lockfile: assume top-level packages nobody else requires are direct.
  if (!declarations.length) {
    for (const node of packages.values()) {
      if (node.path !== `${NM}${node.name}` || dependents.has(node.path)) continue;
      addRoot(node.path, { from: '', kind: node.dev ? 'dev' : 'prod', range: null });
    }
  }

  return {
    ecosystem: 'npm',
    manager: 'npm',
    lockfileVersion: Number(lock.lockfileVersion ?? 1),
    name: manifest?.name ?? lock.name ?? null,
    packages,
    roots: [...rootByPath.values()],
    dependents,
    manifest,
  };
}

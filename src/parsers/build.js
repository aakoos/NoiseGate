/**
 * Turns a resolved dependency graph (as pnpm and Yarn record it) into the shape
 * parsers/npm.js returns, so the rest of the engine does not care which package
 * manager wrote the lockfile.
 *
 * pnpm and Yarn do not record node_modules paths, so each package instance gets
 * a path that mirrors where it would be installed:
 *
 *   node_modules/<name>                                    the project's own `require('<name>')` finds it
 *   node_modules/.pnpm/<name>@<version>/node_modules/<name>  pnpm: everything else (strict layout)
 *   <parent path>/node_modules/<name>                       Yarn: a second version nested under its first user
 *
 * graph.isHoisted() relies on this: only the first form counts as importable.
 */

import { parse as parseVersion } from '../semver.js';

const NM = 'node_modules/';

/**
 * @param {object} input
 * @param {'pnpm'|'yarn'} input.manager      decides the layout (strict for pnpm, hoisted for Yarn)
 * @param {Map<string, {name: string, version: string, deps: {name: string, range: string, kind: string, to: string|null}[], bin?: string[]}>} input.instances
 *        keyed by an id the parser chooses; dep.to is the id of the resolved instance
 * @param {{from: string, name: string, range: string|null, kind: string, to: string}[]} input.declarations
 *        what the project (from: '') or a workspace package (from: its folder) depends on
 */
export function buildLock({ manager, instances, declarations }) {
  const incoming = new Set();
  for (const inst of instances.values()) for (const dep of inst.deps) if (dep.to && instances.has(dep.to)) incoming.add(dep.to);
  const decls = declarations.filter((d) => instances.has(d.to));
  const declared = new Set(decls.map((d) => d.to));

  // Packages nothing points at: the lockfile does not say who wants them (a Yarn 1 workspace,
  // a manifest that drifted). Treat them as production dependencies rather than drop them.
  for (const [id, inst] of instances) {
    if (!incoming.has(id) && !declared.has(id)) decls.push({ from: '', name: inst.name, range: null, kind: 'prod', to: id });
  }

  // Paths
  const pathOf = new Map();
  const taken = new Set();
  const claim = (id, path) => {
    pathOf.set(id, path);
    taken.add(path);
  };
  const ordered = [...decls].sort((a, b) => (a.from === '' ? 0 : 1) - (b.from === '' ? 0 : 1));
  for (const decl of ordered) {
    if (pathOf.has(decl.to)) continue;
    const top = `${NM}${instances.get(decl.to).name}`;
    if (!taken.has(top)) claim(decl.to, top);
    else if (decl.from && !taken.has(`${decl.from}/${top}`)) claim(decl.to, `${decl.from}/${top}`);
  }
  const queue = [...new Set(ordered.map((d) => d.to))];
  const visited = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const parentId = queue[i];
    for (const dep of instances.get(parentId).deps) {
      if (!dep.to || !instances.has(dep.to) || visited.has(dep.to)) continue;
      visited.add(dep.to);
      queue.push(dep.to);
      if (!pathOf.has(dep.to)) {
        const inst = instances.get(dep.to);
        const top = `${NM}${inst.name}`;
        if (manager === 'pnpm') claim(dep.to, `${NM}.pnpm/${inst.name}@${inst.version}/${top}`);
        else if (!taken.has(top)) claim(dep.to, top);
        else {
          let path = `${pathOf.get(parentId) ?? ''}/${top}`.replace(/^\//, '');
          for (let n = 2; taken.has(path); n++) path = `${NM}.yarn/${inst.name}@${inst.version}-${n}/${top}`;
          claim(dep.to, path);
        }
      }
    }
  }
  // Anything still without a path (unreachable cycles): park it in a private folder.
  for (const [id, inst] of instances) {
    if (!pathOf.has(id)) claim(id, `${NM}.${manager}/${inst.name}@${inst.version}/${NM}${inst.name}`);
  }

  // dev / optional: what production roots reach is not dev; what any root reaches
  // through required edges only is not optional.
  const reach = (startDecls, follow) => {
    const seen = new Set(startDecls.map((d) => d.to));
    const stack = [...seen];
    while (stack.length) {
      for (const dep of instances.get(stack.pop()).deps) {
        if (!dep.to || !instances.has(dep.to) || seen.has(dep.to) || !follow(dep)) continue;
        seen.add(dep.to);
        stack.push(dep.to);
      }
    }
    return seen;
  };
  const prod = reach(
    decls.filter((d) => d.kind !== 'dev'),
    () => true,
  );
  const required = reach(
    decls.filter((d) => d.kind !== 'optional'),
    (dep) => dep.kind !== 'optional',
  );

  const packages = new Map();
  for (const [id, inst] of instances) {
    const path = pathOf.get(id);
    packages.set(path, {
      path,
      name: inst.name,
      version: inst.version,
      dev: !prod.has(id),
      optional: !required.has(id),
      direct: false,
      queryable: parseVersion(inst.version) !== null,
      deps: inst.deps.map((dep) => ({
        name: dep.name,
        range: dep.range,
        kind: dep.kind,
        to: dep.to && pathOf.has(dep.to) ? pathOf.get(dep.to) : null,
      })),
      bin: inst.bin ?? [],
    });
  }

  const dependents = new Map();
  const addEdge = (to, edge) => {
    if (!dependents.has(to)) dependents.set(to, []);
    dependents.get(to).push(edge);
  };
  for (const node of packages.values()) {
    for (const dep of node.deps) if (dep.to) addEdge(dep.to, { from: node.path, range: dep.range, kind: dep.kind });
  }

  const rootByPath = new Map();
  for (const decl of decls) {
    const path = pathOf.get(decl.to);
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
    addEdge(path, { from: null, range: decl.range, kind: decl.kind });
  }

  return { packages, roots: [...rootByPath.values()], dependents };
}

/** Root dependencies from a package.json, with the kind of each. */
export function manifestDeclarations(manifest, from = '') {
  const out = [];
  const seen = new Set();
  for (const [field, kind] of [
    ['dependencies', 'prod'],
    ['optionalDependencies', 'optional'],
    ['peerDependencies', 'peer'],
    ['devDependencies', 'dev'],
  ]) {
    const map = manifest?.[field];
    if (!map || typeof map !== 'object') continue;
    for (const [name, range] of Object.entries(map)) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ from, name, range: String(range), kind });
    }
  }
  return out;
}

export function safeJson(text) {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

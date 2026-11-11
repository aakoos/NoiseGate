/**
 * Questions about the dependency graph a lockfile describes.
 *
 * The lockfile already contains every edge, so finding out *which direct
 * dependency drags in* a transitive package needs no registry lookups.
 */

export function createGraph(lock) {
  const rootByPath = new Map(lock.roots.map((root) => [root.path, root]));
  const cache = new Map();

  /**
   * Every direct dependency from which `target` can be reached, each with the
   * shortest chain of package paths leading from that root down to the target.
   */
  function rootsOf(target) {
    if (cache.has(target)) return cache.get(target);
    const nextHop = new Map([[target, null]]);
    const queue = [target];
    const found = [];
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i];
      const root = rootByPath.get(current);
      if (root) {
        const chain = [];
        for (let p = current; p !== null; p = nextHop.get(p)) chain.push(p);
        found.push({ root, chain });
      }
      for (const edge of lock.dependents.get(current) ?? []) {
        if (edge.from === null || nextHop.has(edge.from)) continue;
        nextHop.set(edge.from, current);
        queue.push(edge.from);
      }
    }
    cache.set(target, found);
    return found;
  }

  /** Human-readable form of a chain: [{ name, version }, ...] from root to target. */
  function describeChain(chain) {
    return chain.map((path) => {
      const node = lock.packages.get(path);
      return { name: node.name, version: node.version };
    });
  }

  return { rootsOf, describeChain, isRoot: (path) => rootByPath.has(path), rootAt: (path) => rootByPath.get(path) };
}

/** Is this instance the one a plain `require('name')` from the project's own code resolves to? */
export function isHoisted(path) {
  return path.indexOf('node_modules/') === path.lastIndexOf('node_modules/');
}

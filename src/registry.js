/**
 * npm registry client. Used only to answer "what would a newer version of this
 * direct dependency pull in?" when the fix plan is consolidated (see consolidate.js).
 *
 * Only package names are sent. Every failure is swallowed: without registry data
 * the plan is still correct, just less compact.
 */

import { compare, parse, satisfies } from './semver.js';

export function createRegistryClient({
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://registry.npmjs.org',
  timeoutMs = 10000,
  maxBytes = 30 * 1024 * 1024,
  cache = new Map(),
  cacheTtlMs = 60 * 60 * 1000,
  maxCacheEntries = 300,
  userAgent = 'noisegate',
} = {}) {
  async function fetchPackument(name) {
    try {
      const res = await fetchImpl(`${baseUrl}/${name.replace('/', '%2f')}`, {
        headers: { accept: 'application/vnd.npm.install-v1+json', 'user-agent': userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok || Number(res.headers?.get?.('content-length') ?? 0) > maxBytes) return null;
      const json = await res.json();
      // Keep only what consolidation reads; packuments of popular packages are large.
      const versions = {};
      for (const [version, meta] of Object.entries(json.versions ?? {})) {
        versions[version] = {
          dependencies: meta.dependencies,
          optionalDependencies: meta.optionalDependencies,
          peerDependencies: meta.peerDependencies,
          deprecated: Boolean(meta.deprecated),
        };
      }
      return { name, versions };
    } catch {
      return null;
    }
  }

  /** Abbreviated packument: { name, versions: { [version]: { dependencies, ... } } }, or null. */
  function getPackument(name) {
    const hit = cache.get(name);
    if (hit && hit.expires > Date.now()) return hit.promise;
    if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
    const promise = fetchPackument(name);
    cache.set(name, { promise, expires: Date.now() + cacheTtlMs });
    return promise;
  }

  return { getPackument };
}

/** Stable, non-deprecated versions in ascending order. */
export function stableVersions(packument) {
  return Object.keys(packument?.versions ?? {})
    .filter((v) => {
      const parsed = parse(v);
      return parsed && !parsed.pre.length && !packument.versions[v].deprecated;
    })
    .sort(compare);
}

/** The version a fresh install would most likely pick for `range`. */
export function maxSatisfying(packument, range) {
  const versions = stableVersions(packument);
  for (let i = versions.length - 1; i >= 0; i--) {
    if (satisfies(versions[i], range) === true) return versions[i];
  }
  return null;
}

export function dependencyRange(meta, name) {
  return meta?.dependencies?.[name] ?? meta?.optionalDependencies?.[name] ?? meta?.peerDependencies?.[name];
}

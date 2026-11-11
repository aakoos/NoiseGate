/**
 * OSV.dev client.
 *
 * Only package names and versions leave the machine:
 *   POST /v1/querybatch   which vulnerabilities affect these name@version pairs? (max 1000 per call)
 *   GET  /v1/vulns/{id}   details: severity, fixed versions, affected functions
 *
 * No API key is needed. Responses are cached in memory so that a long-running
 * server asks about each package version and each advisory only once per TTL.
 */

import { NoiseGateError } from './errors.js';
import { coerce, compare, gt, lt, lte } from './semver.js';
import { resolveSeverity } from './severity.js';

const BATCH_SIZE = 1000;

export function createOsvClient({
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://api.osv.dev',
  cache = new Map(),
  cacheTtlMs = 6 * 60 * 60 * 1000,
  maxCacheEntries = 20000,
  concurrency = 10,
  timeoutMs = 20000,
  retries = 2,
  userAgent = 'noisegate',
} = {}) {
  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  function cacheSet(key, value) {
    if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: Date.now() + cacheTtlMs });
  }

  async function request(path, init = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
      try {
        const res = await fetchImpl(`${baseUrl}${path}`, {
          ...init,
          headers: { 'content-type': 'application/json', 'user-agent': userAgent, ...init.headers },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 404) return null;
        if (res.status === 429 || res.status >= 500) {
          lastError = new Error(`OSV responded with HTTP ${res.status}`);
          continue;
        }
        if (!res.ok) throw new NoiseGateError('OSV_UNAVAILABLE', `OSV responded with HTTP ${res.status}`);
        return await res.json();
      } catch (err) {
        if (err instanceof NoiseGateError) throw err;
        lastError = err;
      }
    }
    throw new NoiseGateError('OSV_UNAVAILABLE', `Could not reach OSV: ${lastError?.message ?? 'unknown error'}`);
  }

  /**
   * @param {{name: string, version: string}[]} packages
   * @returns {Promise<Map<string, string[]>>} "name@version" -> vulnerability ids (only packages with hits)
   */
  async function queryBatch(packages, ecosystem = 'npm') {
    const result = new Map();
    const todo = [];
    for (const pkg of packages) {
      const key = `${pkg.name}@${pkg.version}`;
      const cached = cacheGet(`q:${ecosystem}:${key}`);
      if (cached === undefined) todo.push(pkg);
      else if (cached.length) result.set(key, cached);
    }

    for (let offset = 0; offset < todo.length; offset += BATCH_SIZE) {
      const collected = new Map();
      let pending = todo.slice(offset, offset + BATCH_SIZE).map((pkg) => ({ pkg, token: null }));
      for (const { pkg } of pending) collected.set(`${pkg.name}@${pkg.version}`, []);

      // A package with very many advisories is paginated: re-ask just for those.
      while (pending.length) {
        const body = {
          queries: pending.map(({ pkg, token }) => ({
            package: { name: pkg.name, ecosystem },
            version: pkg.version,
            ...(token ? { page_token: token } : {}),
          })),
        };
        const json = await request('/v1/querybatch', { method: 'POST', body: JSON.stringify(body) });
        const results = Array.isArray(json?.results) ? json.results : [];
        const next = [];
        pending.forEach(({ pkg }, i) => {
          const entry = results[i] ?? {};
          const ids = collected.get(`${pkg.name}@${pkg.version}`);
          for (const vuln of entry.vulns ?? []) if (vuln?.id && !ids.includes(vuln.id)) ids.push(vuln.id);
          if (entry.next_page_token) next.push({ pkg, token: entry.next_page_token });
        });
        pending = next;
      }

      for (const [key, ids] of collected) {
        cacheSet(`q:${ecosystem}:${key}`, ids);
        if (ids.length) result.set(key, ids);
      }
    }
    return result;
  }

  /** Full OSV record, or null if the id no longer exists. */
  async function getVuln(id) {
    const cached = cacheGet(`v:${id}`);
    if (cached !== undefined) return cached;
    const json = await request(`/v1/vulns/${encodeURIComponent(id)}`);
    cacheSet(`v:${id}`, json);
    return json;
  }

  /** Fetch many records with bounded concurrency. Returns Map<id, record>. */
  async function getVulns(ids, onProgress = () => {}) {
    const unique = [...new Set(ids)];
    const out = new Map();
    let cursor = 0;
    let done = 0;
    const worker = async () => {
      while (cursor < unique.length) {
        const id = unique[cursor++];
        const record = await getVuln(id);
        if (record) out.set(id, record);
        onProgress(++done, unique.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
    return out;
  }

  return { queryBatch, getVuln, getVulns };
}

// ---------------------------------------------------------------------------
// Turning a raw OSV record into what the rest of NoiseGate needs
// ---------------------------------------------------------------------------

function affectedEntries(raw, name, ecosystem) {
  return (raw.affected ?? []).filter(
    (a) => a?.package?.name === name && String(a.package.ecosystem ?? '').toLowerCase() === ecosystem.toLowerCase(),
  );
}

/**
 * The version that fixes this advisory *for the installed version*.
 * An advisory can list several ranges (one per maintained major line); the fix
 * is the `fixed` event of the range the installed version falls into.
 */
export function findFixedVersion(entries, version) {
  const installed = coerce(version);
  if (!installed) return null;
  const allFixes = [];
  let containing;

  for (const entry of entries) {
    for (const range of entry.ranges ?? []) {
      if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
      let introduced = null;
      const close = (fixed, lastAffected) => {
        if (introduced === null) return;
        const from = introduced;
        introduced = null;
        if (!coerce(from)) return;
        if (fixed && coerce(fixed)) allFixes.push(fixed);
        if (lt(installed, from)) return;
        if (fixed && coerce(fixed) && lt(installed, fixed)) containing ??= { fixed };
        else if (lastAffected && coerce(lastAffected) && lte(installed, lastAffected)) containing ??= { fixed: null };
        else if (!fixed && !lastAffected) containing ??= { fixed: null };
      };
      for (const event of range.events ?? []) {
        if (event.introduced !== undefined) {
          close(null, null);
          introduced = event.introduced;
        } else if (event.fixed !== undefined) {
          close(event.fixed, null);
        } else if (event.last_affected !== undefined) {
          close(null, event.last_affected);
        }
      }
      close(null, null);
    }
  }

  if (containing) return containing.fixed;
  // Affected only through an explicit version list: the nearest later fix is the best answer.
  const later = allFixes.filter((f) => gt(f, installed)).sort(compare);
  return later[0] ?? null;
}

/** Function-level data when the advisory carries any (GitHub: affected_functions, Go style: imports[].symbols). */
function collectFunctions(entries) {
  const out = new Set();
  for (const entry of entries) {
    for (const source of [entry.ecosystem_specific, entry.database_specific]) {
      if (!source || typeof source !== 'object') continue;
      for (const fn of source.affected_functions ?? []) if (typeof fn === 'string' && fn) out.add(fn);
      for (const imp of source.imports ?? []) {
        for (const symbol of imp?.symbols ?? []) if (typeof symbol === 'string' && symbol) out.add(symbol);
      }
    }
  }
  return [...out];
}

function advisoryUrl(id) {
  if (id.startsWith('GHSA-')) return `https://github.com/advisories/${id}`;
  return `https://osv.dev/vulnerability/${id}`;
}

/**
 * @param raw      OSV record
 * @param curated  optional function-level supplement, see data/affected-functions.json
 */
export function normalizeVuln(raw, name, version, { ecosystem = 'npm', curated = null } = {}) {
  const entries = affectedEntries(raw, name, ecosystem);
  const osvFunctions = collectFunctions(entries);
  const extra = curated?.[raw.id];
  const curatedFunctions = extra && extra.package === name && Array.isArray(extra.functions) ? extra.functions : [];
  const functions = osvFunctions.length ? osvFunctions : curatedFunctions;
  const summary = raw.summary ?? String(raw.details ?? '').split('\n')[0].slice(0, 200) ?? '';

  return {
    id: raw.id,
    aliases: (raw.aliases ?? []).filter((a) => typeof a === 'string'),
    summary: summary.trim(),
    url: advisoryUrl(raw.id),
    severity: resolveSeverity(raw),
    fixedIn: findFixedVersion(entries, version),
    functions,
    functionsSource: osvFunctions.length ? 'osv' : curatedFunctions.length ? 'curated' : null,
    malware: raw.id.startsWith('MAL-'),
    published: raw.published ?? null,
    withdrawn: raw.withdrawn ?? null,
  };
}

/**
 * The same issue is sometimes published under several ids (GHSA + CVE mirror...).
 * Keep one record per group, preferring GitHub advisories, which carry the richest data.
 */
export function dedupeByAlias(vulns) {
  const kept = [];
  const order = (v) => (v.id.startsWith('GHSA-') ? 0 : v.id.startsWith('MAL-') ? 1 : 2);
  for (const vuln of [...vulns].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id))) {
    const names = new Set([vuln.id, ...vuln.aliases]);
    const duplicate = kept.find((k) => names.has(k.id) || k.aliases.some((a) => names.has(a)));
    if (duplicate) {
      for (const alias of names) if (alias !== duplicate.id && !duplicate.aliases.includes(alias)) duplicate.aliases.push(alias);
      if (!duplicate.functions.length && vuln.functions.length) {
        duplicate.functions = vuln.functions;
        duplicate.functionsSource = vuln.functionsSource;
      }
      duplicate.fixedIn ??= vuln.fixedIn;
    } else {
      kept.push(vuln);
    }
  }
  return kept;
}

/**
 * Plan consolidation: fewer, cheaper steps.
 *
 * A stale direct dependency usually drags several vulnerable transitive packages
 * along. Instead of one step per package ("override qs", "override send", ...),
 * find the version of the direct dependency that pulls in fixed versions of all
 * of them, and make that a single step.
 *
 * How we know what a newer parent would pull in: the lockfile gives the chains
 * (express -> body-parser -> qs); the registry gives each version's dependency
 * ranges; we walk the chain picking the highest version each range allows, as a
 * fresh install would. It is a prediction, so the target versions are checked
 * against OSV afterwards (see analyze.js) and the result says what remains.
 */

import { normalizeVuln } from './osv.js';
import { installCommand, MANAGERS, managerOf, rescore, riskOf, sortPlan } from './plan.js';
import { dependencyRange, maxSatisfying, stableVersions } from './registry.js';
import { gt, gte, maxVersion, parse } from './semver.js';

const MAX_PATHS = 30;
const MAX_DEPTH = 8;
const MAX_CANDIDATES = 80;
const MAX_REFINE_ROUNDS = 3;

/** Every chain of package names leading from a root to any of the target instances. */
function chainsBetween(lock, rootPath, targetPaths) {
  const targets = new Set(targetPaths);
  const chains = new Map();
  const walk = (path, names, visited) => {
    if (chains.size >= MAX_PATHS || names.length > MAX_DEPTH) return;
    if (targets.has(path)) {
      chains.set(names.join('>'), names);
      return;
    }
    for (const dep of lock.packages.get(path)?.deps ?? []) {
      if (!dep.to || visited.has(dep.to)) continue;
      visited.add(dep.to);
      walk(dep.to, [...names, lock.packages.get(dep.to).name], visited);
      visited.delete(dep.to);
    }
  };
  walk(rootPath, [lock.packages.get(rootPath).name], new Set([rootPath]));
  return [...chains.values()];
}

/** Which version of the last package in `names` would `names[0]@version` bring in? */
async function resolveChain(registry, names, version) {
  let current = version;
  for (let i = 0; i + 1 < names.length; i++) {
    const packument = await registry.getPackument(names[i]);
    const meta = packument?.versions?.[current];
    if (!meta) return { unknown: true };
    const range = dependencyRange(meta, names[i + 1]);
    if (range === undefined) return { gone: true }; // the newer version dropped this dependency
    const next = await registry.getPackument(names[i + 1]);
    const picked = next ? maxSatisfying(next, range) : null;
    if (!picked) return { unknown: true };
    current = picked;
  }
  return { version: current };
}

/**
 * @param {object[]} plan   from buildPlan()
 * @param {object}   lock   parsed lockfile
 * @param {object}   registry client from createRegistryClient()
 * @returns {Promise<object[]>} a new, re-ranked plan
 */
export async function consolidatePlan({ plan, lock, registry }) {
  const manager = managerOf(lock);
  const items = new Map(plan.map((item) => [item.id, item]));
  const directByRoot = new Map();
  for (const item of plan) if (item.direct && item.rootPath) directByRoot.set(item.rootPath, item);

  // Transitive steps that hang off exactly one direct dependency can be folded into it.
  const byRoot = new Map();
  for (const item of plan) {
    if (item.direct || item.roots.length !== 1) continue;
    const rootPath = item.roots[0].path;
    if (!byRoot.has(rootPath)) byRoot.set(rootPath, []);
    byRoot.get(rootPath).push(item);
  }

  for (const [rootPath, children] of byRoot) {
    const own = directByRoot.get(rootPath) ?? null;
    // Without a reason to touch the parent, an in-range `npm update` is already the cheapest fix.
    const wanted = own ? children : children.filter((c) => c.strategy === 'override');
    if (!wanted.length) continue;

    const rootNode = lock.packages.get(rootPath);
    const packument = await registry.getPackument(rootNode.name);
    if (!packument) continue;

    const chainsOf = new Map(wanted.map((child) => [child.id, chainsBetween(lock, rootPath, child.paths)]));
    const names = new Set();
    for (const chains of chainsOf.values()) for (const chain of chains) for (const name of chain) names.add(name);
    await Promise.all([...names].map((name) => registry.getPackument(name)));

    /** Children that a given parent version would bring to a fixed version. */
    const coverage = async (version) => {
      const fixed = [];
      for (const child of wanted) {
        const chains = chainsOf.get(child.id);
        if (!chains.length) continue;
        let resolved = null;
        let ok = true;
        for (const chain of chains) {
          const outcome = await resolveChain(registry, chain, version);
          if (outcome.gone) continue;
          if (outcome.unknown || !gte(outcome.version, child.to)) {
            ok = false;
            break;
          }
          if (!resolved || gt(outcome.version, resolved)) resolved = outcome.version;
        }
        if (ok) fixed.push({ child, to: resolved });
      }
      return fixed;
    };

    const floor = own ? own.to : rootNode.version;
    const line = parse(floor)?.major;
    const newer = stableVersions(packument).filter((v) => (own ? gte(v, floor) : gt(v, floor)));
    const sameLine = newer.filter((v) => parse(v).major === line);

    const pick = async (versions) => {
      if (!versions.length) return null;
      const best = await coverage(versions[versions.length - 1]);
      if (!best.length) return null;
      // Lowest version that already achieves what the newest one does.
      for (const version of versions.slice(0, MAX_CANDIDATES)) {
        const fixed = await coverage(version);
        if (fixed.length >= best.length) return { version, fixed };
      }
      return { version: versions[versions.length - 1], fixed: best };
    };

    let choice = await pick(sameLine);
    let crossLine = false;
    if (!choice && !own) {
      choice = await pick(newer);
      crossLine = true;
    }
    if (!choice) continue;

    const parentRisk = riskOf(rootNode.version, choice.version);

    if (!own && (crossLine || parentRisk.breaking)) {
      // A breaking parent upgrade is not obviously better than an override: offer it, do not impose it.
      for (const { child } of choice.fixed) {
        child.alternative = {
          package: rootNode.name,
          from: rootNode.version,
          to: choice.version,
          bump: parentRisk.bump,
          breaking: parentRisk.breaking,
          command: installCommand(rootNode.name, choice.version, child.roots[0].dev, manager),
        };
      }
      continue;
    }

    const host =
      own ??
      {
        id: `${rootNode.name}@${rootNode.version}`,
        package: rootNode.name,
        from: rootNode.version,
        to: choice.version,
        bump: 'patch',
        breaking: false,
        risk: 1,
        severitySum: 0,
        score: 0,
        direct: true,
        dev: rootNode.dev,
        strategy: 'install',
        command: '',
        manager,
        manifestPatch: null,
        patchFile: null,
        blockers: [],
        roots: [],
        rootPath,
        paths: [rootPath],
        includes: [],
        alternative: null,
        remaining: null,
        fixes: [],
        alsoFixes: [],
        leftover: [],
      };
    host.to = choice.version;
    host.command = installCommand(host.package, host.to, lock.roots.find((r) => r.path === rootPath)?.dev, manager);
    for (const { child, to } of choice.fixed) {
      host.includes.push({
        package: child.package,
        from: child.from,
        to: to ?? null, // null: the newer parent no longer depends on it
        severitySum: child.severitySum,
        fixes: child.fixes,
        alsoFixes: child.alsoFixes,
      });
      items.delete(child.id);
    }
    rescore(host);
    items.set(host.id, host);
  }

  return sortPlan([...items.values()]);
}

/**
 * pnpm lockfiles record which version a parent got, not the range it asked for.
 * Look the range up in the registry for the edges leading to `paths`, so the plan
 * can tell an in-range update from an override. Edges stay null when the lookup fails.
 */
export async function fillMissingRanges({ lock, paths, registry }) {
  const edges = [];
  for (const path of new Set(paths)) {
    for (const edge of lock.dependents.get(path) ?? []) {
      if (edge.from !== null && edge.range === null) edges.push({ path, edge });
    }
  }
  await Promise.all(
    edges.map(async ({ path, edge }) => {
      const parent = lock.packages.get(edge.from);
      const dep = parent?.deps.find((d) => d.to === path);
      if (!dep) return;
      const packument = await registry.getPackument(parent.name);
      const range = dependencyRange(packument?.versions?.[parent.version], dep.name);
      if (typeof range !== 'string') return;
      edge.range = range;
      dep.range = range;
    }),
  );
}

/**
 * Ask OSV about the versions the plan ends on. `remaining` lists advisories that
 * still apply after the step; an empty list means the targets are clean as far as OSV knows.
 */
export async function verifyTargets({ plan, osv, ecosystem }) {
  const query = async () => {
    const targets = new Map();
    const add = (name, version) => version && targets.set(`${name}@${version}`, { name, version });
    for (const item of plan) {
      add(item.package, item.to);
      for (const inc of item.includes) add(inc.package, inc.to);
    }
    const hits = await osv.queryBatch([...targets.values()], ecosystem);
    const records = await osv.getVulns([...hits.values()].flat());
    // Advisories that really apply to name@version (withdrawn ones do not count).
    return (name, version) =>
      (hits.get(`${name}@${version}`) ?? [])
        .map((id) => records.get(id))
        .filter((record) => record && !record.withdrawn)
        .map((record) => normalizeVuln(record, name, version, { ecosystem }));
  };

  try {
    let affecting = await query();

    // A minimal fix version can itself be hit by a newer advisory. If stepping a little
    // further stays within the same risk class and clears it, do that instead.
    for (let round = 0; round < MAX_REFINE_ROUNDS; round++) {
      let changed = false;
      for (const item of plan) {
        if (item.strategy === 'update') continue; // npm picks the newest in-range version by itself
        const open = affecting(item.package, item.to);
        if (!open.length || open.some((v) => !v.fixedIn)) continue;
        const next = maxVersion(open.map((v) => v.fixedIn));
        if (!next || !gt(next, item.to) || riskOf(item.from, next).risk > riskOf(item.from, item.to).risk) continue;
        item.to = next;
        const manager = Object.hasOwn(MANAGERS, item.manager) ? item.manager : 'npm';
        if (item.strategy === 'install') item.command = installCommand(item.package, next, /--save-dev|--dev\b/.test(item.command), manager);
        if (item.manifestPatch) item.manifestPatch = MANAGERS[manager].override(item.package, `^${next}`);
        rescore(item);
        changed = true;
      }
      if (!changed) break;
      affecting = await query();
    }

    for (const item of plan) {
      const ids = new Set(affecting(item.package, item.to).map((v) => v.id));
      for (const inc of item.includes) if (inc.to) for (const v of affecting(inc.package, inc.to)) ids.add(v.id);
      item.remaining = [...ids].sort();
    }
  } catch {
    // Verification is a bonus; the plan stands without it.
  }
  return sortPlan(plan);
}

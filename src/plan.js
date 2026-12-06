/**
 * Fix plan: which upgrades to do first.
 *
 * For every package with real alerts, the target is the highest fixed version
 * among them, so one upgrade closes them all. Upgrades are then ranked by
 *
 *     score = (sum of the severities of the real alerts it fixes) / risk
 *
 * where risk is 1 for a patch, 1.5 for a minor and 4 for a major bump.
 * Below 1.0.0 a minor bump may break by semver's own rules, so it is priced as a major.
 *
 * This module is pure and works offline. consolidate.js then merges steps
 * ("upgrading express also fixes qs") when registry data is available.
 */

import { createGraph } from './graph.js';
import { diff, lte, maxVersion, parse, satisfies } from './semver.js';

export const RISK = { patch: 1, minor: 1.5, major: 4 };

/**
 * How each package manager installs, updates and pins a version.
 *   update    in-range refresh of a transitive dependency; null when the manager has no
 *             reliable command for it (Yarn 1), so the plan pins it with an override instead
 *   override  the file and the fragment to add to it to force a version
 */
const quoteYaml = (s) => JSON.stringify(s);
export const MANAGERS = {
  npm: {
    install: (name, version, dev) => `npm install ${dev ? '--save-dev ' : ''}${name}@${version}`,
    update: (name) => `npm update ${name}`,
    overrideFile: 'package.json',
    override: (name, range) => ({ overrides: { [name]: range } }),
    reinstall: 'npm install',
  },
  pnpm: {
    install: (name, version, dev) => `pnpm add ${dev ? '--save-dev ' : ''}${name}@${version}`,
    update: (name) => `pnpm update ${name}`,
    overrideFile: 'pnpm-workspace.yaml',
    override: (name, range) => ({ overrides: { [name]: range } }),
    reinstall: 'pnpm install',
  },
  yarn: {
    install: (name, version, dev) => `yarn add ${dev ? '--dev ' : ''}${name}@${version}`,
    update: null,
    overrideFile: 'package.json',
    override: (name, range) => ({ resolutions: { [name]: range } }),
    reinstall: 'yarn install',
  },
  'yarn-berry': {
    install: (name, version, dev) => `yarn add ${dev ? '--dev ' : ''}${name}@${version}`,
    update: (name) => `yarn up -R ${name}`,
    overrideFile: 'package.json',
    override: (name, range) => ({ resolutions: { [name]: range } }),
    reinstall: 'yarn install',
  },
};

export function managerOf(lock) {
  return lock && Object.hasOwn(MANAGERS, lock.manager) ? lock.manager : 'npm';
}

/** The override fragment as the user pastes it: JSON members for package.json, YAML otherwise. */
export function patchText(file, patch) {
  if (file.endsWith('.json')) {
    const json = (obj) =>
      Object.entries(obj)
        .map(([k, v]) => `${JSON.stringify(k)}: ${v && typeof v === 'object' ? `{ ${json(v)} }` : JSON.stringify(v)}`)
        .join(', ');
    return json(patch);
  }
  const lines = [];
  const walk = (obj, depth) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value && typeof value === 'object') {
        lines.push(`${'  '.repeat(depth)}${key}:`);
        walk(value, depth + 1);
      } else lines.push(`${'  '.repeat(depth)}${quoteYaml(key)}: ${quoteYaml(String(value))}`);
    }
  };
  walk(patch, 0);
  return lines.join('\n');
}

export function riskOf(from, to) {
  const kind = diff(from, to);
  const bump = kind === 'major' || kind === 'minor' ? kind : 'patch';
  const current = parse(from);
  const breaking = bump === 'major' || (bump === 'minor' && current?.major === 0);
  return { bump, breaking, risk: breaking ? RISK.major : RISK[bump] };
}

const round = (n) => Math.round(n * 100) / 100;

/** Recompute the ranking fields after an item changed. */
export function rescore(item) {
  const own = riskOf(item.from, item.to);
  item.bump = own.bump;
  item.breaking = own.breaking;
  item.risk = item.strategy === 'override' ? Math.max(own.risk, RISK.minor) : own.risk;
  const total = item.severitySum + item.includes.reduce((sum, inc) => sum + inc.severitySum, 0);
  item.score = round(total / item.risk);
  return item;
}

export function sortPlan(plan) {
  return plan.sort((a, b) => b.score - a.score || a.risk - b.risk || a.package.localeCompare(b.package));
}

/**
 * @param {object[]} alerts  triaged alerts (see analyze.js)
 * @param {object}   lock    parsed lockfile
 * @returns {{ plan: object[], unfixable: object[] }}
 */
export function buildPlan({ alerts, lock }) {
  const graph = createGraph(lock);
  const manager = managerOf(lock);
  const pm = MANAGERS[manager];
  const groups = new Map();
  for (const alert of alerts) {
    const id = `${alert.package.name}@${alert.package.version}`;
    if (!groups.has(id)) groups.set(id, { id, pkg: alert.package, real: [], noise: [] });
    groups.get(id)[alert.verdict === 'real' ? 'real' : 'noise'].push(alert);
  }

  const plan = [];
  const unfixable = [];

  for (const group of groups.values()) {
    if (!group.real.length) continue;
    const { name, version } = group.pkg;
    const fixable = group.real.filter((a) => a.fixedIn);
    const leftover = group.real.filter((a) => !a.fixedIn);
    if (!fixable.length) {
      unfixable.push({ id: group.id, package: name, version, alerts: leftover.map((a) => a.key) });
      continue;
    }

    const target = maxVersion(fixable.map((a) => a.fixedIn));
    const alsoFixes = group.noise.filter((a) => a.fixedIn && lte(a.fixedIn, target));

    // Direct dependencies through which this package is installed.
    const roots = new Map();
    for (const path of group.pkg.paths) {
      for (const { root } of graph.rootsOf(path)) {
        if (root.path !== path) roots.set(root.path, { name: root.name, path: root.path, dev: root.dev });
      }
    }

    const item = {
      id: group.id,
      package: name,
      from: version,
      to: target,
      bump: 'patch',
      breaking: false,
      risk: 1,
      severitySum: round(fixable.reduce((sum, a) => sum + a.severity.score, 0)),
      score: 0,
      direct: group.pkg.direct,
      dev: group.pkg.dev,
      strategy: 'install',
      command: '',
      manager,
      manifestPatch: null,
      patchFile: null,
      blockers: [],
      roots: [...roots.values()],
      rootPath: null,
      paths: group.pkg.paths,
      includes: [],
      alternative: null,
      remaining: null,
      fixes: fixable.map((a) => a.key),
      alsoFixes: alsoFixes.map((a) => a.key),
      leftover: leftover.map((a) => a.key),
    };

    if (group.pkg.direct) {
      const root = lock.roots.find((r) => group.pkg.paths.includes(r.path));
      item.rootPath = root?.path ?? null;
      item.roots = [];
      item.command = installCommand(name, target, root?.dev, manager);
    } else {
      // A transitive dependency can only move freely inside the ranges its parents declare.
      const blockers = [];
      const seen = new Set();
      for (const path of group.pkg.paths) {
        for (const edge of lock.dependents.get(path) ?? []) {
          if (edge.from === null || satisfies(target, edge.range) === true) continue;
          const parent = lock.packages.get(edge.from);
          const key = `${parent.name}@${parent.version}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // range null: the lockfile does not record what the parent asked for (pnpm).
          blockers.push({ parent: parent.name, parentVersion: parent.version, range: edge.range ?? '?', direct: parent.direct });
        }
      }
      if (!blockers.length && pm.update) {
        item.strategy = 'update';
        item.command = pm.update(name);
      } else {
        // Forcing a version a parent did not ask for is never as safe as a plain patch.
        item.strategy = 'override';
        item.blockers = blockers;
        item.patchFile = pm.overrideFile;
        item.manifestPatch = pm.override(name, `^${target}`);
        item.command = pm.reinstall;
      }
    }

    plan.push(rescore(item));
  }

  unfixable.sort((a, b) => a.package.localeCompare(b.package));
  return { plan: sortPlan(plan), unfixable };
}

export function installCommand(name, version, dev = false, manager = 'npm') {
  return (MANAGERS[manager] ?? MANAGERS.npm).install(name, version, dev);
}

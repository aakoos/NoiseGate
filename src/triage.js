/**
 * The noise gate itself: decides for every alert whether it is a real signal or noise.
 *
 *   Filter 1 - does the package ship?      lockfile dev flag + what the code actually imports
 *   Filter 2 - does the code reach it?     imports, dependency chains, function usage
 *
 * Verdicts and their reasons:
 *   real   called        the vulnerable function is used (call path attached)
 *          imported      the package is loaded; we cannot rule the function out
 *          transitive    loaded through a direct dependency the code uses
 *          malware       malicious package: dangerous at install time, never filtered
 *          no-source     no source code to analyse, so nothing can be ruled out
 *   noise  dev-only      only in the development tree and not imported by shipping code
 *          not-imported  nothing in the code loads it, directly or through a dependency
 *          not-called    imported, but the vulnerable function is never used
 */

import { createGraph, isHoisted } from './graph.js';
import { entryChain, findUsage, importEvidence } from './reachability/javascript.js';

const RANK = {
  malware: 7, called: 6, imported: 5, transitive: 4, 'no-source': 3, 'not-called': 2, 'not-imported': 1, 'dev-only': 0,
};
const KIND_ORDER = { prod: 0, tooling: 1, test: 2 };
const MAX_IMPORTS = 3;
const MAX_CALLS = 5;

export function createTriage({ lock, index, manifestText = null }) {
  const graph = createGraph(lock);
  const hasSource = index.counts.prod + index.counts.tooling > 0;
  const scripts = lock.manifest?.scripts && typeof lock.manifest.scripts === 'object' ? lock.manifest.scripts : {};
  const manifestLines = typeof manifestText === 'string' ? manifestText.split('\n') : [];
  const rootUsageCache = new Map();

  // Files package.json itself points at: main, module, browser, bin, exports.
  const declaredEntries = new Set();
  const collectEntries = (value) => {
    if (typeof value === 'string') declaredEntries.add(value.replace(/^\.\//, ''));
    else if (value && typeof value === 'object') Object.values(value).forEach(collectEntries);
  };
  for (const field of ['main', 'module', 'browser', 'bin', 'exports']) collectEntries(lock.manifest?.[field]);
  const scriptText = Object.values(scripts).filter((s) => typeof s === 'string').join('\n');

  /**
   * Is this file certainly part of what ships?
   *
   * This is the bar for overruling the lockfile's "dev only" flag, so it is strict:
   * a loose file in the project root (jest.preset.js, some one-off script) only counts
   * when something points at it - package.json, a script command, or another source file.
   */
  function isShipping(file) {
    if (file.kind !== 'prod') return false;
    if (file.path.includes('/')) return true;
    if (/^(index|main|server|app|cli)\.[cm]?[jt]sx?$/.test(file.path)) return true;
    if (declaredEntries.has(file.path) || scriptText.includes(file.path)) return true;
    for (const importer of index.importers.get(file.path) ?? []) {
      if (index.files.get(importer).kind === 'prod') return true;
    }
    return false;
  }

  /** Files whose imports count for a package: generous for production packages, strict for dev-only ones. */
  const countsFor = (dev) => (file) => (dev ? isShipping(file) : file.kind === 'prod' || file.kind === 'tooling');

  /** Import records of a package, shipping code first. */
  function importsOf(name, includeTooling) {
    const counts = countsFor(!includeTooling);
    return (index.byPackage.get(name) ?? [])
      .filter((r) => counts(index.files.get(r.file)))
      .sort(
        (a, b) =>
          KIND_ORDER[index.files.get(a.file).kind] - KIND_ORDER[index.files.get(b.file).kind] ||
          a.file.localeCompare(b.file) ||
          a.line - b.line,
      );
  }

  /** A package that is run as a command from package.json scripts ("start": "next start"). */
  function scriptUse(node) {
    const bins = node.bin.length ? node.bin : [node.name.split('/').pop()];
    for (const [scriptName, command] of Object.entries(scripts)) {
      if (typeof command !== 'string') continue;
      for (const bin of bins) {
        const re = new RegExp(`(^|[\\s;&|()'"=/\\\\])${bin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s;&|()'"])`);
        if (!re.test(command)) continue;
        const needle = `"${scriptName}"`;
        const lineIndex = manifestLines.findIndex((l) => l.includes(needle) && l.includes(bin));
        return {
          file: 'package.json',
          line: lineIndex === -1 ? 1 : lineIndex + 1,
          code: `"${scriptName}": ${JSON.stringify(command)}`,
          kind: 'script',
        };
      }
    }
    return null;
  }

  function rootUsage(root) {
    if (rootUsageCache.has(root.path)) return rootUsageCache.get(root.path);
    const imports = importsOf(root.name, !root.dev);
    const script = root.dev ? null : scriptUse(lock.packages.get(root.path));
    const evidence = imports.slice(0, MAX_IMPORTS).map(importEvidence);
    if (script && evidence.length < MAX_IMPORTS) evidence.push(script);
    const usage = { used: imports.length > 0 || script !== null, evidence };
    rootUsageCache.set(root.path, usage);
    return usage;
  }

  const entryFor = (file) => (file && file !== 'package.json' ? entryChain(index, file) : []);
  const uniqueNames = (reach) => [...new Set(reach.map((r) => r.root.name))];

  function evaluate(path, vuln) {
    const node = lock.packages.get(path);
    const self = [{ name: node.name, version: node.version }];
    const reach = graph.rootsOf(path);
    const shortest = reach.length ? reach.reduce((a, b) => (b.chain.length < a.chain.length ? b : a)) : null;
    const shortestChain = shortest ? graph.describeChain(shortest.chain) : self;

    if (vuln.malware) {
      return { verdict: 'real', reason: 'malware', evidence: { chain: shortestChain } };
    }
    if (!hasSource) {
      return node.dev
        ? { verdict: 'noise', reason: 'dev-only', evidence: { chain: shortestChain, roots: uniqueNames(reach) } }
        : { verdict: 'real', reason: 'no-source', evidence: { chain: shortestChain } };
    }

    // Does the project's own code load this very instance?
    const direct = isHoisted(path) ? importsOf(node.name, !node.dev) : [];
    const selfRoot = graph.rootAt(path);
    const script = selfRoot && !selfRoot.dev ? scriptUse(node) : null;
    // Or does it arrive through a direct dependency the code uses?
    const via = reach
      .filter((r) => r.root.path !== path)
      .map((r) => ({ ...r, usage: rootUsage(r.root) }))
      .filter((r) => r.usage.used)
      .sort((a, b) => a.chain.length - b.chain.length || a.root.name.localeCompare(b.root.name));

    if (!direct.length && !script && !via.length) {
      const evidence = { chain: shortestChain, roots: uniqueNames(reach) };
      return { verdict: 'noise', reason: node.dev ? 'dev-only' : 'not-imported', evidence };
    }

    const devInProd = node.dev;
    const transitive = () => ({
      verdict: 'real',
      reason: 'transitive',
      devInProd,
      evidence: {
        via: via[0].root.name,
        chain: graph.describeChain(via[0].chain),
        imports: via[0].usage.evidence,
        entry: entryFor(via[0].usage.evidence[0]?.file),
      },
    });

    if (direct.length) {
      const imports = direct.slice(0, MAX_IMPORTS).map(importEvidence);
      if (vuln.functions.length) {
        const usage = findUsage(index, node.name, vuln.functions, countsFor(node.dev));
        if (usage.calls.length) {
          const calls = usage.calls.slice(0, MAX_CALLS);
          const callFiles = new Set(calls.map((c) => c.file));
          const related = direct.filter((r) => callFiles.has(r.file)).slice(0, MAX_IMPORTS).map(importEvidence);
          return {
            verdict: 'real',
            reason: 'called',
            devInProd,
            evidence: { chain: self, imports: related.length ? related : imports, calls, entry: entryFor(calls[0].file) },
          };
        }
        if (usage.trackable && !script) {
          if (via.length) return transitive(); // our code does not call it, but a dependency we use might
          return {
            verdict: 'noise',
            reason: 'not-called',
            evidence: { chain: self, imports, searched: vuln.functions },
          };
        }
      }
      return {
        verdict: 'real',
        reason: 'imported',
        devInProd,
        evidence: { chain: self, imports, entry: entryFor(imports[0].file) },
      };
    }

    if (script) {
      return { verdict: 'real', reason: 'imported', devInProd, evidence: { chain: self, imports: [script], entry: [] } };
    }
    return transitive();
  }

  /**
   * Verdict for one alert. A package version can be installed in several places
   * (hoisted and nested); the alert is as real as its most exposed instance.
   */
  function classify(paths, vuln) {
    let best = null;
    for (const path of paths) {
      const outcome = evaluate(path, vuln);
      if (!best || RANK[outcome.reason] > RANK[best.reason]) best = outcome;
    }
    return best;
  }

  return { classify, hasSource };
}

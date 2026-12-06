/**
 * The whole pipeline, independent of where the project came from:
 *
 *   read lockfile -> ask OSV -> filter 1 & 2 (triage) -> fix plan -> result
 *
 * `project` is produced by a source (sources/fs.js for a folder, sources/github.js
 * for a repository). Everything stays in memory; the only data sent out are
 * package names and versions (OSV) and package names (npm registry, optional).
 */

import { readFile } from 'node:fs/promises';
import { NoiseGateError } from './errors.js';
import { createOsvClient, dedupeByAlias, normalizeVuln } from './osv.js';
import { lockfileSpec } from './parsers/index.js';
import { buildPlan } from './plan.js';
import { scanProject } from './reachability/javascript.js';
import { consolidatePlan, fillMissingRanges, verifyTargets } from './consolidate.js';
import { createRegistryClient } from './registry.js';
import { createTriage } from './triage.js';

export const SCHEMA_VERSION = 1;

let metaPromise;
async function loadMeta() {
  metaPromise ??= Promise.all([
    readFile(new URL('../package.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('../data/affected-functions.json', import.meta.url), 'utf8')
      .then(JSON.parse)
      .catch(() => ({})),
  ]).then(([pkg, curated]) => ({ version: pkg.version, curated: curated.advisories ?? {} }));
  return metaPromise;
}

export async function toolVersion() {
  return (await loadMeta()).version;
}

/** One entry per distinct name@version, remembering every place it is installed. */
function groupPackages(lock) {
  const groups = new Map();
  for (const node of lock.packages.values()) {
    if (!node.queryable) continue;
    const key = `${node.name}@${node.version}`;
    let group = groups.get(key);
    if (!group) {
      group = { name: node.name, version: node.version, paths: [], dev: true, direct: false };
      groups.set(key, group);
    }
    group.paths.push(node.path);
    if (!node.dev) group.dev = false;
    if (node.direct) group.direct = true;
  }
  return groups;
}

/**
 * @param {object} project
 * @param {{path: string, text: string}} project.lockfile
 * @param {{path: string, text: string}|null} project.manifest
 * @param {{path: string, text: string}[]} project.files   source files, forward-slash relative paths
 * @param {object} [options]
 * @param {object} [options.osv]          client from createOsvClient()
 * @param {object} [options.registry]     client from createRegistryClient()
 * @param {boolean} [options.useRegistry] look up parent upgrades in the npm registry (default true)
 * @param {object} [options.curated]      function-level supplement; defaults to data/affected-functions.json
 * @param {(event: object) => void} [options.onProgress]
 */
export async function analyze(project, options = {}) {
  const started = Date.now();
  const meta = await loadMeta();
  const {
    osv = createOsvClient({ userAgent: `noisegate/${meta.version}` }),
    registry = createRegistryClient({ userAgent: `noisegate/${meta.version}` }),
    useRegistry = true,
    curated = meta.curated,
    onProgress = () => {},
  } = options;
  const emit = (stage, data = {}) => onProgress({ stage, ...data });

  // 1. Read the lockfile
  const lockName = project.lockfile.path.split('/').pop();
  const spec = lockfileSpec(lockName);
  if (!spec) throw new NoiseGateError('LOCK_UNSUPPORTED', `Unsupported lockfile: ${lockName}`, { found: [lockName] });
  const lock = spec.parse(project.lockfile.text, project.manifest?.text ?? null);
  const groups = groupPackages(lock);
  const devPackages = [...groups.values()].filter((g) => g.dev).length;
  emit('parsed', { packages: groups.size, direct: lock.roots.length, dev: devPackages });

  // 2. Ask OSV
  const hits = await osv.queryBatch([...groups.values()], lock.ecosystem);
  const ids = [...new Set([...hits.values()].flat())];
  emit('queried', { vulnerablePackages: hits.size, advisories: ids.length });
  const records = await osv.getVulns(ids, (done, total) => emit('details', { done, total }));

  const raw = [];
  for (const [key, vulnIds] of hits) {
    const group = groups.get(key);
    const vulns = vulnIds
      .map((id) => records.get(id))
      .filter((record) => record && !record.withdrawn)
      .map((record) => normalizeVuln(record, group.name, group.version, { ecosystem: lock.ecosystem, curated }));
    for (const vuln of dedupeByAlias(vulns)) raw.push({ group, vuln });
  }
  raw.sort(
    (a, b) =>
      a.group.name.localeCompare(b.group.name) ||
      a.group.version.localeCompare(b.group.version) ||
      a.vuln.id.localeCompare(b.vuln.id),
  );
  emit('alerts', {
    alerts: raw.map(({ group, vuln }) => ({
      key: `${group.name}@${group.version}:${vuln.id}`,
      package: group.name,
      score: vuln.severity.score,
      label: vuln.severity.label,
    })),
  });

  // 3 + 4. The two filters
  const index = scanProject(project.files);
  emit('scanned', { files: project.files.length, ...index.counts });
  const triage = createTriage({ lock, index, manifestText: project.manifest?.text ?? null });

  const alerts = raw.map(({ group, vuln }) => {
    const outcome = triage.classify(group.paths, vuln);
    return {
      key: `${group.name}@${group.version}:${vuln.id}`,
      id: vuln.id,
      aliases: vuln.aliases,
      summary: vuln.summary,
      url: vuln.url,
      package: { name: group.name, version: group.version, direct: group.direct, dev: group.dev, paths: group.paths },
      severity: vuln.severity,
      fixedIn: vuln.fixedIn,
      functions: vuln.functions,
      functionsSource: vuln.functionsSource,
      verdict: outcome.verdict,
      reason: outcome.reason,
      devInProd: outcome.devInProd === true,
      evidence: outcome.evidence,
    };
  });

  // 5. Fix plan
  if (useRegistry && registry) {
    const realPaths = alerts.filter((a) => a.verdict === 'real').flatMap((a) => a.package.paths);
    await fillMissingRanges({ lock, paths: realPaths, registry });
  }
  const base = buildPlan({ alerts, lock });
  const { unfixable } = base;
  let { plan } = base;
  if (plan.length) {
    emit('plan', { steps: plan.length });
    if (useRegistry && registry) plan = await consolidatePlan({ plan, lock, registry });
    plan = await verifyTargets({ plan, osv, ecosystem: lock.ecosystem });
  }

  const byReason = {};
  for (const alert of alerts) byReason[alert.reason] = (byReason[alert.reason] ?? 0) + 1;
  const real = alerts.filter((a) => a.verdict === 'real').length;

  const warnings = [];
  if (!triage.hasSource) warnings.push({ code: 'NO_SOURCE' });
  if (project.truncated) warnings.push({ code: 'TRUNCATED' });
  if ((lock.manager ?? 'npm') === 'npm' && lock.lockfileVersion < 2) warnings.push({ code: 'LOCK_V1' });

  const result = {
    schema: SCHEMA_VERSION,
    tool: { name: 'noisegate', version: meta.version },
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    project: {
      name: project.name ?? lock.name ?? 'project',
      source: project.source ?? { type: 'unknown' },
      ecosystem: lock.ecosystem,
      manager: lock.manager ?? 'npm',
      lockfile: project.lockfile.path,
      lockfileVersion: lock.lockfileVersion,
    },
    stats: {
      packages: groups.size,
      prodPackages: groups.size - devPackages,
      devPackages,
      directPackages: lock.roots.length,
      files: index.counts,
      vulnerablePackages: hits.size,
      alerts: alerts.length,
      real,
      noise: alerts.length - real,
      byReason,
    },
    alerts,
    plan,
    unfixable,
    warnings,
  };
  emit('done', { alerts: alerts.length, real });
  return result;
}

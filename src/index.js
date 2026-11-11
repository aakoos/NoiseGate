/**
 * NoiseGate - public API of the shared engine.
 *
 *   import { scanDirectory } from 'noisegate';
 *   const result = await scanDirectory('./my-project');
 *   console.log(result.stats.real, 'real alerts out of', result.stats.alerts);
 *
 * The CLI (cli.js) and the web backend (server/) are thin layers over these functions.
 */

import { analyze } from './analyze.js';
import { loadDirectory } from './sources/fs.js';
import { loadGitHubRepo } from './sources/github.js';

/** Analyse a project folder on disk. The code never leaves the machine. */
export async function scanDirectory(dir, options = {}) {
  return analyze(await loadDirectory(dir), options);
}

/** Analyse a GitHub repository by URL (downloaded as one archive, analysed in memory). */
export async function scanGitHub(url, options = {}) {
  const { token, fetchImpl, limits, ...analyzeOptions } = options;
  return analyze(await loadGitHubRepo(url, { token, fetchImpl, limits }), analyzeOptions);
}

export { analyze, SCHEMA_VERSION, toolVersion } from './analyze.js';
export { NoiseGateError } from './errors.js';
export { createOsvClient } from './osv.js';
export { createRegistryClient } from './registry.js';
export { buildPlan, riskOf, RISK } from './plan.js';
export { parseNpmLock } from './parsers/index.js';
export { loadDirectory } from './sources/fs.js';
export { loadGitHubRepo, parseGitHubUrl } from './sources/github.js';

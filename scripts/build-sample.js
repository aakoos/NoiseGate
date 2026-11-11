/**
 * Regenerates web/sample.json: a real analysis of examples/vulnerable-app.
 * The web interface shows it when "Open the sample project" is chosen, so the
 * demo works without a backend and without network access.
 *
 *   npm run sample
 */

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from '../src/index.js';

const project = fileURLToPath(new URL('../examples/vulnerable-app', import.meta.url));
const target = fileURLToPath(new URL('../web/sample.json', import.meta.url));

const result = await scanDirectory(project);
// The absolute path of the folder on the machine that built the sample is nobody's business.
result.project.source = { type: 'sample', label: 'examples/vulnerable-app' };

await writeFile(target, `${JSON.stringify(result)}\n`);
console.log(`web/sample.json: ${result.stats.alerts} alerts, ${result.stats.real} real, ${result.plan.length} plan steps`);

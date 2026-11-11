#!/usr/bin/env node
/**
 * NoiseGate command line.
 *
 *   noisegate ./project        analyse a folder (the code stays on this machine)
 *   noisegate <github url>     analyse a repository
 *   noisegate serve            start the web interface
 *
 * Exit codes: 0 no real alerts, 1 real alerts found, 2 error.
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyze, toolVersion } from './analyze.js';
import { errorMessage, messages, pickLanguage } from './cli/messages.js';
import { renderReport } from './cli/render.js';
import { loadDirectory } from './sources/fs.js';
import { loadGitHubRepo } from './sources/github.js';

const VALUE_FLAGS = new Set(['--lang', '--port', '--host']);
const BOOLEAN_FLAGS = new Set([
  '--json', '--noise', '--all', '--no-registry', '--no-color', '--exit-zero', '--help', '-h', '--version', '-v',
]);

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? arg.split(/=(.*)/s) : [arg, undefined];
    if (VALUE_FLAGS.has(name)) {
      flags[name] = inline ?? argv[++i];
    } else if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw Object.assign(new Error(`Unknown option: ${arg}`), { usage: true });
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

const isGitHubTarget = (target) => /^(https?:\/\/)?(www\.)?github\.com\//i.test(target) || target.startsWith('git@github.com:');

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const lang = pickLanguage();
    console.error(`${err.message}\n\n${messages[lang].usage}`);
    return 2;
  }
  const { flags, positional } = parsed;
  const lang = pickLanguage(flags['--lang']);
  const t = messages[lang];

  if (flags['--help'] || flags['-h']) {
    console.log(t.usage);
    return 0;
  }
  if (flags['--version'] || flags['-v']) {
    console.log(await toolVersion());
    return 0;
  }

  if (positional[0] === 'serve') {
    const { startServer } = await import('./server/index.js');
    const server = await startServer({
      port: flags['--port'] === undefined ? undefined : Number(flags['--port']),
      host: flags['--host'],
    });
    console.log(t.serveListening(server.url));
    return null; // keep running
  }

  const target = positional[0] ?? '.';
  const json = Boolean(flags['--json']);
  const live = !json && process.stderr.isTTY;
  const status = (text) => live && process.stderr.write(`\r\x1b[2K  ${text}`);
  const clear = () => live && process.stderr.write('\r\x1b[2K');

  try {
    const project = isGitHubTarget(target)
      ? await loadGitHubRepo(target, { token: process.env.GITHUB_TOKEN || null })
      : await loadDirectory(target);
    const result = await analyze(project, {
      useRegistry: !flags['--no-registry'],
      onProgress: (event) => {
        const describe = t.progress[event.stage];
        if (describe) status(describe(event));
      },
    });
    clear();

    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const color = !flags['--no-color'] && !process.env.NO_COLOR && (process.stdout.isTTY || Boolean(process.env.FORCE_COLOR));
      console.log(
        renderReport(result, {
          lang,
          color,
          width: process.stdout.columns || 100,
          showNoise: Boolean(flags['--noise']),
          showAll: Boolean(flags['--all']),
        }),
      );
    }
    return result.stats.real > 0 && !flags['--exit-zero'] ? 1 : 0;
  } catch (err) {
    clear();
    console.error(`noisegate: ${errorMessage(err, lang)}`);
    if (process.env.NOISEGATE_DEBUG) console.error(err);
    return 2;
  }
}

/** True when this file is the program being run (also through the npm bin symlink), not an import. */
function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== null) process.exitCode = code;
  });
}

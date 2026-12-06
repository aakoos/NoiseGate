/**
 * Lockfile registry. Adding an ecosystem means adding a parser that returns the
 * same shape as parsers/npm.js and listing its file name here.
 */

import { parseNpmLock } from './npm.js';
import { parsePnpmLock } from './pnpm.js';
import { parseYarnLock } from './yarn.js';

export const LOCKFILES = [
  { file: 'package-lock.json', ecosystem: 'npm', parse: parseNpmLock },
  { file: 'npm-shrinkwrap.json', ecosystem: 'npm', parse: parseNpmLock },
  { file: 'pnpm-lock.yaml', ecosystem: 'npm', parse: parsePnpmLock },
  { file: 'yarn.lock', ecosystem: 'npm', parse: parseYarnLock },
];

/** Files we recognise but cannot read yet; used for a helpful error message. */
export const UNSUPPORTED_LOCKFILES = {
  'bun.lock': 'Bun',
  'bun.lockb': 'Bun',
  'requirements.txt': 'PyPI',
  'poetry.lock': 'PyPI',
  'Pipfile.lock': 'PyPI',
  'pom.xml': 'Maven',
  'build.gradle': 'Gradle',
  'Cargo.lock': 'Cargo',
  'go.sum': 'Go',
  'composer.lock': 'Composer',
  'Gemfile.lock': 'RubyGems',
};

export const MANIFEST_FOR = { npm: 'package.json' };

export function lockfileSpec(fileName) {
  return LOCKFILES.find((spec) => spec.file === fileName) ?? null;
}

export { parseNpmLock, parsePnpmLock, parseYarnLock };

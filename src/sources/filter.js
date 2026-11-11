/**
 * Which files of a project are worth reading. Shared by every source so that a
 * folder scanned by the CLI and the same repository scanned by the web backend
 * give the same answer.
 */

import { SOURCE_EXTENSIONS } from '../reachability/javascript.js';

export const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', '.svelte-kit', '.cache',
  '.turbo', '.vercel', '.parcel-cache', '.yarn', '.idea', 'vendor', 'bower_components', 'tmp', 'temp',
]);

export const DEFAULT_LIMITS = {
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 48 * 1024 * 1024,
  maxFiles: 20000,
};

/** `path` is relative to the project root and uses forward slashes. */
export function isSourcePath(path) {
  const parts = path.split('/');
  const base = parts.pop();
  if (parts.some((p) => SKIP_DIRS.has(p))) return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || !SOURCE_EXTENSIONS.has(base.slice(dot).toLowerCase())) return false;
  if (/\.min\.[cm]?js$/i.test(base) || /\.d\.[cm]?ts$/i.test(base)) return false;
  return true;
}

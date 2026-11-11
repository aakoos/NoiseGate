/**
 * Text-based reachability analysis for JavaScript / TypeScript.
 *
 * Two questions are answered here:
 *   1. Which files import a given package, and under what local names?
 *   2. Is a given function of that package used through those names?
 *
 * This is pattern matching on comment-stripped source, not a call graph.
 * The rule everywhere is: when we cannot follow a value, say so ("not trackable")
 * and let the caller treat the alert as real. We only call something unreachable
 * when every use of the import is accounted for.
 */

import { stripCode } from './strip.js';

export const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro',
]);

const TEST_DIRS = new Set([
  'test', 'tests', '__tests__', '__mocks__', '__fixtures__', 'spec', 'specs', 'e2e', 'cypress', 'playwright',
  'fixtures', 'mocks', 'testing',
]);
const TOOLING_DIRS = new Set([
  'scripts', 'script', 'tools', 'tooling', 'tasks', 'bench', 'benchmark', 'benchmarks', 'docs', 'doc', 'website',
  'examples', 'example', 'demo', 'demos', 'config', 'configs', '.github', '.husky', '.storybook', '.vscode',
]);
const TEST_FILE = /\.(test|spec|e2e|cy|stories|story|bench)\.[cm]?[jt]sx?$|^(setuptests|test-setup|jest\.setup|vitest\.setup)\./;
const TOOLING_FILE =
  /\.config\.[cm]?[jt]s$|^\.[\w.-]+rc\.[cm]?js$|^(gulpfile|gruntfile|jakefile)\.|^(webpack|rollup|karma|protractor|wdio)\.[\w.-]*[cm]?[jt]s$/;

/**
 * prod    - code that ships
 * tooling - build scripts, configs, docs, examples
 * test    - tests and their helpers
 */
export function classifyFile(path) {
  const parts = path.toLowerCase().split('/');
  const base = parts.pop();
  if (TEST_FILE.test(base) || parts.some((p) => TEST_DIRS.has(p))) return 'test';
  if (TOOLING_FILE.test(base) || parts.some((p) => TOOLING_DIRS.has(p))) return 'tooling';
  return 'prod';
}

/** "lodash/fp/get" -> { name: "lodash", subpath: "fp/get" }; null for relative paths, URLs, aliases. */
export function packageFromSpecifier(spec) {
  if (!spec || /^[./#~]/.test(spec) || spec.startsWith('@/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return null; // node:, http:, data:, virtual:
  const parts = spec.split('/');
  const scoped = spec.startsWith('@');
  if (scoped && (parts.length < 2 || !parts[1])) return null;
  const name = scoped ? `${parts[0]}/${parts[1]}` : parts[0];
  if (!/^(@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*$/i.test(name)) return null;
  return { name, subpath: parts.slice(scoped ? 2 : 1).join('/') };
}

// ---------------------------------------------------------------------------
// Scanning one file
// ---------------------------------------------------------------------------

const RE_IMPORT_FROM = /(?<![\w$.])import(?=[\s{*])\s*(type\s+)?([\w$\s,{}*]+?)\s*from\s*(['"])([^'"\n]+)\3/g;
const RE_IMPORT_BARE = /(?<![\w$.])import\s*(['"])([^'"\n]+)\1/g;
const RE_IMPORT_DYNAMIC = /(?<![\w$.])import\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g;
const RE_EXPORT_FROM = /(?<![\w$.])export\s*(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\n]+)\3/g;
const RE_REQUIRE = /(?<![\w$.])require(\.resolve)?\s*\(\s*(['"`])([^'"`\n]+)\2\s*\)/g;
const RE_DECLARATION = /(?:const|let|var|import)\s+([A-Za-z_$][\w$]*|\{[^{}]*\})\s*(?::[^=;]+)?=\s*(?:await\s+)?$/;
const RE_ASSIGNMENT = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*$/;
const RE_MEMBER_AFTER = /^\s*\.\s*([A-Za-z_$][\w$]*)/;

function computeLineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function lineText(file, line) {
  const start = file.lineStarts[line - 1] ?? 0;
  const end = file.lineStarts[line] ?? file.text.length;
  const text = file.text.slice(start, end).trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** `React, { useState as u, type FC }` or `* as ns` -> [{ imported, local }] */
function parseImportClause(clause) {
  const bindings = [];
  let rest = clause;
  const braces = /\{([^}]*)\}/.exec(rest);
  if (braces) {
    for (const part of braces[1].split(',')) {
      const p = part.trim();
      if (!p || /^type\s+\S/.test(p)) continue;
      const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(p);
      if (m) bindings.push({ imported: m[1], local: m[2] ?? m[1] });
    }
    rest = rest.replace(braces[0], ' ');
  }
  const namespace = /\*\s*as\s+([\w$]+)/.exec(rest);
  if (namespace) {
    bindings.push({ imported: '*', local: namespace[1] });
    rest = rest.replace(namespace[0], ' ');
  }
  const def = /[A-Za-z_$][\w$]*/.exec(rest);
  if (def) bindings.push({ imported: 'default', local: def[0] });
  return bindings;
}

/** `{ a, b: c, d = 1 }` -> [{ imported, local }], or null when it is too clever to follow. */
function parseDestructuring(pattern) {
  const bindings = [];
  for (const part of pattern.slice(1, -1).split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = /^([\w$]+)(?:\s*:\s*([\w$]+))?(?:\s*=.*)?$/.exec(p);
    if (!m) return null;
    bindings.push({ imported: m[1], local: m[2] ?? m[1] });
  }
  return bindings;
}

export function scanFile(path, text) {
  const { noComments, codeOnly } = stripCode(text);
  const file = { path, kind: classifyFile(path), text, codeOnly, lineStarts: computeLineStarts(text), imports: [], locals: [] };

  const add = (spec, start, end, at, kind, bindings = [], extra = {}) => {
    const pkg = packageFromSpecifier(spec);
    if (!pkg) {
      if (spec.startsWith('.')) file.locals.push(spec);
      return;
    }
    const line = lineAt(file.lineStarts, at);
    file.imports.push({
      pkg: pkg.name, subpath: pkg.subpath, file: path, line, code: lineText(file, line),
      kind, bindings, member: null, untracked: false, start, end, ...extra,
    });
  };

  // The keyword must be live code: in `codeOnly` the contents of string literals are blanked,
  // so text such as "require('x')" inside a string does not survive there.
  const live = (m, keyword) => codeOnly.startsWith(keyword, m.index);

  for (const m of noComments.matchAll(RE_IMPORT_FROM)) {
    if (!live(m, 'import')) continue;
    if (m[1] && m[2].trim()) continue; // `import type ...` is erased at compile time
    add(m[4], m.index, m.index + m[0].length, m.index, 'import', parseImportClause(m[2]));
  }
  for (const m of noComments.matchAll(RE_IMPORT_BARE)) {
    if (!live(m, 'import')) continue;
    add(m[2], m.index, m.index + m[0].length, m.index, 'side-effect');
  }
  for (const m of noComments.matchAll(RE_IMPORT_DYNAMIC)) {
    if (!live(m, 'import')) continue;
    add(m[2], m.index, m.index + m[0].length, m.index, 'dynamic');
  }
  for (const m of noComments.matchAll(RE_EXPORT_FROM)) {
    if (m[1] || !live(m, 'export')) continue;
    add(m[4], m.index, m.index + m[0].length, m.index, 'reexport');
  }
  for (const m of noComments.matchAll(RE_REQUIRE)) {
    if (!live(m, 'require')) continue;
    const callEnd = m.index + m[0].length;
    if (m[1]) {
      add(m[3], m.index, callEnd, m.index, 'resolve');
      continue;
    }
    const before = noComments.slice(Math.max(0, m.index - 240), m.index);
    const memberMatch = RE_MEMBER_AFTER.exec(noComments.slice(callEnd, callEnd + 80));
    const member = memberMatch?.[1] ?? null;
    const decl = RE_DECLARATION.exec(before);
    const assign = decl ? null : RE_ASSIGNMENT.exec(before);
    const head = decl ?? assign;
    const start = head ? m.index - (before.length - head.index) : m.index;
    const end = callEnd + (memberMatch ? memberMatch[0].length : 0);

    let bindings = [];
    let untracked = false;
    let recordMember = null;
    const target = head?.[1] ?? null;
    if (target && target.startsWith('{')) {
      const parsed = member ? null : parseDestructuring(target);
      if (parsed) bindings = parsed;
      else untracked = true;
    } else if (target) {
      bindings = [{ imported: member ?? '*', local: target }];
    } else if (member) {
      recordMember = member; // require('pkg').fn(...)
    }
    add(m[3], start, end, m.index, 'require', bindings, { member: recordMember, untracked });
  }

  return file;
}

// ---------------------------------------------------------------------------
// Scanning a project
// ---------------------------------------------------------------------------

const RESOLVE_EXT = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro'];

function normalizePath(p) {
  const out = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function resolveLocal(files, fromPath, spec) {
  const dir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const joined = normalizePath(dir ? `${dir}/${spec}` : spec);
  if (!joined) return null;
  const candidates = [joined, ...RESOLVE_EXT.map((ext) => joined + ext)];
  if (/\.[cm]?jsx?$/.test(joined)) {
    // TypeScript sources are imported with the extension of their compiled output.
    candidates.push(joined.replace(/\.([cm]?)jsx?$/, '.$1ts'), joined.replace(/\.[cm]?jsx?$/, '.tsx'));
  }
  candidates.push(...RESOLVE_EXT.map((ext) => `${joined}/index${ext}`));
  return candidates.find((c) => files.has(c)) ?? null;
}

/**
 * @param {{path: string, text: string}[]} sourceFiles  paths use forward slashes, relative to the project root
 */
export function scanProject(sourceFiles) {
  const files = new Map();
  const byPackage = new Map();
  const counts = { prod: 0, tooling: 0, test: 0 };

  for (const source of sourceFiles) {
    const file = scanFile(source.path, source.text);
    files.set(file.path, file);
    counts[file.kind]++;
    for (const record of file.imports) {
      if (!byPackage.has(record.pkg)) byPackage.set(record.pkg, []);
      byPackage.get(record.pkg).push(record);
    }
  }

  const importers = new Map();
  for (const file of files.values()) {
    for (const spec of file.locals) {
      const target = resolveLocal(files, file.path, spec);
      if (!target || target === file.path) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file.path);
    }
  }

  return { files, byPackage, importers, counts };
}

/**
 * The chain of project files that leads to `filePath`: from a file nobody imports
 * (an entry point) down to the file itself. Shortest chain wins.
 */
export function entryChain(index, filePath, maxLength = 6) {
  const nextHop = new Map([[filePath, null]]);
  const queue = [filePath];
  let top = filePath;
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const ups = [...(index.importers.get(current) ?? [])].filter((p) => index.files.get(p)?.kind !== 'test');
    if (!ups.length) {
      top = current;
      break;
    }
    for (const up of ups.sort()) {
      if (nextHop.has(up)) continue;
      nextHop.set(up, current);
      queue.push(up);
    }
  }
  const chain = [];
  for (let p = top; p !== null && p !== undefined; p = nextHop.get(p)) chain.push(p);
  if (chain.length > maxLength) return [chain[0], ...chain.slice(chain.length - (maxLength - 1))];
  return chain;
}

// ---------------------------------------------------------------------------
// Is a function used?
// ---------------------------------------------------------------------------

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeName = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Advisories name functions in many styles: "template", "lodash.template",
 * "Parser.prototype.parse", "pkg.default". Reduce them to what we can search for.
 */
export function parseFunctionSpec(fn, pkgName) {
  const baseName = pkgName.split('/').pop();
  const segments = String(fn)
    .replace(/\(.*$/, '')
    .split(/::|[.#:]/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'prototype');
  while (
    segments.length > 1 &&
    (normalizeName(segments[0]) === normalizeName(baseName) || ['_', 'module', 'default', 'exports'].includes(segments[0]))
  ) {
    segments.shift();
  }
  const name = segments[segments.length - 1] ?? '';
  const first = segments[0] ?? '';
  const isMain = !name || normalizeName(name) === normalizeName(baseName) || name === 'default' || name === 'exports';
  return { raw: String(fn), name, first, isMain };
}

/** Every use of a local name outside its own import statement, sorted by what follows it. */
function bindingUses(file, record, local) {
  const uses = { all: [], members: new Map(), destructured: new Map(), calls: [], computed: [], bare: [] };
  const push = (map, key, at) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(at);
  };
  const code = file.codeOnly;
  const re = new RegExp(`(?<![\\w$.])${escapeRegExp(local)}(?![\\w$])`, 'g');
  for (const m of code.matchAll(re)) {
    const at = m.index;
    if (at >= record.start && at < record.end) continue;
    uses.all.push(at);
    const tail = code.slice(at + local.length, at + local.length + 120);
    const member = /^\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/.exec(tail);
    if (member) {
      push(uses.members, member[1], at);
      continue;
    }
    if (/^\s*(?:\?\.)?\s*\[/.test(tail)) {
      uses.computed.push(at);
      continue;
    }
    const head = code.slice(Math.max(0, at - 200), at);
    const destructure = /\{([^{}]*)\}\s*=\s*$/.exec(head);
    if (destructure) {
      for (const part of destructure[1].split(',')) {
        const key = /^\s*([\w$]+)/.exec(part)?.[1];
        if (key) push(uses.destructured, key, at);
      }
      continue;
    }
    if (/^\s*\(/.test(tail) || /(?<![\w$])new\s+$/.test(head)) {
      uses.calls.push(at);
      continue;
    }
    uses.bare.push(at);
  }
  return uses;
}

/**
 * Look for uses of `functions` of package `pkgName` in the files `allowFile` accepts.
 *
 * @returns {{ calls: object[], trackable: boolean }}
 *   calls     - evidence, each { file, line, code, fn }
 *   trackable - false when some import could reach the function in a way we cannot
 *               follow (dynamic import, re-export, the module object being passed around...)
 */
export function findUsage(index, pkgName, functions, allowFile = () => true) {
  const specs = functions.map((fn) => parseFunctionSpec(fn, pkgName));
  const anyMain = specs.some((s) => s.isMain);
  const records = (index.byPackage.get(pkgName) ?? []).filter((r) => allowFile(index.files.get(r.file)));
  const calls = [];
  const seen = new Set();
  let trackable = true;

  const addCall = (file, at, spec) => {
    const line = lineAt(file.lineStarts, at);
    const key = `${file.path}:${line}:${spec.raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    calls.push({ file: file.path, line, code: lineText(file, line), fn: spec.raw });
  };
  const matches = (spec, key) => key !== '' && (key === spec.name || key === spec.first);

  for (const record of records) {
    const file = index.files.get(record.file);
    if (record.kind !== 'import' && record.kind !== 'require') {
      trackable = false;
      continue;
    }
    if (record.untracked) trackable = false;
    if (record.member) {
      for (const spec of specs) if (matches(spec, record.member)) addCall(file, record.start, spec);
    } else if (!record.bindings.length) {
      trackable = false; // e.g. module.exports = require('pkg')
    }

    const subName = normalizeName((record.subpath.split('/').pop() ?? '').replace(/\.[cm]?js$/, ''));

    for (const binding of record.bindings) {
      const uses = bindingUses(file, record, binding.local);

      if (binding.imported !== '*' && binding.imported !== 'default') {
        for (const spec of specs) {
          if (matches(spec, binding.imported)) for (const at of uses.all) addCall(file, at, spec);
        }
        continue;
      }

      // The module object (or its default export).
      const subSpecs = subName
        ? specs.filter((s) => subName === normalizeName(s.name) || subName === normalizeName(s.first))
        : [];
      if (subSpecs.length) {
        // import template from 'lodash/template': the binding *is* the function.
        for (const spec of subSpecs) for (const at of uses.all) addCall(file, at, spec);
        continue;
      }
      for (const spec of specs) {
        for (const key of new Set([spec.name, spec.first])) {
          if (key === '') continue;
          for (const at of uses.members.get(key) ?? []) addCall(file, at, spec);
          for (const at of uses.destructured.get(key) ?? []) addCall(file, at, spec);
        }
        if (spec.isMain) for (const at of uses.calls) addCall(file, at, spec);
      }
      // The value went somewhere we cannot follow: passed along, indexed dynamically,
      // or called as a factory whose result we do not track.
      if (uses.bare.length || uses.computed.length || (uses.calls.length && !anyMain)) trackable = false;
    }
  }

  return { calls, trackable };
}

/** Trim an import record down to what the result JSON carries. */
export function importEvidence(record) {
  return { file: record.file, line: record.line, code: record.code, kind: record.kind };
}

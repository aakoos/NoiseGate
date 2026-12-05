/**
 * yarn.lock reader, both formats:
 *
 *   Yarn 1 (classic)   its own format; "# yarn lockfile v1"
 *     lodash@^4.17.20, lodash@^4.17.21:
 *       version "4.17.21"
 *       dependencies:
 *         foo "^1.0.0"
 *
 *   Yarn 2+ (berry)    YAML with a __metadata entry
 *     "lodash@npm:^4.17.20, lodash@npm:^4.17.21":
 *       version: 4.17.21
 *       resolution: "lodash@npm:4.17.21"
 *       dependencies:
 *         foo: ^1.0.0
 *
 * Every entry maps the ranges ("descriptors") people asked for to one resolved version,
 * so a dependency edge is found by looking up "<name>@<range>".
 *
 * Yarn 1 does not record what the project itself depends on: that comes from package.json.
 * Yarn 2+ records it in the workspace entries ("demo@workspace:.").
 */

import { NoiseGateError } from '../errors.js';
import { buildLock, manifestDeclarations, safeJson } from './build.js';
import { parseYaml, YamlError } from './yaml.js';

/** "name@range" -> [name, range]; the name may be scoped. */
function splitDescriptor(text) {
  const at = text.indexOf('@', 1);
  return at === -1 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}

/** The package an alias range points at: "npm:string-width@^4" -> "string-width". */
function aliasTarget(range) {
  if (!range.startsWith('npm:')) return null;
  const rest = range.slice(4);
  const at = rest.indexOf('@', 1);
  return at === -1 ? null : rest.slice(0, at);
}

/** Yarn 2+ writes "npm:^1.2.0"; the plan compares plain semver ranges. Aliases keep their prefix. */
function plainRange(range) {
  return range.startsWith('npm:') && range.indexOf('@', 5) === -1 ? range.slice(4) : range;
}

function splitList(text) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

/** One token of a Yarn 1 line: quoted or up to the next space. Returns [token, rest]. */
function token(text) {
  if (text[0] === '"') {
    let out = '';
    for (let i = 1; i < text.length; i++) {
      if (text[i] === '\\' && i + 1 < text.length) {
        out += text[++i];
        continue;
      }
      if (text[i] === '"') return [out, text.slice(i + 1).trim()];
      out += text[i];
    }
    throw new Error('unterminated string');
  }
  const space = text.indexOf(' ');
  return space === -1 ? [text, ''] : [text.slice(0, space), text.slice(space + 1).trim()];
}

function scalar(text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
  return token(text)[0];
}

/** Yarn 1 format -> { "<descriptors>": { version, dependencies: {...}, ... } } */
function parseClassic(text) {
  const result = {};
  let entry = null;
  let section = null;
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const indent = raw.length - raw.trimStart().length;
    try {
      if (indent === 0) {
        if (!trimmed.endsWith(':')) throw new Error('expected an entry header ending in ":"');
        entry = {};
        section = null;
        result[trimmed.slice(0, -1)] = entry;
        return;
      }
      if (!entry) throw new Error('indented line outside an entry');
      if (indent <= 2) {
        section = null;
        if (trimmed.endsWith(':')) {
          section = {};
          entry[token(trimmed.slice(0, -1))[0]] = section;
          return;
        }
        const [key, rest] = token(trimmed);
        entry[key] = scalar(rest);
        return;
      }
      if (!section) throw new Error('unexpected indentation');
      const [key, rest] = token(trimmed);
      section[key] = scalar(rest);
    } catch (err) {
      const reason = `line ${idx + 1}: ${err.message}`;
      throw new NoiseGateError('LOCK_PARSE', `yarn.lock could not be read: ${reason}`, { file: 'yarn.lock', reason });
    }
  });
  return result;
}

/**
 * @param {string} lockText      contents of yarn.lock
 * @param {string|null} manifestText contents of package.json (needed for Yarn 1 to find direct dependencies)
 */
export function parseYarnLock(lockText, manifestText = null) {
  const manifest = safeJson(manifestText);
  const berry = /^__metadata:/m.test(lockText);
  let entries;
  if (berry) {
    try {
      entries = parseYaml(lockText);
    } catch (err) {
      if (err instanceof YamlError) {
        throw new NoiseGateError('LOCK_PARSE', `yarn.lock could not be read: ${err.message}`, { file: 'yarn.lock', reason: err.message });
      }
      throw err;
    }
  } else {
    entries = parseClassic(lockText);
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new NoiseGateError('LOCK_UNSUPPORTED_FORMAT', 'yarn.lock has no entries; is it a Yarn lockfile?', { file: 'yarn.lock' });
  }

  const instances = new Map();
  const byDescriptor = new Map();
  const byName = new Map();
  const workspaces = []; // berry: [{ dir, entry }]

  for (const [header, entry] of Object.entries(entries)) {
    if (header === '__metadata' || !entry || typeof entry !== 'object' || entry.version === undefined) continue;
    const descriptors = splitList(header);
    if (!descriptors.length) continue;
    let name;
    if (berry) {
      const resolution = typeof entry.resolution === 'string' ? entry.resolution : descriptors[0];
      const [resName, resRange] = splitDescriptor(resolution);
      if (resRange.startsWith('workspace:')) {
        workspaces.push({ dir: resRange.slice('workspace:'.length), entry, descriptors });
        continue;
      }
      if (entry.linkType === 'soft') continue; // link: and portal: point at local folders
      name = resName;
    } else {
      const [first, range] = splitDescriptor(descriptors[0]);
      name = aliasTarget(range) ?? first;
    }
    const version = String(entry.version);
    const id = `${name}@${version}`;
    if (!instances.has(id)) {
      instances.set(id, { name, version, deps: [], bin: [], raw: [] });
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(id);
    }
    const inst = instances.get(id);
    inst.raw.push(entry);
    if (entry.bin && typeof entry.bin === 'object') {
      for (const bin of Object.keys(entry.bin)) if (!inst.bin.includes(bin)) inst.bin.push(bin);
    }
    for (const descriptor of descriptors) byDescriptor.set(descriptor, id);
  }

  /** "<name>@<range>" -> instance id; berry writes "npm:" in descriptors but often not in ranges. */
  const lookup = (name, range) => {
    const r = String(range);
    return (
      byDescriptor.get(`${name}@${r}`) ??
      (berry && !r.includes(':') ? byDescriptor.get(`${name}@npm:${r}`) : undefined) ??
      null
    );
  };

  const depsOf = (entry) => {
    const out = [];
    const optionalMeta = entry.dependenciesMeta ?? {};
    for (const [field, baseKind] of [
      ['dependencies', 'prod'],
      ['optionalDependencies', 'optional'],
    ]) {
      for (const [depName, range] of Object.entries(entry[field] ?? {})) {
        const kind = optionalMeta[depName]?.optional === true ? 'optional' : baseKind;
        out.push({ name: depName, range: plainRange(String(range)), kind, to: lookup(depName, range) });
      }
    }
    return out;
  };

  for (const inst of instances.values()) {
    const seen = new Set();
    for (const entry of inst.raw) {
      for (const dep of depsOf(entry)) {
        const key = `${dep.name}@${dep.range}`;
        if (seen.has(key)) continue;
        seen.add(key);
        inst.deps.push(dep);
      }
    }
    delete inst.raw;
  }

  // Direct dependencies
  const declarations = [];
  const devNames = new Set(Object.keys(manifest?.devDependencies ?? {}));
  const declare = (decl) => {
    const to = lookup(decl.name, decl.range) ?? (byName.get(decl.name)?.length === 1 ? byName.get(decl.name)[0] : null);
    if (to) declarations.push({ ...decl, to });
  };
  if (berry && workspaces.length) {
    for (const { dir, entry } of workspaces) {
      const from = dir === '.' ? '' : dir.replace(/^\.\//, '');
      for (const dep of depsOf(entry)) {
        // Yarn 2+ merges devDependencies into the workspace entry; package.json tells them apart.
        const kind = from === '' && devNames.has(dep.name) ? 'dev' : dep.kind;
        declare({ from, name: dep.name, range: dep.range, kind });
      }
    }
  } else if (manifest) {
    for (const decl of manifestDeclarations(manifest)) declare(decl);
  }

  const metaVersion = Number(entries.__metadata?.version);
  return {
    ecosystem: 'npm',
    manager: berry ? 'yarn-berry' : 'yarn',
    lockfileVersion: berry ? (Number.isFinite(metaVersion) ? metaVersion : 2) : 1,
    name: manifest?.name ?? null,
    ...buildLock({ manager: 'yarn', instances, declarations }),
    manifest,
  };
}

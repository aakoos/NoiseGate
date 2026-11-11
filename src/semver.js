/**
 * Minimal semver: parse, compare, diff and range matching.
 *
 * Covers what npm lockfiles and OSV ranges need. It is deliberately not a full
 * node-semver port: NoiseGate has no runtime dependencies.
 */

const FULL = /^[v=\s]*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const LOOSE = /^[v=\s]*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/;

const isVersion = (v) => v !== null && typeof v === 'object' && 'major' in v;

/** Strict parse: "1.2.3", "v1.2.3-beta.1", "1.2.3+build". Returns null otherwise. */
export function parse(input) {
  if (isVersion(input)) return input;
  if (typeof input !== 'string') return null;
  const m = FULL.exec(input.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** Like parse, but fills in missing parts: OSV writes "0" for "since the first release". */
export function coerce(input) {
  const strict = parse(input);
  if (strict) return strict;
  if (typeof input !== 'string') return null;
  const m = LOOSE.exec(input.trim());
  if (!m) return null;
  const complete = m[2] !== undefined && m[3] !== undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: complete && m[4] ? m[4].split('.') : [],
  };
}

export function format(version) {
  const v = coerce(version);
  if (!v) return String(version);
  return `${v.major}.${v.minor}.${v.patch}${v.pre.length ? `-${v.pre.join('.')}` : ''}`;
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** -1, 0 or 1. Throws on input that is not a version at all. */
export function compare(a, b) {
  const x = coerce(a);
  const y = coerce(b);
  if (!x || !y) throw new TypeError(`Not a version: ${!x ? a : b}`);
  if (x.major !== y.major) return x.major < y.major ? -1 : 1;
  if (x.minor !== y.minor) return x.minor < y.minor ? -1 : 1;
  if (x.patch !== y.patch) return x.patch < y.patch ? -1 : 1;
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1; // a release outranks its own prereleases
  if (!y.pre.length) return -1;
  const len = Math.max(x.pre.length, y.pre.length);
  for (let i = 0; i < len; i++) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    const c = compareIdentifiers(x.pre[i], y.pre[i]);
    if (c !== 0) return c;
  }
  return 0;
}

export const gt = (a, b) => compare(a, b) > 0;
export const gte = (a, b) => compare(a, b) >= 0;
export const lt = (a, b) => compare(a, b) < 0;
export const lte = (a, b) => compare(a, b) <= 0;
export const eq = (a, b) => compare(a, b) === 0;

/** Highest of a list of version strings; unparseable entries are ignored. */
export function maxVersion(versions) {
  let best = null;
  for (const v of versions) {
    if (!coerce(v)) continue;
    if (best === null || gt(v, best)) best = v;
  }
  return best;
}

/** Which part changes going from `from` to `to`: major | minor | patch | prerelease | none. */
export function diff(from, to) {
  const a = coerce(from);
  const b = coerce(to);
  if (!a || !b) return null;
  if (a.major !== b.major) return 'major';
  if (a.minor !== b.minor) return 'minor';
  if (a.patch !== b.patch) return 'patch';
  return compare(a, b) === 0 ? 'none' : 'prerelease';
}

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

const V = (major, minor = 0, patch = 0, pre = []) => ({ major, minor, patch, pre });
const ge = (v) => ({ op: '>=', v });
const below = (v) => ({ op: '<', v });
const NEVER = { op: '<', v: V(0, 0, 0, ['0']) };

/** "1", "1.2", "1.x", "1.2.3-rc.1", "*" -> parts, with null for a wildcard. */
function parsePartial(str) {
  const s = str.trim().replace(/^[v=]+/, '');
  if (s === '' || /^[xX*]$/.test(s)) return { major: null, minor: null, patch: null, pre: [] };
  const m =
    /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return undefined;
  const num = (p) => (p === undefined || /^[xX*]$/.test(p) ? null : Number(p));
  const major = num(m[1]);
  const minor = major === null ? null : num(m[2]);
  const patch = minor === null ? null : num(m[3]);
  return { major, minor, patch, pre: patch !== null && m[4] ? m[4].split('.') : [] };
}

function expand(op, p) {
  const { major: M, minor: m, patch: pt, pre } = p;
  if (M === null) return op === '<' || op === '>' ? [NEVER] : [];
  switch (op) {
    case '^':
      if (m === null) return [ge(V(M)), below(V(M + 1))];
      if (pt === null) return M > 0 ? [ge(V(M, m)), below(V(M + 1))] : [ge(V(0, m)), below(V(0, m + 1))];
      if (M > 0) return [ge(V(M, m, pt, pre)), below(V(M + 1))];
      if (m > 0) return [ge(V(0, m, pt, pre)), below(V(0, m + 1))];
      return [ge(V(0, 0, pt, pre)), below(V(0, 0, pt + 1))];
    case '~':
    case '~>':
      if (m === null) return [ge(V(M)), below(V(M + 1))];
      return [ge(V(M, m, pt ?? 0, pre)), below(V(M, m + 1))];
    case '':
    case '=':
      if (m === null) return [ge(V(M)), below(V(M + 1))];
      if (pt === null) return [ge(V(M, m)), below(V(M, m + 1))];
      return [{ op: '=', v: V(M, m, pt, pre) }];
    case '>':
      if (m === null) return [ge(V(M + 1))];
      if (pt === null) return [ge(V(M, m + 1))];
      return [{ op: '>', v: V(M, m, pt, pre) }];
    case '>=':
      return [ge(V(M, m ?? 0, pt ?? 0, pre))];
    case '<':
      return [below(V(M, m ?? 0, pt ?? 0, pre))];
    case '<=':
      if (m === null) return [below(V(M + 1))];
      if (pt === null) return [below(V(M, m + 1))];
      return [{ op: '<=', v: V(M, m, pt, pre) }];
    default:
      return undefined;
  }
}

/** One "AND" group, e.g. ">=1.2.0 <2.0.0". Returns null if it is not a semver range. */
function parseComparatorSet(text) {
  const s = text.trim();
  if (s === '' || s === '*') return [];

  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(s);
  if (hyphen) {
    const lo = parsePartial(hyphen[1]);
    const hi = parsePartial(hyphen[2]);
    if (!lo || !hi) return null;
    return [...expand('>=', lo), ...expand('<=', hi)];
  }

  const tokens = s.replace(/(>=|<=|~>|>|<|=|~|\^)\s+/g, '$1').split(/\s+/);
  const out = [];
  for (const token of tokens) {
    const m = /^(>=|<=|~>|>|<|=|~|\^)?(.*)$/.exec(token);
    const partial = parsePartial(m[2]);
    if (!partial) return null;
    const comparators = expand(m[1] ?? '', partial);
    if (!comparators) return null;
    out.push(...comparators);
  }
  return out;
}

function testComparator(v, c) {
  const r = compare(v, c.v);
  switch (c.op) {
    case '>=':
      return r >= 0;
    case '>':
      return r > 0;
    case '<':
      return r < 0;
    case '<=':
      return r <= 0;
    default:
      return r === 0;
  }
}

function testSet(v, set) {
  if (!set.every((c) => testComparator(v, c))) return false;
  if (!v.pre.length) return true;
  // npm rule: a prerelease only matches a range that names the same x.y.z with a prerelease.
  return set.some(
    (c) => c.v.pre.length && c.v.major === v.major && c.v.minor === v.minor && c.v.patch === v.patch,
  );
}

/**
 * Does `version` satisfy the npm range?
 * Returns true/false, or null when the range is not semver at all
 * (a dist-tag, a git URL, "file:", "workspace:*", ...).
 */
export function satisfies(version, range) {
  const v = parse(version);
  if (!v || typeof range !== 'string') return null;
  let r = range.trim();
  const alias = /^npm:(?:@[^/]+\/)?[^@]+@(.*)$/.exec(r);
  if (alias) r = alias[1];
  const sets = [];
  for (const part of r.split('||')) {
    const set = parseComparatorSet(part);
    if (set === null) return null;
    sets.push(set);
  }
  return sets.some((set) => testSet(v, set));
}

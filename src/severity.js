/**
 * Severity of a vulnerability as a 0-10 number plus a label.
 *
 * OSV ships CVSS *vectors*, not scores, so the CVSS v3.x base score is computed here.
 * CVSS v4 needs a large lookup table; for v4-only advisories we fall back to the
 * advisory database's own label (LOW / MODERATE / HIGH / CRITICAL).
 */

const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC = { L: 0.77, H: 0.44 };
const UI = { N: 0.85, R: 0.62 };
const CIA = { H: 0.56, L: 0.22, N: 0 };
const PR_UNCHANGED = { N: 0.85, L: 0.62, H: 0.27 };
const PR_CHANGED = { N: 0.85, L: 0.68, H: 0.5 };

/** "Roundup" as defined in the CVSS v3.1 specification (appendix A). */
function roundUp(x) {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

/** Base score of a CVSS v3.0 / v3.1 vector, or null if the vector is not usable. */
export function cvss3BaseScore(vector) {
  if (typeof vector !== 'string') return null;
  const m = /^CVSS:3\.[01]\/(.+)$/.exec(vector.trim());
  if (!m) return null;
  const metric = {};
  for (const pair of m[1].split('/')) {
    const [key, value] = pair.split(':');
    metric[key] = value;
  }
  const changed = metric.S === 'C';
  const av = AV[metric.AV];
  const ac = AC[metric.AC];
  const pr = (changed ? PR_CHANGED : PR_UNCHANGED)[metric.PR];
  const ui = UI[metric.UI];
  const c = CIA[metric.C];
  const i = CIA[metric.I];
  const a = CIA[metric.A];
  if ([av, ac, pr, ui, c, i, a].some((x) => x === undefined) || !['U', 'C'].includes(metric.S)) {
    return null;
  }
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  return changed
    ? roundUp(Math.min(1.08 * (impact + exploitability), 10))
    : roundUp(Math.min(impact + exploitability, 10));
}

export function labelFromScore(score) {
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'moderate';
  if (score > 0) return 'low';
  return 'none';
}

const LABEL_SCORE = { low: 2.5, moderate: 5.5, high: 8, critical: 9.5 };

function normalizeLabel(label) {
  const l = String(label ?? '').toLowerCase();
  if (l === 'medium') return 'moderate';
  return l in LABEL_SCORE ? l : null;
}

/**
 * Pick the best severity information an OSV record offers.
 * `source` says where the number came from: cvss3 | label | malware | unknown.
 */
export function resolveSeverity(vuln) {
  if (typeof vuln.id === 'string' && vuln.id.startsWith('MAL-')) {
    return { score: 10, label: 'critical', vector: null, source: 'malware' };
  }
  const entries = Array.isArray(vuln.severity) ? vuln.severity : [];
  for (const entry of entries) {
    if (entry?.type !== 'CVSS_V3') continue;
    const score = cvss3BaseScore(entry.score);
    if (score !== null) {
      return { score, label: labelFromScore(score), vector: entry.score, source: 'cvss3' };
    }
  }
  const label = normalizeLabel(vuln.database_specific?.severity);
  if (label) {
    const vector = entries.find((e) => typeof e?.score === 'string')?.score ?? null;
    return { score: LABEL_SCORE[label], label, vector, source: 'label' };
  }
  return { score: 5, label: 'unknown', vector: null, source: 'unknown' };
}

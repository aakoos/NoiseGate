/**
 * Terminal rendering of an analysis result. Pure: result in, string out.
 */

import { messages } from './messages.js';
import { patchText } from '../plan.js';

const REASON_ORDER = { malware: 0, called: 1, imported: 2, transitive: 3, 'no-source': 4 };
const BLOCKS = '▁▂▃▄▅▆▇█';

function palette(color) {
  const wrap = (open) => (s) => (color ? `\x1b[${open}m${s}\x1b[0m` : String(s));
  return {
    amber: wrap('38;5;214'),
    dim: wrap('38;5;245'),
    faint: wrap('38;5;240'),
    bold: wrap('1'),
    amberBold: wrap('1;38;5;214'),
  };
}

/** One character per alert: real ones keep their height, noise is gated down to the floor. */
function waveform(alerts, width, c) {
  if (!alerts.length) return '';
  const buckets = Math.min(alerts.length, width);
  const cells = Array.from({ length: buckets }, () => ({ score: 0, real: false }));
  alerts.forEach((alert, i) => {
    const cell = cells[Math.floor((i * buckets) / alerts.length)];
    if (alert.verdict === 'real') {
      cell.real = true;
      cell.score = Math.max(cell.score, alert.severity.score);
    }
  });
  return cells
    .map((cell) => {
      if (!cell.real) return c.faint(BLOCKS[0]);
      const level = Math.min(BLOCKS.length - 1, Math.max(1, Math.round((cell.score / 10) * (BLOCKS.length - 1))));
      return c.amber(BLOCKS[level]);
    })
    .join('');
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const names = (list, max = 4) => (list.length > max ? `${list.slice(0, max).join(', ')}, …` : list.join(', '));

function groupByPackage(alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const id = `${alert.package.name}@${alert.package.version}`;
    if (!groups.has(id)) groups.set(id, { id, alerts: [] });
    groups.get(id).alerts.push(alert);
  }
  for (const group of groups.values()) {
    group.alerts.sort((a, b) => REASON_ORDER[a.reason] - REASON_ORDER[b.reason] || b.severity.score - a.severity.score);
    group.top = group.alerts.reduce((max, a) => Math.max(max, a.severity.score), 0);
    group.rank = Math.min(...group.alerts.map((a) => REASON_ORDER[a.reason] ?? 9));
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank || b.top - a.top || a.id.localeCompare(b.id));
}

function renderEvidence(alert, t, c, pad) {
  const lines = [];
  const ev = alert.evidence ?? {};
  const where = (e) => `${pad}${c.dim(`${e.file}:${e.line}`)}  ${clip(e.code, 90)}`;
  if (ev.entry?.length > 1) lines.push(`${pad}${c.dim(ev.entry.join(' → '))}`);
  for (const imp of ev.imports ?? []) lines.push(where(imp));
  for (const call of ev.calls ?? []) lines.push(where(call));
  if (ev.calls?.length) {
    const fns = [...new Set(ev.calls.map((call) => call.fn))].join(', ');
    lines.push(`${pad}${c.amber('└─')} ${alert.package.name} › ${fns}()  ${c.dim(t.vulnerableFunction)}`);
  } else if (ev.chain?.length > 1) {
    lines.push(`${pad}${c.amber('└─')} ${ev.chain.map((p) => `${p.name}@${p.version}`).join(' → ')}`);
  }
  return lines;
}

/**
 * @param {object} result   from analyze()
 * @param {object} options  { lang, color, width, showNoise, showAll }
 */
export function renderReport(result, { lang = 'en', color = false, width = 80, showNoise = false, showAll = false } = {}) {
  const t = messages[lang];
  const c = palette(color);
  const out = [];
  const inner = Math.max(40, Math.min(width, 110) - 4);
  const { stats, alerts, plan } = result;
  const real = alerts.filter((a) => a.verdict === 'real');
  const noise = alerts.filter((a) => a.verdict === 'noise');
  const push = (line = '') => out.push(line ? `  ${line}` : '');

  const sourceFiles = stats.files.prod + stats.files.tooling + stats.files.test;
  push();
  push(
    `${c.bold('NoiseGate')} ${c.dim(result.tool.version)}   ${result.project.name} ${c.dim(
      `· ${result.project.ecosystem} · ${t.packages(stats.packages)} · ${t.files(sourceFiles)}`,
    )}`,
  );
  push();

  if (!stats.alerts) push(c.bold(t.headlineClean));
  else if (!stats.real) push(c.bold(t.headlineQuiet(stats.alerts)));
  else push(c.amberBold(t.headline(stats.alerts, stats.real)));

  if (stats.alerts) {
    push();
    push(waveform(alerts, inner, c));
    push();
    const unreached = (stats.byReason['not-imported'] ?? 0) + (stats.byReason['not-called'] ?? 0);
    const fixed = plan.reduce((n, item) => n + item.fixes.length + item.includes.reduce((m, inc) => m + inc.fixes.length, 0), 0);
    const parts = [t.statDev(stats.byReason['dev-only'] ?? 0), t.statUnreached(unreached)];
    if (plan.length) parts.push(t.statSteps(plan.length, fixed));
    push(c.dim(parts.join('  ·  ')));
  }

  for (const warning of result.warnings) {
    push();
    push(c.amber(`! ${t.warning[warning.code] ?? warning.code}`));
  }

  // --- Plan ---------------------------------------------------------------
  if (plan.length) {
    push();
    push(c.bold(t.sectionPlan));
    plan.forEach((item, i) => {
      const fixedCount = item.fixes.length + item.includes.reduce((n, inc) => n + inc.fixes.length, 0);
      const noiseCount = item.alsoFixes.length + item.includes.reduce((n, inc) => n + inc.alsoFixes.length, 0);
      const bump = item.breaking ? c.amber(`${t.bump[item.bump]} · ${t.breaking}`) : c.dim(t.bump[item.bump]);
      const summary = [t.fixesReal(fixedCount), noiseCount ? t.alsoNoise(noiseCount) : null].filter(Boolean).join(', ');
      push(
        `${c.amberBold(String(i + 1).padStart(2))}  ${c.bold(item.package)} ${item.from} → ${c.bold(item.to)}   ${bump}   ${c.dim(summary)}`,
      );
      if (item.manifestPatch) {
        const file = item.patchFile ?? 'package.json';
        const lines = patchText(file, item.manifestPatch).split('\n');
        if (lines.length === 1) push(`    ${lines[0]}  ${c.dim(t.overrideHint(file))} ${item.command}`);
        else {
          push(`    ${c.dim(t.overrideIn(file))}`);
          for (const line of lines) push(`      ${line}`);
          push(`    ${c.dim(t.thenRun)} ${item.command}`);
        }
        push(
          `    ${c.dim(
            !item.blockers.length
              ? t.noInRangeUpdate
              : item.blockers.every((b) => b.range === '?')
                ? t.rangeUnknown([...new Set(item.blockers.map((b) => b.parent))].join(', '))
                : t.blockedBy([...new Set(item.blockers.map((b) => `${b.parent} (${b.range})`))].join(', ')),
          )}`,
        );
      } else {
        push(`    ${item.command}`);
      }
      if (item.alternative) push(`    ${c.dim(t.alternative(item.alternative.command, t.bump[item.alternative.bump]))}`);
      if (item.includes.length) {
        const list = item.includes.map((inc) => `${inc.package} ${inc.from} → ${inc.to ?? t.removed}`);
        push(`    ${c.dim(`${t.includes}: ${clip(list.join(', '), inner * 2)}`)}`);
      }
      if (item.remaining?.length) push(`    ${c.amber(`! ${t.remaining(item.remaining.length)}`)}`);
      else if (item.remaining) push(`    ${c.dim(`✓ ${t.verifiedClean}`)}`);
    });
  }

  if (result.unfixable.length) {
    push();
    push(c.bold(t.sectionUnfixable));
    for (const entry of result.unfixable) {
      push(`    ${entry.package}@${entry.version}  ${c.dim(t.alertsCount(entry.alerts.length))}`);
    }
  }

  // --- Real signals ---------------------------------------------------------
  if (real.length) {
    push();
    push(`${c.bold(t.sectionReal)} ${c.dim(`(${real.length})`)}`);
    for (const group of groupByPackage(real)) {
      const first = group.alerts[0];
      const reasons = [...new Set(group.alerts.map((a) => a.reason))].map((reason) => {
        const text = t.reason[reason];
        return typeof text === 'function' ? text(first.evidence?.via ?? '?') : text;
      });
      push();
      push(`${c.amberBold('●')} ${c.bold(group.id)}  ${c.dim(`${t.alertsCount(group.alerts.length)} · ${reasons.join(' · ')}`)}`);
      if (first.devInProd) push(`    ${c.dim(t.devInProd)}`);
      for (const line of renderEvidence(first, t, c, '    ')) push(line);
      const shown = showAll ? group.alerts : group.alerts.slice(0, 3);
      for (const alert of shown) {
        const sev = `${t.severity[alert.severity.label]} ${alert.severity.score.toFixed(1)}`.padEnd(14);
        const fix = alert.fixedIn ? '' : c.dim(` (${t.noFix})`);
        push(`    ${c.amber(sev)} ${alert.id}  ${c.dim(clip(alert.summary, Math.max(20, inner - 42)))}${fix}`);
        // A different call site than the group's first alert deserves its own lines.
        const calls = JSON.stringify(alert.evidence?.calls ?? []);
        if (alert !== first && alert.evidence?.calls?.length && calls !== JSON.stringify(first.evidence?.calls ?? [])) {
          for (const line of renderEvidence(alert, t, c, '      ')) push(line);
        }
      }
      if (group.alerts.length > shown.length) push(`    ${c.dim(t.more(group.alerts.length - shown.length))}`);
    }
  }

  // --- Noise ----------------------------------------------------------------
  if (noise.length) {
    push();
    push(`${c.bold(t.sectionNoise)} ${c.dim(`(${t.filtered(noise.length)})`)}`);
    for (const reason of ['dev-only', 'not-imported', 'not-called']) {
      const list = noise.filter((a) => a.reason === reason);
      if (!list.length) continue;
      const packages = [...new Set(list.map((a) => a.package.name))];
      push(`${c.dim(String(list.length).padStart(5))}  ${t.reason[reason]} ${c.dim(`(${names(packages)})`)}`);
      if (!showNoise) continue;
      for (const group of groupByPackage(list)) {
        const lead = group.alerts[0];
        const ev = lead.evidence ?? {};
        // Direct dependencies that would bring the package in, other than the package itself.
        const others = (ev.roots ?? []).filter((root) => root !== lead.package.name);
        const detail =
          reason === 'not-called'
            ? t.searched((ev.searched ?? []).join(', '))
            : !others.length
              ? ''
              : reason === 'dev-only'
                ? t.devRoots(names(others, 5))
                : lead.package.direct
                ? t.unusedRootsAlso(names(others, 5))
                : t.unusedRoots(names(others, 5));
        push(`         ${c.dim(`${group.id}  ${group.alerts.map((a) => a.id).join(' ')}`)}`);
        if (detail) push(`           ${c.faint(detail)}`);
      }
    }
    if (!showNoise) push(`       ${c.faint(t.noiseHint)}`);
  }

  push();
  return out.join('\n');
}

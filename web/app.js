// NoiseGate web interface. No build step, no dependencies.
// All data from the backend is inserted as text nodes, never as HTML.

import { dict, errorText } from './i18n.js';

/** The override fragment to paste: JSON members for package.json, YAML for pnpm-workspace.yaml (mirrors src/plan.js). */
function patchText(file, patch) {
  if (file.endsWith('.json')) {
    const json = (obj) =>
      Object.entries(obj)
        .map(([k, v]) => `${JSON.stringify(k)}: ${v && typeof v === 'object' ? `{ ${json(v)} }` : JSON.stringify(v)}`)
        .join(', ');
    return json(patch);
  }
  const lines = [];
  const walk = (obj, depth) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value && typeof value === 'object') {
        lines.push(`${'  '.repeat(depth)}${key}:`);
        walk(value, depth + 1);
      } else lines.push(`${'  '.repeat(depth)}${JSON.stringify(key)}: ${JSON.stringify(String(value))}`);
    }
  };
  walk(patch, 0);
  return lines.join('\n');
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'g', 'rect', 'line', 'text']);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const state = {
  lang: readLang(),
  config: null, // null until the backend answers; stays null when there is no backend
  run: null, // the analysis in progress
  report: null, // { label, sample, result } of the report on screen
};
const t = () => dict[state.lang];

function readLang() {
  try {
    const saved = localStorage.getItem('noisegate-lang');
    if (saved && Object.hasOwn(dict, saved)) return saved;
  } catch {
    // storage may be unavailable; fall through
  }
  return 'hu';
}

/** Tiny DOM builder. Strings become text nodes. */
function h(tag, attrs, ...children) {
  const el = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const main = document.getElementById('main');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pkgId = (alert) => `${alert.package.name}@${alert.package.version}`;

// ---------------------------------------------------------------------------
// The instrument: one spike per alert, a dashed threshold, and the gate
// ---------------------------------------------------------------------------

function createWaveform({ onPick } = {}) {
  const svg = h('svg', { class: 'wave-svg', role: 'img' });
  const bars = h('g');
  const base = h('line', { class: 'wave-base' });
  const threshold = h('line', { class: 'wave-threshold' });
  const thresholdLabel = h('text', { class: 'wave-threshold-label', 'text-anchor': 'end' });
  const sweep = h('line', { class: 'wave-sweep' });
  svg.append(base, bars, threshold, thresholdLabel, sweep);
  const tip = h('div', { class: 'wave-tip', hidden: true });
  const root = h('div', { class: 'wave' }, svg, tip);

  let alerts = [];
  let cells = [];
  let step = 0;

  function build() {
    const width = Math.max(svg.clientWidth, 120);
    const height = svg.clientHeight || 200;
    const baseY = height - 6;
    const usable = baseY - 12;
    const thresholdY = baseY - usable * 0.24;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    root.style.setProperty('--wave-width', `${width}px`);
    for (const [line, y] of [[base, baseY], [threshold, thresholdY]]) {
      line.setAttribute('x1', 0);
      line.setAttribute('x2', width);
      line.setAttribute('y1', y);
      line.setAttribute('y2', y);
    }
    thresholdLabel.setAttribute('x', width);
    thresholdLabel.setAttribute('y', thresholdY - 8);
    thresholdLabel.textContent = t().threshold;
    sweep.setAttribute('y1', 12);
    sweep.setAttribute('y2', baseY);

    bars.replaceChildren();
    cells = [];
    const n = alerts.length;
    if (!n) return;
    // Wide screens: one spike per alert. Too many alerts for the width: neighbours share a spike.
    const count = n * 3 <= width ? n : Math.floor(width / 3);
    step = Math.min(18, width / count);
    const barWidth = Math.max(1.5, step * 0.56);
    for (let i = 0; i < count; i++) {
      const members = alerts.slice(Math.floor((i * n) / count), Math.floor(((i + 1) * n) / count));
      if (!members.length) continue;
      const judged = members[0].verdict !== undefined;
      const real = judged ? members.some((a) => a.verdict === 'real') : null;
      const pool = real ? members.filter((a) => a.verdict === 'real') : members;
      const score = Math.max(...pool.map((a) => a.score));
      const barHeight = usable * (0.34 + 0.66 * (score / 10));
      const el = h('rect', {
        class: `bar${real === true ? ' real' : real === false ? ' noise' : ''}`,
        x: (i * step + (step - barWidth) / 2).toFixed(2),
        y: (baseY - barHeight).toFixed(2),
        width: barWidth.toFixed(2),
        height: barHeight.toFixed(2),
        rx: Math.min(barWidth / 2, 2).toFixed(2),
      });
      el.style.setProperty('--gate', ((usable * 0.1) / barHeight).toFixed(3));
      el.style.setProperty('--delay', `${Math.round((i / count) * 700)}ms`);
      bars.append(el);
      cells.push({ members, score, real, index: i });
    }
  }

  function showTip(event) {
    if (!cells.length || !step) return;
    const box = svg.getBoundingClientRect();
    const x = event.clientX - box.left;
    const cell = cells.find((c) => c.index === Math.floor(x / step));
    if (!cell) return hideTip();
    const first = cell.members[0];
    const title =
      cell.members.length === 1
        ? first.key.slice(0, first.key.lastIndexOf(':'))
        : `${t().bucket(cell.members.length)}: ${[...new Set(cell.members.map((a) => a.package))].slice(0, 3).join(', ')}`;
    const detail = [
      cell.members.length === 1 ? first.key.slice(first.key.lastIndexOf(':') + 1) : null,
      `${cell.score.toFixed(1)} ${t().severity[cell.members.length === 1 ? first.label : 'none'] ?? ''}`.trim(),
      cell.real === null ? null : cell.real ? t().verdictReal : t().verdictNoise,
    ].filter(Boolean);
    tip.replaceChildren(h('strong', null, title), h('span', null, detail.join(', ')));
    tip.classList.toggle('is-real', cell.real === true);
    tip.hidden = false;
    tip.style.left = `${Math.min(Math.max(x, 110), box.width - 110)}px`;
    return cell;
  }
  const hideTip = () => {
    tip.hidden = true;
  };

  svg.addEventListener('pointermove', showTip);
  svg.addEventListener('pointerleave', hideTip);
  svg.addEventListener('click', (event) => {
    const cell = showTip(event);
    if (cell && cell.real !== null && onPick) onPick(cell);
  });

  let lastWidth = 0;
  new ResizeObserver(() => {
    if (svg.clientWidth === lastWidth) return;
    lastWidth = svg.clientWidth;
    root.classList.add('no-motion');
    build();
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('no-motion')));
  }).observe(svg);

  const setMode = (mode, on) => root.classList.toggle(`is-${mode}`, on);
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  return {
    el: root,
    get riseMs() {
      return reducedMotion.matches ? 0 : 1200;
    },
    describe(label) {
      svg.setAttribute('aria-label', label);
    },
    /** The sweep line: something is being measured, nothing to show yet. */
    scanning(on) {
      setMode('sweep', on);
    },
    /** Raise one spike per alert, all the same colour: the unfiltered signal. */
    async show(list) {
      alerts = list;
      setMode('sweep', false);
      setMode('gated', false);
      setMode('live', false);
      build();
      await nextFrame();
      setMode('live', true);
    },
    /** Close the gate: noise drops under the threshold, real signals stay and light up. */
    gate(list) {
      alerts = list;
      const verdictByKey = new Map(list.map((a) => [a.key, a.verdict]));
      for (const [i, cell] of cells.entries()) {
        for (const member of cell.members) member.verdict = verdictByKey.get(member.key);
        cell.real = cell.members.some((a) => a.verdict === 'real');
        bars.children[i]?.classList.add(cell.real ? 'real' : 'noise');
      }
      setMode('gated', true);
    },
    /** Final state at once, for re-renders without the show. */
    settle(list) {
      alerts = list;
      root.classList.add('no-motion');
      build();
      setMode('live', true);
      setMode('gated', true);
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('no-motion')));
    },
  };
}

/** What the waveform needs from a full alert. */
const toSpike = (alert) => ({
  key: alert.key,
  package: alert.package.name,
  score: alert.severity.score,
  label: alert.severity.label,
  verdict: alert.verdict,
});

// ---------------------------------------------------------------------------
// Chrome: header, footer
// ---------------------------------------------------------------------------

function renderChrome() {
  document.documentElement.lang = state.lang;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t()[el.dataset.t];
  const langGroup = document.getElementById('lang');
  langGroup.setAttribute('aria-label', t().langLabel);
  for (const button of langGroup.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === state.lang));
  }

  const account = document.getElementById('account');
  account.replaceChildren();
  const config = state.config;
  if (config?.auth?.enabled) {
    if (config.user) {
      account.append(
        ...[
          config.user.avatar ? h('img', { class: 'avatar', src: config.user.avatar, alt: '', width: 24, height: 24 }) : null,
          h('span', { class: 'account-name' }, config.user.login),
          config.auth.installUrl ? h('a', { href: config.auth.installUrl, rel: 'noopener' }, t().installApp) : null,
          h('button', { type: 'button', class: 'link', onclick: signOut }, t().signOut),
        ].filter(Boolean),
      );
    } else {
      account.append(h('a', { href: 'auth/login' }, t().signIn));
    }
  }

  document.getElementById('foot').replaceChildren(
    h(
      'p',
      null,
      `${t().footer} `,
      h('a', { href: 'https://osv.dev', rel: 'noopener noreferrer', target: '_blank' }, 'OSV.dev'),
      config?.version ? h('span', { class: 'foot-version' }, `NoiseGate ${config.version}`) : null,
    ),
  );
}

async function signOut() {
  await fetch('auth/logout', { method: 'POST' }).catch(() => {});
  await loadConfig();
  renderChrome();
}

async function loadConfig() {
  try {
    const res = await fetch('api/config', { headers: { accept: 'application/json' } });
    state.config = res.ok ? await res.json() : null;
  } catch {
    state.config = null;
  }
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

function renderHome({ error = null, value = '' } = {}) {
  state.report = null;
  document.title = 'NoiseGate';
  const online = state.config !== null;
  const wave = createWaveform({ onPick: () => navigate({ sample: true }) });
  const input = h('input', {
    id: 'repo',
    name: 'repo',
    type: 'text',
    inputmode: 'url',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    placeholder: t().repoPlaceholder,
    value,
    disabled: !online,
    'aria-describedby': 'ask-message',
  });
  const message = h('p', { id: 'ask-message', class: `ask-message${error ? ' is-error' : ''}`, role: error ? 'alert' : null });
  if (error) message.textContent = error;
  else if (!online) message.textContent = t().offline;

  const form = h(
    'form',
    {
      class: 'ask',
      novalidate: true,
      onsubmit: (event) => {
        event.preventDefault();
        const url = input.value.trim();
        if (!url) return input.focus();
        navigate({ repo: url });
      },
    },
    h('label', { for: 'repo' }, t().repoLabel),
    h('div', { class: 'ask-row' }, input, h('button', { type: 'submit', class: 'primary', disabled: !online }, t().analyze)),
    message,
    h('p', { class: 'ask-alt' }, h('button', { type: 'button', class: 'link', onclick: () => navigate({ sample: true }) }, t().openSample)),
  );

  const question = (title, text) => h('div', { class: 'question' }, h('h3', null, title), h('p', null, text));

  const caption = h('figcaption', { class: 'legend' });
  const figure = h('figure', null, wave.el, caption);

  main.replaceChildren(
    h('section', { class: 'intro' }, h('h1', null, t().homeTitle), h('p', { class: 'lede' }, t().homeLede), form),
    h('section', { class: 'instrument home-instrument' }, figure),
    h(
      'section',
      { class: 'questions' },
      h('h2', null, t().questionsTitle),
      h('div', { class: 'question-grid' }, question(t().q1, t().q1a), question(t().q2, t().q2a), question(t().q3, t().q3a)),
    ),
    h(
      'section',
      { class: 'local' },
      h('p', null, t().privacy),
      h('h3', null, t().localTitle),
      h('p', null, t().localText),
      commandBox('npx noisegate ./projekt'),
    ),
  );
  if (error) input.focus();

  // The instrument on the home page shows the sample project's real result:
  // every alert as a spike, then the gate closing. It plays once per visit.
  const replay = !state.homePlayed;
  loadSample().then(async (sample) => {
    if (!sample || !wave.el.isConnected) return;
    const spikes = sample.alerts.map(toSpike);
    wave.describe(t().waveLabel(sample.stats.alerts, sample.stats.real));
    caption.replaceChildren(
      t().homeCaption(sample.stats.alerts, sample.stats.real),
      h('span', { class: 'legend-real' }, t().legendReal),
      h('span', { class: 'legend-noise' }, t().legendNoise),
    );
    if (!replay || reducedMotion.matches) {
      wave.settle(spikes);
    } else {
      state.homePlayed = true;
      await wave.show(spikes.map(({ verdict, ...spike }) => spike));
      await wait(wave.riseMs + 400);
      if (!wave.el.isConnected) return;
      wave.gate(spikes);
    }
    figure.classList.add('is-gated');
  });
}

let samplePromise = null;
/** The saved sample result, fetched once. Resolves to null when it cannot be loaded. */
function loadSample() {
  samplePromise ??= fetch('sample.json')
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  return samplePromise;
}

function commandBox(text) {
  const button = h('button', { type: 'button', class: 'copy' }, t().copy);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = t().copied;
      setTimeout(() => (button.textContent = t().copy), 1600);
    } catch {
      // Clipboard blocked: the text is selectable, so nothing is lost.
    }
  });
  return h('div', { class: 'cmd' }, h('code', null, text), button);
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function mountReport(label, { sample = false } = {}) {
  const wave = createWaveform({
    onPick: (cell) => {
      const target = cell.real
        ? document.getElementById(`signal-${cssId(cell.members.find((a) => a.verdict === 'real').key)}`)
        : document.getElementById('noise');
      if (!target) return;
      target.open = true;
      target.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center' });
    },
  });
  const source = h('p', { class: 'source' }, h('span', { class: 'mono' }, label), sample ? h('span', { class: 'badge' }, t().sampleBadge) : null);
  const all = h('span', { class: 'headline-all' }, t().analyzing(label));
  const real = h('span', { class: 'headline-real' });
  const headline = h('h1', { class: 'headline' }, all, real);
  const stage = h('p', { class: 'stage', role: 'status' });
  const legend = h(
    'p',
    { class: 'legend' },
    h('span', { class: 'legend-real' }, t().legendReal),
    h('span', { class: 'legend-noise' }, t().legendNoise),
  );
  const below = h('div', { class: 'below' });
  const body = h('div', { class: 'report-body' });
  const summary = h(
    'section',
    { class: 'summary is-running' },
    h('div', { class: 'summary-top' }, source, h('button', { type: 'button', class: 'link', onclick: () => navigate({}) }, t().cancel)),
    headline,
    h('div', { class: 'instrument' }, wave.el, legend),
    stage,
    below,
  );
  main.replaceChildren(summary, body);
  return { wave, source, all, real, stage, below, body, summary, cancel: summary.querySelector('.summary-top button') };
}

const cssId = (key) => key.replace(/[^A-Za-z0-9_-]/g, '_');

/** Fill a mounted report with the final result. */
function fillReport(view, result) {
  const { stats, plan } = result;
  const s = t();
  view.summary.classList.remove('is-running');
  view.summary.classList.add('is-gated');
  view.cancel.textContent = s.newAnalysis;
  view.stage.remove();

  const files = stats.files.prod + stats.files.tooling + stats.files.test;
  const src = result.project.source ?? {};
  const name = src.type === 'github' ? `${src.label}${src.subdir ? `/${src.subdir}` : ''}` : result.project.name;
  const nameEl =
    src.type === 'github'
      ? h('a', { class: 'mono', href: `${src.url}${src.commit ? `/tree/${src.commit}${src.subdir ? `/${src.subdir}` : ''}` : ''}`, rel: 'noopener noreferrer', target: '_blank' }, name)
      : h('span', { class: 'mono' }, name);
  view.source.replaceChildren(
    ...[
      nameEl,
      src.commit ? h('span', { class: 'mono source-commit' }, src.commit.slice(0, 7)) : null,
      state.report?.sample ? h('span', { class: 'badge' }, s.sampleBadge) : null,
      h('span', { class: 'source-meta' }, s.sourceMeta(stats.packages, files)),
    ].filter(Boolean),
  );

  if (!stats.alerts) {
    view.all.textContent = s.clean;
    view.real.textContent = '';
    view.summary.classList.add('is-clean');
  } else {
    view.all.textContent = s.alertsSentence(stats.alerts);
    view.real.textContent = stats.real ? s.realSentence(stats.real) : s.noneReal;
    view.summary.classList.toggle('is-quiet', !stats.real);
  }
  view.wave.describe(s.waveLabel(stats.alerts, stats.real));
  document.title = `${name} (${stats.real}/${stats.alerts}) | NoiseGate`;

  // Three readouts
  view.below.replaceChildren();
  if (stats.alerts) {
    const fixed = plan.reduce((n, item) => n + item.fixes.length + item.includes.reduce((m, inc) => m + inc.fixes.length, 0), 0);
    const readout = (value, label) => h('div', { class: 'readout' }, h('strong', null, String(value)), h('span', null, label));
    view.below.append(
      h(
        'div',
        { class: 'readouts' },
        readout(stats.byReason['dev-only'] ?? 0, s.statDev),
        readout((stats.byReason['not-imported'] ?? 0) + (stats.byReason['not-called'] ?? 0), s.statUnreached),
        plan.length ? readout(plan.length, fixed >= stats.real ? s.statPlanAll(stats.real) : s.statPlanSome(fixed, stats.real)) : null,
      ),
    );
  } else {
    view.below.append(h('p', { class: 'lede' }, s.cleanText));
  }
  const notes = result.warnings.map((w) => s.warning[w.code] ?? w.code);
  if (src.otherLockfiles?.length) notes.push(s.otherLockfiles(src.otherLockfiles.length));
  for (const note of notes) view.below.append(h('p', { class: 'note' }, note));

  view.body.replaceChildren(
    ...[renderPlan(result), renderUnfixable(result), renderSignals(result), renderNoise(result)].filter(Boolean),
  );
}

// --- Section 2: plan -------------------------------------------------------

function renderPlan(result) {
  const s = t();
  if (!result.plan.length) return null;
  const steps = result.plan.map((item) => {
    const fixed = item.fixes.length + item.includes.reduce((n, inc) => n + inc.fixes.length, 0);
    const noise = item.alsoFixes.length + item.includes.reduce((n, inc) => n + inc.alsoFixes.length, 0);
    const children = [
      h(
        'div',
        { class: 'step-head' },
        h('span', { class: 'step-pkg mono' }, item.package),
        h('span', { class: 'step-ver mono' }, `${item.from} → ${item.to}`),
        h('span', { class: `tag tag-${item.bump}`, title: s.bumpHint[item.bump] }, s.bump[item.bump]),
        item.breaking && item.bump !== 'major' ? h('span', { class: 'tag tag-major' }, s.breaking) : null,
        h('span', { class: 'step-gain' }, `${s.fixes(fixed)}${noise ? ` ${s.alsoNoise(noise)}` : ''}`),
      ),
    ];
    if (item.manifestPatch) {
      const file = item.patchFile ?? 'package.json';
      children.push(
        h('p', { class: 'step-note' }, s.overrideLead(file)),
        commandBox(patchText(file, item.manifestPatch)),
        commandBox(item.command),
        // Two installed versions of one parent can pin the same range: say it once.
        h(
          'p',
          { class: 'step-note' },
          !item.blockers.length
            ? s.noInRangeUpdate
            : item.blockers.every((b) => b.range === '?')
              ? s.rangeUnknown([...new Set(item.blockers.map((b) => b.parent))].join(', '))
              : s.overrideReason([...new Set(item.blockers.map((b) => `${b.parent}: ${b.range}`))].join(', ')),
        ),
      );
    } else {
      children.push(commandBox(item.command));
    }
    if (item.alternative) children.push(h('p', { class: 'step-note' }, s.alternative), commandBox(item.alternative.command));
    if (item.includes.length) {
      children.push(
        h(
          'p',
          { class: 'step-note' },
          `${s.includes} `,
          item.includes.map((inc, i) => [i ? ', ' : '', h('span', { class: 'mono' }, `${inc.package} ${inc.to ?? s.removedDep}`)]),
        ),
      );
    }
    if (item.remaining) {
      children.push(
        h('p', { class: `step-check${item.remaining.length ? ' is-open' : ''}` }, item.remaining.length ? s.remaining(item.remaining.length) : s.verifiedClean),
      );
    }
    return h('li', { class: 'step' }, children);
  });
  return h('section', { class: 'block', id: 'plan' }, h('h2', null, s.planTitle), h('p', { class: 'block-intro' }, s.planIntro), h('ol', { class: 'steps' }, steps));
}

function renderUnfixable(result) {
  const s = t();
  if (!result.unfixable.length) return null;
  return h(
    'section',
    { class: 'block' },
    h('h2', null, s.unfixableTitle),
    h('p', { class: 'block-intro' }, s.unfixableIntro),
    h('ul', { class: 'plain' }, result.unfixable.map((u) => h('li', null, h('span', { class: 'mono' }, `${u.package}@${u.version}`), ` ${s.alertsCount(u.alerts.length)}`))),
  );
}

// --- Section 3: real signals -------------------------------------------------

const REASON_RANK = { malware: 0, called: 1, imported: 2, transitive: 3, 'no-source': 4 };

function groupAlerts(alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const id = pkgId(alert);
    if (!groups.has(id)) groups.set(id, { id, alerts: [] });
    groups.get(id).alerts.push(alert);
  }
  for (const group of groups.values()) {
    group.alerts.sort((a, b) => (REASON_RANK[a.reason] ?? 9) - (REASON_RANK[b.reason] ?? 9) || b.severity.score - a.severity.score);
    group.rank = REASON_RANK[group.alerts[0].reason] ?? 9;
    group.top = group.alerts.reduce((best, a) => (a.severity.score > best.severity.score ? a : best));
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank || b.top.severity.score - a.top.severity.score || a.id.localeCompare(b.id));
}

function reasonText(alert) {
  const text = t().reason[alert.reason];
  return typeof text === 'function' ? text(alert.evidence?.via ?? '') : text;
}

function severityEl(severity) {
  return h('span', { class: `sev sev-${severity.label}` }, h('strong', null, severity.score.toFixed(1)), ` ${t().severity[severity.label] ?? ''}`);
}

/** The route from the project's own code to the vulnerable code, as a list of stops. */
function renderPath(alert) {
  const s = t();
  const ev = alert.evidence ?? {};
  const stops = [];
  const stop = (kind, title, { code = null, note = null } = {}) =>
    stops.push(
      h(
        'li',
        { class: `stop is-${kind}` },
        h('span', { class: 'stop-title mono' }, title),
        note ? h('span', { class: 'stop-note' }, note) : null,
        code ? h('code', { class: 'stop-code' }, code) : null,
      ),
    );

  const lines = [...(ev.imports ?? []).slice(0, 1), ...(ev.calls ?? []).slice(0, 3)];
  const entry = (ev.entry ?? []).slice(0, -1);
  entry.forEach((file, i) => stop('file', file, { note: i === 0 ? s.entryPoint : null }));
  for (const line of lines) stop('code', `${line.file}:${line.line}`, { code: line.code });

  if (alert.reason === 'called') {
    const fns = [...new Set((ev.calls ?? []).map((c) => c.fn))];
    stop('target', `${alert.package.name} › ${fns.map((f) => `${f}()`).join(', ')}`, { note: s.vulnerableFunction });
  } else {
    const chain = ev.chain?.length ? ev.chain : [alert.package];
    chain.forEach((p, i) => {
      const last = i === chain.length - 1;
      stop(last ? 'target' : 'pkg', `${p.name}@${p.version}`, { note: last ? s.vulnerablePackage : null });
    });
  }

  const note = { imported: s.noteImported, transitive: s.noteTransitive, malware: s.noteMalware, 'no-source': s.noteNoSource }[alert.reason];
  const extra = (ev.imports ?? []).slice(1);
  return h(
    'div',
    { class: 'path' },
    h('h3', null, s.pathTitle),
    h('ol', { class: 'stops' }, stops),
    extra.length ? h('p', { class: 'path-note mono' }, extra.map((e) => `${e.file}:${e.line}`).join(', ')) : null,
    note ? h('p', { class: 'path-note' }, note) : null,
    alert.devInProd ? h('p', { class: 'path-note' }, s.devInProd) : null,
  );
}

function renderAdvisory(alert, showReason) {
  const s = t();
  return h(
    'li',
    { class: 'adv' },
    severityEl(alert.severity),
    h(
      'div',
      { class: 'adv-main' },
      h('a', { class: 'mono', href: alert.url, rel: 'noopener noreferrer', target: '_blank' }, alert.id),
      h('span', { class: 'adv-summary' }, alert.summary),
      h(
        'span',
        { class: 'adv-meta' },
        h('span', null, alert.fixedIn ? s.fixedIn(alert.fixedIn) : s.noFix),
        showReason ? h('span', null, s.reasonShort[alert.reason] ?? alert.reason) : null,
        alert.functionsSource && alert.reason === 'called' ? h('span', null, s.functionsFrom[alert.functionsSource]) : null,
      ),
    ),
  );
}

function renderSignals(result) {
  const s = t();
  const real = result.alerts.filter((a) => a.verdict === 'real');
  if (!real.length) return null;
  const rows = groupAlerts(real).map((group, index) => {
    const lead = group.alerts[0];
    const reasons = new Set(group.alerts.map((a) => a.reason));
    const details = h(
      'details',
      { class: 'signal', id: `signal-${cssId(lead.key)}`, open: index === 0 },
      h(
        'summary',
        null,
        h('span', { class: 'signal-name mono' }, group.id),
        h('span', { class: 'signal-reason' }, reasonText(lead)),
        h('span', { class: 'signal-count' }, s.alertsCount(group.alerts.length)),
        severityEl(group.top.severity),
      ),
      h('div', { class: 'signal-body' }, renderPath(lead), h('ul', { class: 'advs' }, group.alerts.map((a) => renderAdvisory(a, reasons.size > 1)))),
    );
    // A spike can point at any alert of the group, not just the first.
    for (const alert of group.alerts.slice(1)) details.append(h('span', { id: `signal-${cssId(alert.key)}`, class: 'anchor' }));
    return details;
  });
  return h('section', { class: 'block', id: 'signals' }, h('h2', null, s.realTitle), h('p', { class: 'block-intro' }, s.realIntro), h('div', { class: 'signals' }, rows));
}

// --- Section 4: noise --------------------------------------------------------

function renderNoise(result) {
  const s = t();
  const noise = result.alerts.filter((a) => a.verdict === 'noise');
  if (!noise.length) return null;
  const dev = noise.filter((a) => a.reason === 'dev-only');
  const unreached = noise.filter((a) => a.reason !== 'dev-only');

  const devBlock = dev.length
    ? h(
        'div',
        { class: 'noise-group' },
        h('h3', null, s.devTitle(dev.length)),
        h('p', null, s.devText),
        h(
          'ul',
          { class: 'chips' },
          groupAlerts(dev).map((g) => h('li', { class: 'mono' }, g.id, g.alerts.length > 1 ? h('span', { class: 'chip-count' }, `×${g.alerts.length}`) : null)),
        ),
      )
    : null;

  const unreachedBlock = unreached.length
    ? h(
        'div',
        { class: 'noise-group' },
        h('h3', null, s.unreachedTitle(unreached.length)),
        h('p', null, s.unreachedText),
        h(
          'ul',
          { class: 'unreached' },
          groupAlerts(unreached).flatMap((g) => {
            // One row per distinct explanation within the package.
            const byWhy = new Map();
            for (const alert of g.alerts) {
              const roots = (alert.evidence?.roots ?? []).filter((r) => r !== alert.package.name);
              const why =
                alert.reason === 'not-called'
                  ? s.notCalled(alert.evidence?.searched ?? [])
                  : !roots.length
                    ? s.notImported
                    : alert.package.direct
                      ? s.notImportedAlso(roots)
                      : s.notImportedVia(roots);
              if (!byWhy.has(why)) byWhy.set(why, []);
              byWhy.get(why).push(alert);
            }
            return [...byWhy].map(([why, list]) =>
              h(
                'li',
                null,
                h('span', { class: 'mono unreached-name' }, g.id),
                h('span', { class: 'unreached-why' }, why),
                h(
                  'span',
                  { class: 'unreached-ids' },
                  list.map((a) => h('a', { class: 'mono', href: a.url, rel: 'noopener noreferrer', target: '_blank' }, a.id)),
                ),
              ),
            );
          }),
        ),
      )
    : null;

  return h(
    'section',
    { class: 'block' },
    h(
      'details',
      { class: 'noise', id: 'noise' },
      h('summary', null, h('h2', null, s.noiseTitle(noise.length))),
      h('p', { class: 'block-intro' }, s.noiseIntro),
      devBlock,
      unreachedBlock,
      h('p', { class: 'caveat' }, s.caveat),
    ),
  );
}

// ---------------------------------------------------------------------------
// Running an analysis
// ---------------------------------------------------------------------------

async function streamAnalysis(url, onEvent, signal) {
  let res;
  try {
    res = await fetch('api/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw { code: 'NETWORK' };
  }
  if (!res.ok || !res.headers.get('content-type')?.includes('ndjson')) {
    const body = await res.json().catch(() => null);
    throw body?.error ?? { code: 'INTERNAL' };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type === 'result' || message.type === 'error') finished = true;
        onEvent(message);
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw { code: 'NETWORK' };
  }
  if (!finished) throw { code: 'NETWORK' };
}

/** The sample runs through the same choreography as a live analysis, from a saved result. */
async function streamSample(onEvent) {
  const result = await loadSample();
  if (!result) throw { code: 'INTERNAL' };
  const pause = reducedMotion.matches ? 0 : 420;
  onEvent({ type: 'progress', stage: 'sample' });
  await wait(pause);
  onEvent({ type: 'progress', stage: 'parsed', packages: result.stats.packages });
  await wait(pause);
  onEvent({ type: 'progress', stage: 'alerts', alerts: result.alerts.map(toSpike).map(({ verdict, ...spike }) => spike) });
  await wait(pause * 3);
  onEvent({ type: 'progress', stage: 'scanned', files: result.stats.files.prod + result.stats.files.tooling + result.stats.files.test });
  await wait(pause);
  onEvent({ type: 'result', result });
}

async function startRun({ repo = null, sample = false }) {
  state.run?.controller.abort();
  const run = { controller: new AbortController() };
  state.run = run;
  const current = () => state.run === run;

  let label = 'vulnerable-app';
  if (repo) {
    const match = /github\.com[/:]([^/\s]+\/[^/\s#?]+)/i.exec(repo) ?? /^([\w.-]+\/[\w.-]+)$/.exec(repo);
    label = match ? match[1].replace(/\.git$/, '') : repo;
  }
  state.report = { label, sample, result: null };
  const view = mountReport(label, { sample });
  view.wave.scanning(true);
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);

  let shownAt = null;
  let outcome = null;
  const showSpikes = (spikes) => {
    shownAt = performance.now();
    view.all.textContent = t().alertsSentence(spikes.length);
    return view.wave.show(spikes);
  };
  const onEvent = (message) => {
    if (!current()) return;
    if (message.type === 'progress') {
      const text = t().stage[message.stage];
      if (text) view.stage.textContent = typeof text === 'function' ? text(message) : text;
      if (message.stage === 'alerts' && message.alerts.length) showSpikes(message.alerts);
    } else {
      outcome = message;
    }
  };

  try {
    if (sample) await streamSample(onEvent);
    else await streamAnalysis(repo, onEvent, run.controller.signal);
  } catch (err) {
    if (err?.name === 'AbortError' || !current()) return;
    outcome = { type: 'error', error: err?.code ? err : { code: 'INTERNAL' } };
  }
  if (!current()) return;

  if (!outcome || outcome.type === 'error') {
    state.run = null;
    history.replaceState(null, '', location.pathname);
    renderHome({ error: errorText(t(), outcome?.error), value: repo ?? '' });
    return;
  }

  const { result } = outcome;
  state.report.result = result;
  const spikes = result.alerts.map(toSpike);
  if (shownAt === null && spikes.length) await showSpikes(spikes.map(({ verdict, ...spike }) => spike));
  // Let the unfiltered signal stand for a moment before the gate closes.
  const hold = reducedMotion.matches ? 0 : Math.max(0, view.wave.riseMs + 500 - (performance.now() - (shownAt ?? 0)));
  await wait(hold);
  if (!current()) return;
  view.wave.scanning(false);
  view.wave.gate(spikes);
  fillReport(view, result);
  state.run = null;
}

/** Re-render the report on screen without the show (language switch). */
function redrawReport() {
  const { label, sample, result } = state.report;
  const view = mountReport(label, { sample });
  view.wave.settle(result.alerts.map(toSpike));
  fillReport(view, result);
}

// ---------------------------------------------------------------------------
// Routing: ?repo=<url> or ?sample
// ---------------------------------------------------------------------------

function navigate({ repo = null, sample = false }) {
  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (sample) params.set('sample', '1');
  const query = params.toString();
  history.pushState(null, '', query ? `?${query}` : location.pathname);
  route();
}

function route() {
  const params = new URLSearchParams(location.search);
  const repo = params.get('repo');
  if (params.has('sample')) return startRun({ sample: true });
  if (repo && state.config) return startRun({ repo });
  state.run?.controller.abort();
  state.run = null;
  const failed = params.get('signin') === 'failed';
  if (failed) history.replaceState(null, '', location.pathname);
  renderHome({ value: repo ?? '', error: failed ? t().signInFailed : null });
}

document.getElementById('lang').addEventListener('click', (event) => {
  const lang = event.target.closest('button')?.dataset.lang;
  if (!lang || lang === state.lang) return;
  state.lang = lang;
  try {
    localStorage.setItem('noisegate-lang', lang);
  } catch {
    // not remembered, still switched
  }
  renderChrome();
  if (state.run) return; // texts of a running analysis follow with the next event
  if (state.report?.result) redrawReport();
  else renderHome({ value: document.getElementById('repo')?.value ?? '' });
});

window.addEventListener('popstate', route);

renderChrome();
await loadConfig();
renderChrome();
route();

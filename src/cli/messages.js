/**
 * Texts of the command line interface. The engine itself returns codes, never prose.
 */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export const messages = {
  hu: {
    usage: `NoiseGate - kiszűri a sérülékenység-riasztások zaját, és megmondja, mit javíts először.

Használat:
  noisegate [célpont] [kapcsolók]
  noisegate serve [--port 8787] [--host 127.0.0.1]

Célpont:
  projektmappa (alapértelmezés: az aktuális mappa), egy lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock) útvonala,
  vagy egy GitHub-repó címe (https://github.com/tulaj/repo)

Kapcsolók:
  --json           gépileg olvasható eredmény a szabványos kimenetre
  --noise          a kiszűrt riasztások listázása is
  --all            minden riasztás kiírása (alapból csomagonként a 3 legsúlyosabb)
  --lang hu|en     a kimenet nyelve
  --no-registry    ne kérdezze le az npm registryt (a terv nem lesz összevonva)
  --no-color       színek nélkül
  --exit-zero      mindig 0 kilépési kód (alapból 1, ha van valódi riasztás)
  -v, --version    verziószám
  -h, --help       ez a súgó

Mappa elemzésekor a kód nem hagyja el a gépet: az OSV-nek csak csomagnév és verzió megy.`,
    packages: (n) => `${n} csomag`,
    files: (n) => `${n} forrásfájl`,
    headline: (alerts, real) => `${alerts} riasztás. ${real} valódi veszély.`,
    headlineQuiet: (alerts) => `${alerts} riasztás. Egyik sem valódi veszély.`,
    headlineClean: 'Nincs ismert sérülékenység.',
    statDev: (n) => `${n} csak fejlesztői eszközben`,
    statUnreached: (n) => `${n} nem éri el a kód`,
    statSteps: (steps, real) => `${steps} lépés megold ${real} valódit`,
    sectionPlan: 'TEENDŐK',
    sectionReal: 'VALÓDI JELEK',
    sectionNoise: 'ZAJ',
    sectionUnfixable: 'NINCS ELÉRHETŐ JAVÍTÁS',
    bump: { patch: 'patch', minor: 'minor', major: 'major' },
    breaking: 'törő változás lehet',
    fixesReal: (n) => `megold ${n} valódi riasztást`,
    alsoNoise: (n) => `+${n} kiszűrt`,
    includes: 'ezzel együtt frissül',
    removed: 'kikerül',
    overrideHint: (file) => `a ${file} fájlba, majd:`,
    overrideIn: (file) => `add a ${file} fájlhoz:`,
    thenRun: 'majd:',
    rangeUnknown: (list) => `a lockfile nem tárolja, milyen tartományt kér a szülő (${list}), ezért rögzítjük`,
    noInRangeUpdate: 'a Yarn 1-nek nincs megbízható parancsa egy közvetett függőség frissítésére, ezért rögzítjük',
    blockedBy: (list) => `a szülő rögzíti a régi verziót: ${list}`,
    alternative: (cmd, bump) => `vagy: ${cmd}  (${bump})`,
    verifiedClean: 'a célverzióban nincs ismert sérülékenység',
    remaining: (n) => `a célverzióban ${n} ismert riasztás marad`,
    alertsCount: (n) => `${n} riasztás`,
    more: (n) => `+${n} további (--all)`,
    severity: { critical: 'KRITIKUS', high: 'MAGAS', moderate: 'KÖZEPES', low: 'ALACSONY', unknown: 'ISMERETLEN', none: '-' },
    reason: {
      called: 'a kód meghívja a sérülékeny függvényt',
      imported: 'a kód betölti a csomagot',
      transitive: (via) => `a kód által használt ${via} húzza be`,
      malware: 'kártékony csomag: telepítéskor is veszélyes',
      'no-source': 'nincs forráskód, amiből kizárható lenne',
      'dev-only': 'csak fejlesztői eszközben',
      'not-imported': 'a kód nem tölti be',
      'not-called': 'a sérülékeny függvényt a kód nem hívja',
    },
    vulnerableFunction: 'sérülékeny függvény',
    devInProd: 'devDependencies-ben van, de az éles kód importálja',
    noFix: 'nincs javított verzió',
    noiseHint: 'Részletek: --noise',
    filtered: (n) => `${n} kiszűrve`,
    unusedRoots: (list) => `ezeken át érhető el, de egyiket sem használja a kód: ${list}`,
    unusedRootsAlso: (list) => `azokat sem használja a kód, amelyek behúznák: ${list}`,
    devRoots: (list) => `fejlesztői eszköz húzza be: ${list}`,
    searched: (list) => `keresett függvények: ${list}`,
    warning: {
      NO_SOURCE: 'Nem találtunk elemezhető forráskódot, ezért a 2. szűrő (elérhetőség) nem futott.',
      TRUNCATED: 'A projekt túl nagy: a forrásfájloknak csak egy részét olvastuk be, az eredmény óvatosabb a kelleténél.',
      LOCK_V1: 'Régi (v1) lockfile: a közvetlen függőségek a package.json alapján lettek azonosítva.',
    },
    progress: {
      parsed: (e) => `lockfile beolvasva: ${e.packages} csomag`,
      queried: (e) => `OSV: ${e.vulnerablePackages} érintett csomag, ${e.advisories} riasztás részletei...`,
      details: (e) => `OSV részletek: ${e.done}/${e.total}`,
      scanned: (e) => `forráskód elemezve: ${e.files} fájl`,
      plan: () => 'javítási terv összeállítása...',
    },
    error: {
      PATH_NOT_FOUND: (d) => `Nincs ilyen fájl vagy mappa: ${d.path}`,
      LOCK_NOT_FOUND: () =>
        'Nem találtam lockfile-t (package-lock.json, pnpm-lock.yaml vagy yarn.lock). Futtasd a projekt gyökerében, vagy add meg az útvonalat.',
      LOCK_UNSUPPORTED: (d) =>
        `Ezt találtam: ${(d.found ?? []).join(', ')}. Egyelőre csak npm, pnpm és Yarn lockfile támogatott.`,
      LOCK_INVALID_JSON: () => 'A package-lock.json nem érvényes JSON.',
      LOCK_UNSUPPORTED_FORMAT: (d) => `A ${d.file ?? 'package-lock.json'} formátuma ismeretlen${d.version ? ` (lockfileVersion ${d.version})` : ''}.`,
      LOCK_PARSE: (d) => `A ${d.file ?? 'lockfile'} nem olvasható: ${d.reason ?? 'hibás formátum'}.`,
      URL_INVALID: () => 'Ez nem GitHub-repó címe. Példa: https://github.com/tulaj/repo',
      REPO_NOT_FOUND: () => 'A repó nem található (vagy privát). Privát repóhoz add meg a GITHUB_TOKEN környezeti változót.',
      REPO_TOO_LARGE: () => 'A repó túl nagy az elemzéshez.',
      GITHUB_RATE_LIMITED: () => 'A GitHub átmenetileg korlátozza a kéréseket. Próbáld újra később.',
      GITHUB_UNAVAILABLE: () => 'A GitHub nem érhető el.',
      AUTH_REQUIRED: () => 'A GitHub elutasította a hitelesítést.',
      OSV_UNAVAILABLE: () => 'Az OSV adatbázis nem érhető el. Ellenőrizd a hálózatot, és próbáld újra.',
      TIMEOUT: () => 'Időtúllépés.',
      UNKNOWN: (d) => `Váratlan hiba: ${d.message}`,
    },
    serveListening: (url) => `NoiseGate fut: ${url}`,
  },

  en: {
    usage: `NoiseGate - filters the noise out of vulnerability alerts and tells you what to fix first.

Usage:
  noisegate [target] [options]
  noisegate serve [--port 8787] [--host 127.0.0.1]

Target:
  a project folder (default: current directory), the path of a lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock),
  or a GitHub repository URL (https://github.com/owner/repo)

Options:
  --json           machine-readable result on stdout
  --noise          also list the alerts that were filtered out
  --all            print every alert (default: the 3 most severe per package)
  --lang hu|en     output language
  --no-registry    do not query the npm registry (the plan will not be consolidated)
  --no-color       disable colors
  --exit-zero      always exit with 0 (default: 1 when real alerts are found)
  -v, --version    print the version
  -h, --help       this help

When scanning a folder your code never leaves the machine: OSV only receives package names and versions.`,
    packages: (n) => plural(n, 'package', 'packages'),
    files: (n) => plural(n, 'source file', 'source files'),
    headline: (alerts, real) => `${plural(alerts, 'alert', 'alerts')}. ${plural(real, 'real threat', 'real threats')}.`,
    headlineQuiet: (alerts) => `${plural(alerts, 'alert', 'alerts')}. None is a real threat.`,
    headlineClean: 'No known vulnerabilities.',
    statDev: (n) => `${n} only in dev tooling`,
    statUnreached: (n) => `${n} not reached by the code`,
    statSteps: (steps, real) => `${plural(steps, 'step fixes', 'steps fix')} ${real} real`,
    sectionPlan: 'TO DO',
    sectionReal: 'REAL SIGNALS',
    sectionNoise: 'NOISE',
    sectionUnfixable: 'NO FIX AVAILABLE',
    bump: { patch: 'patch', minor: 'minor', major: 'major' },
    breaking: 'may break',
    fixesReal: (n) => `fixes ${plural(n, 'real alert', 'real alerts')}`,
    alsoNoise: (n) => `+${n} filtered`,
    includes: 'also brings',
    removed: 'removed',
    overrideHint: (file) => `in ${file}, then:`,
    overrideIn: (file) => `add to ${file}:`,
    thenRun: 'then:',
    rangeUnknown: (list) => `the lockfile does not record which range the parent asks for (${list}), so it is pinned`,
    noInRangeUpdate: 'Yarn 1 has no reliable command to refresh an indirect dependency, so it is pinned',
    blockedBy: (list) => `a parent pins the old version: ${list}`,
    alternative: (cmd, bump) => `or: ${cmd}  (${bump})`,
    verifiedClean: 'no known vulnerability in the target version',
    remaining: (n) => `${plural(n, 'known alert remains', 'known alerts remain')} in the target version`,
    alertsCount: (n) => plural(n, 'alert', 'alerts'),
    more: (n) => `+${n} more (--all)`,
    severity: { critical: 'CRITICAL', high: 'HIGH', moderate: 'MODERATE', low: 'LOW', unknown: 'UNKNOWN', none: '-' },
    reason: {
      called: 'the code calls the vulnerable function',
      imported: 'the code loads the package',
      transitive: (via) => `pulled in by ${via}, which the code uses`,
      malware: 'malicious package: dangerous at install time',
      'no-source': 'no source code to rule it out',
      'dev-only': 'only in dev tooling',
      'not-imported': 'not loaded by the code',
      'not-called': 'the vulnerable function is never called',
    },
    vulnerableFunction: 'vulnerable function',
    devInProd: 'listed in devDependencies, but imported by shipping code',
    noFix: 'no fixed version',
    noiseHint: 'Details: --noise',
    filtered: (n) => `${n} filtered out`,
    unusedRoots: (list) => `reachable through these, none of which the code uses: ${list}`,
    unusedRootsAlso: (list) => `the packages that would pull it in are not used either: ${list}`,
    devRoots: (list) => `pulled in by dev tooling: ${list}`,
    searched: (list) => `functions searched for: ${list}`,
    warning: {
      NO_SOURCE: 'No analysable source code was found, so filter 2 (reachability) did not run.',
      TRUNCATED: 'The project is too large: only part of the source was read, so the result is more cautious than necessary.',
      LOCK_V1: 'Old (v1) lockfile: direct dependencies were identified from package.json.',
    },
    progress: {
      parsed: (e) => `lockfile read: ${e.packages} packages`,
      queried: (e) => `OSV: ${e.vulnerablePackages} affected packages, fetching ${e.advisories} advisories...`,
      details: (e) => `OSV details: ${e.done}/${e.total}`,
      scanned: (e) => `source analysed: ${e.files} files`,
      plan: () => 'building the fix plan...',
    },
    error: {
      PATH_NOT_FOUND: (d) => `No such file or directory: ${d.path}`,
      LOCK_NOT_FOUND: () => 'No lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock) found. Run this in the project root, or pass the path.',
      LOCK_UNSUPPORTED: (d) => `Found ${(d.found ?? []).join(', ')}. Only npm, pnpm and Yarn lockfiles are supported so far.`,
      LOCK_INVALID_JSON: () => 'package-lock.json is not valid JSON.',
      LOCK_UNSUPPORTED_FORMAT: (d) => `${d.file ?? 'package-lock.json'} has an unknown format${d.version ? ` (lockfileVersion ${d.version})` : ''}.`,
      LOCK_PARSE: (d) => `${d.file ?? 'The lockfile'} could not be read: ${d.reason ?? 'malformed'}.`,
      URL_INVALID: () => 'Not a GitHub repository URL. Example: https://github.com/owner/repo',
      REPO_NOT_FOUND: () => 'Repository not found (or private). For private repositories set the GITHUB_TOKEN environment variable.',
      REPO_TOO_LARGE: () => 'The repository is too large to analyse.',
      GITHUB_RATE_LIMITED: () => 'GitHub is rate limiting requests. Try again later.',
      GITHUB_UNAVAILABLE: () => 'GitHub is unreachable.',
      AUTH_REQUIRED: () => 'GitHub rejected the credentials.',
      OSV_UNAVAILABLE: () => 'The OSV database is unreachable. Check the network and try again.',
      TIMEOUT: () => 'Timed out.',
      UNKNOWN: (d) => `Unexpected error: ${d.message}`,
    },
    serveListening: (url) => `NoiseGate is running: ${url}`,
  },
};

export function pickLanguage(explicit, env = process.env) {
  for (const wanted of [explicit, env.NOISEGATE_LANG]) {
    if (wanted && Object.hasOwn(messages, wanted)) return wanted;
  }
  let locale = '';
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    // fall through to English
  }
  return locale.toLowerCase().startsWith('hu') ? 'hu' : 'en';
}

export function errorMessage(err, lang) {
  const table = messages[lang].error;
  const build = table[err?.code] ?? table.UNKNOWN;
  return build({ ...(err?.details ?? {}), message: err?.message ?? String(err) });
}

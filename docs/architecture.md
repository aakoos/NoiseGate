# NoiseGate – architektúra

## Rétegek

```
noisegate (npm-csomag) = közös motor                     src/analyze.js
 ├─ CLI            noisegate ./projekt                   src/cli.js
 └─ webes backend  POST /api/analyze {url}               src/server/
       └─ frontend statikus fájlok, build nélkül         web/
```

Az npm-csomag a közös logika. A CLI és a webes backend vékony réteg fölötte: mindkettő előállít egy `project` objektumot egy *forrásból*, és átadja az `analyze()` függvénynek.

| Forrás | Fájl | Mit csinál |
|---|---|---|
| mappa | `src/sources/fs.js` | bejárja a mappát, semmi nem megy ki a gépről |
| GitHub-repó | `src/sources/github.js` | egyetlen tömörített archívumot tölt le, és folyamként olvassa |

```js
project = {
  name, source,
  lockfile: { path, text },
  manifest: { path, text } | null,
  files: [{ path, text }],     // forrásfájlok, a projekt gyökeréhez képest, / elválasztóval
  truncated: boolean,          // igaz, ha a mérethatárok miatt nem minden fájl került be
}
```

## A folyamat

```
lockfile ──► csomaglista ──► OSV ──► riasztások ──► 1. és 2. szűrő ──► terv ──► eredmény
 parsers/     analyze.js    osv.js                    triage.js        plan.js
                                                      reachability/    consolidate.js
```

### 1. Beolvasás – `src/parsers/`

- `npm.js`: `package-lock.json` (v1, v2, v3) és `npm-shrinkwrap.json`
- `pnpm.js`: `pnpm-lock.yaml` (5.x, 6.x, 9.x; a pnpm 12 kétdokumentumos formájából az utolsó dokumentum)
- `yarn.js`: `yarn.lock`, a Yarn 1 saját formátuma és a Yarn 2+ YAML-je
- `yaml.js`: függőség nélküli YAML-olvasó, csak a lockfile-ok által használt részhalmazra
- `build.js`: a pnpm és a Yarn feloldott gráfjából ugyanazt az alakot építi, mint az npm-olvasó

Ha több lockfile van egy mappában, a sorrend: `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`. A kimenet ökoszisztéma-független:

- `packages` – minden telepített példány: `{ path, name, version, dev, direct, deps[], bin[] }`
- `roots` – a projekt (és a workspace-ek) közvetlen függőségei, `dev` jelzővel
- `dependents` – ki függ egy példánytól, milyen verziótartománnyal

A lockfile minden élt tartalmaz, ezért a „melyik közvetlen függőség húzza be ezt a csomagot?” kérdéshez nem kell a registry (`src/graph.js`).

A pnpm és a Yarn nem rögzít `node_modules` útvonalat, ezért a példányok a telepítést utánzó útvonalat kapnak: a projekt saját `require()`-je által elérhető példány `node_modules/<név>`, a többi pnpm-nél `node_modules/.pnpm/<név>@<verzió>/node_modules/<név>`, Yarn-nál az első használója alá kerül. A `dev` jelzőt az dönti el, hogy éles közvetlen függőségből elérhető-e a csomag. A javítási terv parancsai (`pnpm add`, `yarn add`, `yarn up -R`) és a felülbírálás helye (`overrides` a `pnpm-workspace.yaml`-ban, `resolutions` a `package.json`-ban) a lockfile csomagkezelőjéhez igazodnak.

### 2. OSV – `src/osv.js`

- `POST /v1/querybatch`, hívásonként legfeljebb 1000 csomag, lapozással.
- `GET /v1/vulns/{id}` a részletekért, korlátozott párhuzamossággal.
- Memóriabeli gyorsítótár (6 óra), a „nincs találat” válasz is belekerül.
- Súlyosság: az OSV CVSS-*vektort* ad, a pontszámot a `src/severity.js` számolja (CVSS 3.x). Csak v4-es vektor esetén az adatbázis címkéje (LOW…CRITICAL) dönt.
- Javító verzió: annak a tartománynak a `fixed` eseménye, amelybe a telepített verzió esik (egy riasztás több fő verzióvonalat is lefedhet).
- Az azonos hibát jelölő rekordok (GHSA + CVE-tükör) összevonva; a visszavont riasztások kimaradnak.

### 3–4. A két szűrő – `src/triage.js`

| Ítélet | Ok | Mikor |
|---|---|---|
| valódi | `called` | a kód használja a hibás függvényt; a hívási útvonal csatolva |
| valódi | `imported` | a kód betölti a csomagot, és a függvény nem zárható ki |
| valódi | `transitive` | egy olyan közvetlen függőség húzza be, amelyet a kód használ |
| valódi | `malware` | kártékony csomag (`MAL-` azonosító): telepítéskor is veszélyes, soha nem szűrjük |
| valódi | `no-source` | nincs elemezhető forrás, így semmi nem zárható ki |
| zaj | `dev-only` | csak a fejlesztői fában van, és az éles kód sem importálja |
| zaj | `not-imported` | semmi nem tölti be, sem közvetlenül, sem használt függőségen át |
| zaj | `not-called` | betöltve, de a hibás függvényt a kód nem használja |

Mi számít használatnak?

- **Éles csomagnál** minden nem-teszt fájl importja számít (build-szkriptek is), továbbá ha a csomag parancsát a `package.json` `scripts` része hívja (`"start": "next start"`).
- **Fejlesztői (`dev`) csomagnál** szigorúbb a mérce, mert itt a lockfile jelzését bíráljuk felül: csak az biztosan éles fájl importja számít. Gyökérszintű, magában álló fájl (például `jest.preset.js`) csak akkor, ha a `package.json`, egy szkript vagy egy másik forrásfájl hivatkozik rá. Erre azért van szükség, mert a bundlerrel épített frontendek a futásidejű könyvtáraikat is a `devDependencies` alá teszik.
- Egy csomagverzió több helyre is telepítve lehet; a riasztás annyira valódi, amennyire a legkitettebb példánya.

A függvényszintű döntés (`src/reachability/javascript.js`) szövegalapú mintakeresés megjegyzésektől megtisztított forráson. `not-called` csak akkor születik, ha a csomag **minden** importja követhető: a modulobjektumot csak tagelérésre használják, nem adják tovább, nem indexelik dinamikusan, nem hívják gyárfüggvényként, nincs dinamikus import és re-export. Bármelyik bukása `imported` (valódi) ítéletet ad.

A hibás függvény neve két helyről jöhet: az OSV-rekordból (`affected_functions`, npm-nél gyakorlatilag soha nincs kitöltve), vagy a `data/affected-functions.json` kiegészítő listából.

### 5. Javítási terv – `src/plan.js`, `src/consolidate.js`

1. Csomagonként a cél a valódi riasztások javító verzióinak maximuma. A zaj nem húzhatja feljebb a célt.
2. Rangsor: `pont = (megoldott valódi riasztások súlyosságának összege) ÷ kockázat`, ahol patch = 1, minor = 1,5, major = 4. Az 1.0.0 alatti minor váltás a semver szerint törhet, ezért major kockázatú.
3. Stratégia:
   - közvetlen függőség → `npm install csomag@verzió`
   - közvetett, és a szülők tartománya engedi → `npm update csomag`
   - közvetett, de a szülő rögzíti a régi verziót → `overrides` a `package.json`-ban (kockázata legalább 1,5)
4. **Összevonás** (registryvel): ha egy közvetlen függőség több sérülékeny csomagot húz be, megkeressük azt a legalacsonyabb verzióját, amely már mindnek a javított változatát hozza, és ebből egyetlen lépés lesz. A lockfile adja a láncot (`express → body-parser → qs`), a registry az egyes verziók függőségi tartományait; a láncon végigmenve mindenhol a tartomány legmagasabb verzióját vesszük, ahogy egy friss telepítés tenné. Törő szülőfrissítést nem erőltetünk: az alternatívaként jelenik meg az `overrides` mellett.
5. **Ellenőrzés**: a célverziókat újra lekérdezzük az OSV-től. Ha a minimális javító verziót egy újabb riasztás érinti, és ugyanabban a kockázati osztályban van tiszta verzió, arra lépünk. A `remaining` mező megmondja, mi marad: üres lista = ellenőrzötten tiszta, `null` = nem sikerült ellenőrizni.

A registry nélkül (`--no-registry`, vagy ha nem érhető el) a terv ugyanúgy helyes, csak több lépésből áll.

## Az eredmény alakja

```js
{
  schema: 1,
  tool: { name, version }, generatedAt, durationMs,
  project: { name, source, ecosystem, lockfile, lockfileVersion },
  stats: { packages, prodPackages, devPackages, directPackages, files: { prod, tooling, test },
           vulnerablePackages, alerts, real, noise, byReason },
  alerts: [{
    key, id, aliases, summary, url,
    package: { name, version, direct, dev, paths },
    severity: { score, label, vector, source },
    fixedIn, functions, functionsSource,
    verdict: 'real' | 'noise', reason, devInProd,
    evidence: { imports, calls, chain, entry, via, roots, searched },
  }],
  plan: [{ package, from, to, bump, breaking, risk, score, strategy, command, manifestPatch,
           blockers, includes, alternative, remaining, fixes, alsoFixes, leftover }],
  unfixable: [{ package, version, alerts }],
  warnings: [{ code }],     // NO_SOURCE, TRUNCATED, LOCK_V1
}
```

A motor kódokat ad vissza (`reason`, `warnings[].code`, a hibák `code` mezője); a szövegeket a megjelenítő réteg írja ki magyarul vagy angolul.

## Webes backend – `src/server/`

| Végpont | Leírás |
|---|---|
| `GET /` | a frontend statikus fájljai a `web/` mappából |
| `GET /api/config` | verzió, van-e belépés, ki van belépve |
| `POST /api/analyze` `{ url }` | soronkénti JSON (NDJSON): állapotüzenetek, végül az eredmény vagy egy hiba |
| `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` | GitHub App belépés, csak ha be van állítva |

### Adatkezelés és korlátok

- A repó tartalma csak a kérés idejére van memóriában, lemezre semmi nem kerül.
- Nyilvános repók eredménye 10 percig gyorsítótárban marad. Belépett felhasználó kérése soha nem kerül a közös gyorsítótárba, és onnan sem kap választ (privát repó lehet).
- Korlát: kliensenként 10 elemzés / 10 perc, egyszerre legfeljebb 4 elemzés (`RATE_LIMIT_PER_10MIN`, `MAX_CONCURRENT`).
- Archívum: legfeljebb 150 MB tömörítve, 2 GB kicsomagolva, 120 mp. Forrásfájlok: egyenként 512 KB, összesen 48 MB, 20 000 darab.
- A napló nem tartalmaz kódot, és belépett felhasználónál a repó nevét sem.

### GitHub rate limit

- Bejelentkezés nélkül az archívum a `codeload.github.com` címről jön, amely a „Download ZIP” gomb mögött áll, és nem fogyasztja a REST API óránkénti keretét. Ez nem dokumentált garancia: ha a GitHub korlátozná, a hibaüzenet `GITHUB_RATE_LIMITED`.
- Belépve a REST API `tarball` végpontját használjuk a felhasználó saját tokenjével: elemzésenként egy kérés, a felhasználó saját keretéből.

### Biztonság

- Szigorú Content-Security-Policy (`default-src 'self'`, inline szkript és stílus nélkül), `X-Frame-Options: DENY`, `nosniff`.
- A frontend minden külső adatot szövegcsomópontként szúr be, soha nem HTML-ként.
- A GitHub-címből csak tulajdonost, repónevet, ágat és mappát fogadunk el, szigorú mintával; a letöltési URL-t mi építjük fel, így a szerver nem vehető rá tetszőleges cím lekérésére.
- Az elemző végpont csak `application/json` törzset fogad el, idegen `Origin` fejléccel érkező kérést elutasít.
- A statikus kiszolgáló nem enged ki a `web/` mappából.

## GitHub App belépés (opcionális)

Privát repók elemzéséhez. Klasszikus OAuth helyett GitHub App, mert így a felhasználó repónként ad hozzáférést, és csak olvasási jogot kérünk.

Beállítás saját példányhoz:

1. GitHub → Settings → Developer settings → GitHub Apps → New GitHub App.
2. Callback URL: `<PUBLIC_URL>/auth/callback`.
3. Webhook: kikapcsolva (nincs rá szükség).
4. Repository permissions → Contents: Read-only.
5. Létrehozás után: Client ID és egy generált client secret a `.env` fájlba (`GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`), az app nyilvános neve a `GITHUB_APP_SLUG` változóba.

A token csak a szerver memóriájában él, egy `HttpOnly` munkamenet-sütihez kötve; a böngészőbe és a naplóba soha nem kerül. A `state` paraméter egyszer használatos, és a böngésző sütijéhez kötött.

> A belépési folyamatot tesztek fedik le a GitHub válaszait utánzó álcával, de valódi GitHub Appal még nem próbáltuk ki.

## Ismert korlátok

- Az elérhetőség-elemzés szövegalapú, nem hívási gráf. Amit a kód név szerint, futás közben tölt be (például az Express `view engine` beállítása), azt nem látja, és zajnak minősítheti.
- A függvényszintű szűrés a riasztásban megnevezett nyilvános függvény közvetlen használatát keresi. Ha a csomag egy másik függvénye belül hívja a hibásat, azt nem követi; ezért kerülhet a kiegészítő listába csak teljes belépésipont-lista.
- Közvetett függőség belsejébe nem látunk: amit egy használt csomag behúz, az valódi marad akkor is, ha a szülő a hibás részt nem használja.
- Több közvetlen függőség alá tartozó közvetett csomagot a terv nem von össze, külön lépés marad.
- Csak az npm ökoszisztéma (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`).
- A `pnpm-lock.yaml` nem tárolja a szülők verziótartományát; registry nélkül a közvetett frissítés felülbírálás lesz.
- A Yarn 1-nek nincs megbízható parancsa közvetett függőség tartományon belüli frissítésére, ezért ott is `resolutions` a javaslat.

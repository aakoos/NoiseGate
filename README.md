# NoiseGate

**Dependency vulnerability triage.** Kiszűri a sérülékenység-riasztások zaját, és megmondja, mit kell először javítani.

Az `npm audit`, a Dependabot és az osv-scanner minden ismert hibát jelez. A NoiseGate minden riasztásnál három kérdést tesz fel:

1. **Éles kódba kerül?** Ami csak fejlesztői eszközben van, azt kiszűri.
2. **Meghívja a kód?** Megnézi, betölti-e a kód a csomagot, és használja-e a hibás függvényt; ha igen, megmutatja a hívási útvonalat.
3. **Mi a legolcsóbb javítás?** Rangsorolt, összevont frissítési tervet ad.

Node 20+ kell hozzá, külső függősége nincs.

## Használat

```bash
npm run scan -- ./projekt          # mappa elemzése (a kód nem hagyja el a gépet)
npm run scan -- examples/vulnerable-app --noise
npm run scan -- https://github.com/tulaj/repo
npm run serve                      # webes felület: http://localhost:8787
npm run sample                     # a web/sample.json újragenerálása
```

Kapcsolók: `--json`, `--noise`, `--all`, `--lang hu|en`, `--no-registry`, `--no-color`, `--exit-zero`.
Kilépési kód: 0 = nincs valódi riasztás, 1 = van, 2 = hiba.

Könyvtárként is használható:

```js
import { scanDirectory } from 'noisegate';

const result = await scanDirectory('./projekt');
console.log(`${result.stats.real} valódi a ${result.stats.alerts} riasztásból`);
```

## Képernyőképek

### Webes felület

| Kezdőlap | Eredmény |
| --- | --- |
| [![Kezdőlap](docs/screenshots/web-home.png)](docs/screenshots/web-home.png) | [![Elemzés eredménye](docs/screenshots/web-report.png)](docs/screenshots/web-report.png) |
| GitHub-repó megadása vagy a mintaprojekt megnyitása | 119 riasztásból 52 valódi veszély a mintaprojektben |

[![Teendők: rangsorolt javítási terv](docs/screenshots/web-plan.png)](docs/screenshots/web-plan.png)
*Teendők: rangsorolt, összevont frissítési terv, másolható parancsokkal*

### Parancssor

| Javítási terv | Valódi jelek |
| --- | --- |
| [![CLI javítási terv](docs/screenshots/cli-plan.png)](docs/screenshots/cli-plan.png) | [![CLI valódi jelek hívási útvonallal](docs/screenshots/cli-signals.png)](docs/screenshots/cli-signals.png) |
| Az OWASP Juice Shop elemzése: 161 riasztás, 78 valódi | Hívási útvonal, hibás függvény és súlyosság riasztásonként |

## Fejlesztés

```bash
npm test        # 154 teszt, hálózat nélkül (az OSV, a registry és a GitHub álcázva)
```

- [docs/architecture.md](docs/architecture.md) – a folyamat, a szűrők döntési táblája, az eredmény alakja, a webes backend és a GitHub App beállítása
- [CONTRIBUTING.md](CONTRIBUTING.md) – alapelvek, és hogyan lehet függvényszintű adatot vagy új ökoszisztémát hozzátenni

## Felépítés

```
src/
  parsers/npm.js            package-lock.json (v1, v2, v3) -> csomagok és függőségi gráf
  parsers/pnpm.js, yarn.js  pnpm-lock.yaml (5.x, 6.x, 9.x) és yarn.lock (Yarn 1 és 2+) -> ugyanez a gráf
  osv.js                    OSV.dev lekérdezés (csak csomagnév + verzió megy ki)
  reachability/             szövegalapú import- és híváskeresés (JS/TS)
  triage.js                 a két szűrő: valódi jel vagy zaj
  plan.js, consolidate.js   javítási terv, szülőcsomag szerinti összevonás, OSV-ellenőrzés
  sources/fs.js, github.js  bemenet: mappa vagy GitHub-repó (egyetlen tömörített archívum, memóriában)
  cli.js                    parancssor
  server/                   webes backend (+ opcionális GitHub App belépés)
web/                        a frontend (build lépés nélkül)
data/affected-functions.json  függvényszintű kiegészítés az OSV-hez, forrásmegjelöléssel
examples/vulnerable-app     szándékosan elavult mintaprojekt
```

A rangsor képlete: `pont = (megoldott valódi riasztások súlyossága) / kockázat`, ahol patch = 1, minor = 1,5, major = 4
(1.0.0 alatt a minor váltás is major kockázatú).

## Ismert korlátok

- Az elérhetőség-elemzés szövegalapú, nem hívási gráf. Ha a kód név szerint, futás közben tölt be csomagot, azt nem látja.
- Függvényszintű szűrés csak ott van, ahol a `data/affected-functions.json` megadja a hibás függvényt (az OSV npm-hez nem ad gépi adatot). A csomag belső hívásait nem követi.
- Közvetett függőség belsejébe nem lát bele: amit egy használt csomag behúz, azt valódinak veszi.
- Több közvetlen függőség alá tartozó közvetett csomagot a terv nem von össze, külön lépés marad.
- Csak az npm ökoszisztéma: `package-lock.json`, `pnpm-lock.yaml` (5.x, 6.x, 9.x) és `yarn.lock` (Yarn 1 és 2+). A Bun, a pnpm kísérleti v13-as formátuma, a PyPI és a Maven még nincs.
- A `pnpm-lock.yaml` nem tárolja, milyen verziótartományt kér a szülőcsomag. Ezt a terv a registryből kérdezi le; registry nélkül a közvetett csomagokat felülbírálással (`overrides`) javasolja frissíteni.
- A Yarn 1 lockfile nem tartalmazza a workspace-ek függőségeit: ezeket közvetlen, éles függőségnek veszi.
- A GitHub App belépést tesztek fedik le a GitHub válaszait utánzó álcával, de valódi GitHub Appal még nincs kipróbálva.
- A CI (Node 20, 22, 24; Linux és Windows) még nem futott GitHubon; a tesztek helyben Node 24-en mennek át.

## Adatkezelés

A kódot csak memóriában elemzi, nem tárolja. Az OSV-nek csomagnév és verzió, az npm registrynek csomagnév megy.
Titkos kulcsok csak környezeti változóban vagy `.env` fájlban lehetnek (lásd `.env.example`).

## Licenc

MIT

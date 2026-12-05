# Közreműködés

Köszönjük, hogy segítesz. A NoiseGate szándékosan kicsi: nincs külső függősége, nincs build lépése, és minden modul elolvasható egy ültő helyben. Kérjük, hogy ez így is maradjon.

## Indulás

```bash
git clone <a repó címe>
cd noisegate
npm test
```

Node 20 vagy újabb kell hozzá. `npm install` nem szükséges.

```bash
npm run scan -- examples/vulnerable-app   # a CLI kipróbálása a mintaprojekten (hálózat kell: OSV)
npm run serve                             # a webes felület: http://localhost:8787
```

## Alapelvek

1. **Nincs futásidejű függőség.** Ha valami kell, írjuk meg (lásd `src/semver.js`, `src/sources/tar.js`). Egy sérülékenységeket vizsgáló eszköz ne hozzon saját függőségi fát.
2. **A kód nem hagyja el a gépet.** Kifelé csak csomagnév és verzió mehet (OSV), illetve csomagnév (npm registry). Aki ezen változtatna, előbb nyisson issue-t.
3. **Kétség esetén valódi.** A szűrő csak akkor mondhat zajt, ha minden használatról számot tud adni. Ha valamit nem tudunk követni, a riasztás marad. Egy elrejtett valódi veszély rosszabb, mint egy fölösleges riasztás.
4. **A motor kódokat ad, nem szöveget.** Az ember által olvasott mondatok a megjelenítő rétegben vannak (`src/cli/messages.js`, `web/i18n.js`), magyarul és angolul. Új szövegnél mindkét nyelvet ki kell tölteni; ezt teszt ellenőrzi.
5. **Titok nem kerül a repóba.** Kulcsok csak környezeti változóban vagy `.env` fájlban lehetnek (`.env.example` a minta).

## Tesztek

```bash
npm test
```

- A tesztek nem érik el a hálózatot: az OSV-t, az npm registryt és a GitHubot memóriabeli álcák helyettesítik (`test/helpers.js`).
- Tesztadatnak szánt forráskód szövegként szerepeljen a tesztben, ne `.js` fájlként: a `test/` mappa minden `.js` fájlját lefuttatja a tesztfuttató.
- Hibajavításhoz kérünk egy tesztet, ami a javítás nélkül elbukik.

## Mit érdemes hozzátenni?

### Függvényszintű adat (`data/affected-functions.json`)

Az OSV npm-csomagoknál nem adja meg gépileg olvashatóan, melyik függvény hibás, csak a szövegben. Ez a fájl pótolja, és ettől működik a „meghívja a kód?” szűrő. Egy bejegyzés:

```json
"GHSA-35jh-r3h4-6jhm": {
  "package": "lodash",
  "functions": ["template"],
  "quote": "vulnerable to Command Injection via the template function",
  "source": "https://github.com/advisories/GHSA-35jh-r3h4-6jhm"
}
```

Szabályok:

- A `quote` szó szerinti idézet a riasztás szövegéből, amely megnevezi a függvényt. Találgatás nem kerülhet be.
- A `functions` a **teljes** nyilvános belépési pontok listája legyen. Ha a hibás belső függvényt a csomag más nyilvános függvényei is hívják (például a `semver` csomag `Range` osztályát a `satisfies`, a `validRange` és társaik), akkor vagy sorold fel mindet, vagy hagyd ki a riasztást. A hiányos lista valódi veszélyt rejtene el.
- A `package` egyezzen a riasztásban szereplő csomagnévvel; más csomagra a bejegyzés nem hat.

### Új ökoszisztéma vagy lockfile (PyPI, Maven, Bun)

1. Írj beolvasót a `src/parsers/` alá, amely ugyanazt az alakot adja vissza, mint a `parsers/npm.js` (`packages`, `roots`, `dependents`). Ha a lockfile csak feloldott gráfot tárol (mint a pnpm és a Yarn), a `parsers/build.js` elkészíti belőle ezt az alakot.
2. Vedd fel a fájlnevet a `src/parsers/index.js` `LOCKFILES` listájába.
3. Ha a nyelv nem JavaScript, kell hozzá elérhetőség-elemző is a `src/reachability/` alá.

### Jobb elérhetőség-elemzés

A `src/reachability/javascript.js` szövegalapú. Minden olyan minta, amit ma nem követ (láncolt hívások, átnevezett változók), óvatosságból „valódi” ítéletet ad. Ha egy ilyet követhetővé teszel, kérünk tesztet mindkét irányra: arra, hogy megtalálja a hívást, és arra, hogy nem mond tévesen „nem hívja”-t.

## Stílus

- ES modulok, Node 20-on futó szintaxis.
- A megjegyzések azt mondják el, *miért* van ott a kód, nem azt, hogy mit csinál.
- Új hibaágnál `NoiseGateError` stabil kóddal (`src/errors.js`), és a kód fordítása mindkét felületen.

## Biztonsági hiba jelentése

Ha magában a NoiseGate-ben találsz sérülékenységet, ne nyilvános issue-ban jelezd, hanem a karbantartónak privátban (GitHubon: Security → Report a vulnerability).

## Licenc

A beküldött kód az MIT licenc alá kerül.

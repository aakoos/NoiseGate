import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyFile,
  entryChain,
  findUsage,
  packageFromSpecifier,
  parseFunctionSpec,
  scanFile,
  scanProject,
} from '../src/reachability/javascript.js';
import { stripCode } from '../src/reachability/strip.js';
import { isSourcePath } from '../src/sources/filter.js';

// --- strip -------------------------------------------------------------------

test('stripCode blanks comments but keeps every offset', () => {
  const src = "const a = 1; // require('x')\n/* import y from 'y' */ const b = 2;\n";
  const { noComments, codeOnly } = stripCode(src);
  assert.equal(noComments.length, src.length);
  assert.equal(codeOnly.length, src.length);
  assert.ok(!noComments.includes('require'));
  assert.ok(!noComments.includes('import'));
  assert.equal(noComments.indexOf('const b'), src.indexOf('const b'));
  assert.equal(noComments.split('\n').length, src.split('\n').length);
});

test('stripCode keeps strings for the import scanner and blanks them for the call scanner', () => {
  const src = "const _ = require('lodash'); log('_.template is fine');";
  const { noComments, codeOnly } = stripCode(src);
  assert.ok(noComments.includes("require('lodash')"));
  assert.ok(!codeOnly.includes('_.template'));
  assert.ok(codeOnly.includes('const _ = require('));
});

test('a glob inside a string does not open a comment', () => {
  const src = "const files = glob('src/**/*.js');\nconst x = require('real');\n";
  assert.ok(stripCode(src).noComments.includes("require('real')"));
  const tpl = 'const files = glob(`src/**/*.js`);\nconst y = require("also-real");\n';
  assert.ok(stripCode(tpl).noComments.includes('require("also-real")'));
});

test('regex literals and template expressions do not derail the tokenizer', () => {
  const src = [
    'const re = /["\'`]/g;',
    "const a = require('after-regex');",
    'const half = total / 2; // a division, not a regex',
    'const t = `${fn(`nested ${deep}`)} and ${_.template(x)}`;',
    "const b = require('after-template');",
    "const url = 'http://example.com'; const c = require('after-url');",
  ].join('\n');
  const { noComments, codeOnly } = stripCode(src);
  for (const name of ['after-regex', 'after-template', 'after-url']) assert.ok(noComments.includes(`require('${name}')`), name);
  assert.ok(codeOnly.includes('_.template(x)'), 'code inside ${} stays visible');
  assert.ok(!noComments.includes('a division'));
});

test('an unterminated quote costs one line at most', () => {
  const src = "<p>Don't panic</p>\nimport x from 'next-line';\n";
  assert.ok(stripCode(src).noComments.includes("from 'next-line'"));
});

// --- classification ------------------------------------------------------------

test('classifyFile tells shipping code from tooling and tests', () => {
  const cases = {
    'src/index.js': 'prod',
    'lib/util/parse.ts': 'prod',
    'server.js': 'prod',
    'test/app.test.js': 'test',
    'src/__tests__/a.js': 'test',
    'src/button.spec.tsx': 'test',
    'src/button.stories.tsx': 'test',
    'cypress/e2e/login.cy.js': 'test',
    'webpack.config.js': 'tooling',
    'vite.config.ts': 'tooling',
    '.eslintrc.js': 'tooling',
    'gulpfile.js': 'tooling',
    'scripts/build.js': 'tooling',
    'docs/site.js': 'tooling',
    'examples/basic/index.js': 'tooling',
  };
  for (const [path, kind] of Object.entries(cases)) assert.equal(classifyFile(path), kind, path);
});

test('isSourcePath skips build output, vendored code and type declarations', () => {
  for (const path of ['src/a.js', 'src/a.tsx', 'app/page.vue', 'x.mjs', 'pages/index.svelte']) assert.equal(isSourcePath(path), true, path);
  for (const path of ['node_modules/x/index.js', 'dist/a.js', 'src/a.min.js', 'types/a.d.ts', 'README.md', 'src/a.json', '.eslintrc', 'build/x.js']) {
    assert.equal(isSourcePath(path), false, path);
  }
});

test('packageFromSpecifier', () => {
  assert.deepEqual(packageFromSpecifier('lodash'), { name: 'lodash', subpath: '' });
  assert.deepEqual(packageFromSpecifier('lodash/fp/get'), { name: 'lodash', subpath: 'fp/get' });
  assert.deepEqual(packageFromSpecifier('@babel/core/lib/x'), { name: '@babel/core', subpath: 'lib/x' });
  for (const spec of ['./local', '../up', '/abs', 'node:fs', '#internal', '@/components/a', '~/x', 'https://cdn/x.js', '@scope', '']) {
    assert.equal(packageFromSpecifier(spec), null, spec);
  }
});

// --- imports -------------------------------------------------------------------

const importsOf = (text, path = 'src/a.js') => scanFile(path, text).imports;

test('scanFile recognises every way of loading a package', () => {
  const imports = importsOf(
    [
      "import React, { useState as useS, type FC } from 'react';",
      "import * as path from 'pathe';",
      "import 'side-effect';",
      "import type { Only } from 'types-only';",
      "export { x } from 're-exported';",
      "export * from 're-exported-all';",
      "const _ = require('lodash');",
      "const { merge, template: tpl } = require('lodash-es');",
      "const tmpl = require('lodash').template;",
      "const lazy = await import('lazy');",
      "require('direct').run();",
      "module.exports = require('passed-on');",
      "const where = require.resolve('resolved');",
      "import x = require('ts-style');",
      "import local from './local';",
    ].join('\n'),
  );
  const by = Object.fromEntries(imports.map((r) => [`${r.pkg}:${r.line}`, r]));
  assert.deepEqual(by['react:1'].bindings, [
    { imported: 'useState', local: 'useS' },
    { imported: 'default', local: 'React' },
  ]);
  assert.deepEqual(by['pathe:2'].bindings, [{ imported: '*', local: 'path' }]);
  assert.equal(by['side-effect:3'].kind, 'side-effect');
  assert.equal(imports.some((r) => r.pkg === 'types-only'), false, 'type-only imports are erased at compile time');
  assert.equal(by['re-exported:5'].kind, 'reexport');
  assert.equal(by['re-exported-all:6'].kind, 'reexport');
  assert.deepEqual(by['lodash:7'].bindings, [{ imported: '*', local: '_' }]);
  assert.deepEqual(by['lodash-es:8'].bindings, [
    { imported: 'merge', local: 'merge' },
    { imported: 'template', local: 'tpl' },
  ]);
  assert.deepEqual(by['lodash:9'].bindings, [{ imported: 'template', local: 'tmpl' }]);
  assert.equal(by['lazy:10'].kind, 'dynamic');
  assert.equal(by['direct:11'].member, 'run');
  assert.deepEqual(by['passed-on:12'].bindings, []);
  assert.equal(by['resolved:13'].kind, 'resolve');
  assert.deepEqual(by['ts-style:14'].bindings, [{ imported: '*', local: 'x' }]);
  assert.equal(imports.some((r) => r.pkg === 'local'), false);
  assert.equal(by['lodash:7'].code, "const _ = require('lodash');");
});

test('imports in comments and strings are ignored', () => {
  const imports = importsOf("// const a = require('commented');\n/* import b from 'blocked' */\nconst s = \"require('quoted')\";\n");
  assert.deepEqual(imports.map((r) => r.pkg), []);
});

test('multi-line and minified imports', () => {
  const imports = importsOf("import {\n  a,\n  b as c,\n} from 'multi';\nimport{d}from'tight';");
  assert.deepEqual(imports.map((r) => r.pkg), ['multi', 'tight']);
  assert.deepEqual(imports[0].bindings.map((b) => b.local), ['a', 'c']);
});

// --- function usage --------------------------------------------------------------

function usage(text, fns, pkg = 'lodash') {
  const index = scanProject([{ path: 'src/a.js', text }]);
  return findUsage(index, pkg, fns);
}

test('finds a member call on the module object', () => {
  const { calls, trackable } = usage("const _ = require('lodash');\nconst out = _.template(input);\n", ['template']);
  assert.equal(calls.length, 1);
  assert.deepEqual({ file: calls[0].file, line: calls[0].line, fn: calls[0].fn }, { file: 'src/a.js', line: 2, fn: 'template' });
  assert.equal(calls[0].code, 'const out = _.template(input);');
  assert.equal(trackable, true);
});

test('says "not called" only when every use is accounted for', () => {
  const clean = usage("import _ from 'lodash';\nexport const f = (x) => _.merge({}, x);\n", ['template']);
  assert.deepEqual(clean, { calls: [], trackable: true });

  const escapes = [
    "const _ = require('lodash');\nrun(_);\n",
    "const _ = require('lodash');\nconst fn = _[name];\n",
    "const _ = require('lodash');\nconst wrapped = _(list).value();\n",
    "module.exports = require('lodash');\n",
    "export * from 'lodash';\n",
    "const mod = await import('lodash');\n",
    "import 'lodash';\n",
  ];
  for (const text of escapes) {
    const result = usage(text, ['template']);
    assert.equal(result.calls.length, 0, text);
    assert.equal(result.trackable, false, text);
  }
});

test('follows named imports, aliases, destructuring and sub-path imports', () => {
  const cases = [
    "import { template } from 'lodash';\ntemplate(x);\n",
    "import { template as compile } from 'lodash';\ncompile(x);\n",
    "const { template } = require('lodash');\ntemplate(x);\n",
    "const { template: t } = require('lodash');\nt(x);\n",
    "const _ = require('lodash');\nconst { merge, template } = _;\n",
    "import template from 'lodash/template';\ntemplate(x);\n",
    "const compile = require('lodash/template.js');\ncompile(x);\n",
    "const compile = require('lodash').template;\ncompile(x);\n",
    "require('lodash').template(x);\n",
    "import * as lo from 'lodash';\nlo?.template(x);\n",
  ];
  for (const text of cases) assert.equal(usage(text, ['template']).calls.length, 1, text);
});

test('an unused or unrelated named import is not a call', () => {
  assert.deepEqual(usage("import { merge } from 'lodash';\nmerge(a, b);\n", ['template']), { calls: [], trackable: true });
  assert.deepEqual(usage("import { template } from 'lodash';\n", ['template']), { calls: [], trackable: true });
  assert.deepEqual(usage("const _ = require('lodash');\n// _.template(x)\nconst s = '_.template(x)';\n", ['template']), {
    calls: [],
    trackable: true,
  });
});

test('understands how advisories spell function names', () => {
  assert.deepEqual(parseFunctionSpec('lodash.template', 'lodash'), { raw: 'lodash.template', name: 'template', first: 'template', isMain: false });
  assert.equal(parseFunctionSpec('_.template()', 'lodash').name, 'template');
  assert.deepEqual(
    (({ name, first }) => ({ name, first }))(parseFunctionSpec('Parser.prototype.parse', 'yaml')),
    { name: 'parse', first: 'Parser' },
  );
  assert.equal(parseFunctionSpec('minimist', 'minimist').isMain, true);
  assert.equal(parseFunctionSpec('serializeJavascript', 'serialize-javascript').isMain, true);
  assert.equal(parseFunctionSpec('module.exports', 'x').isMain, true);

  assert.equal(usage("const parse = require('minimist');\nparse(argv);\n", ['minimist'], 'minimist').calls.length, 1);
  assert.equal(usage("import { Parser } from 'yaml';\nnew Parser().parse(s);\n", ['Parser.prototype.parse'], 'yaml').calls.length, 1);
});

test('only the files the caller allows are searched', () => {
  const index = scanProject([
    { path: 'src/a.js', text: "const _ = require('lodash');\n_.merge(a, b);\n" },
    { path: 'test/a.test.js', text: "const _ = require('lodash');\n_.template(x);\n" },
  ]);
  assert.equal(findUsage(index, 'lodash', ['template'], (file) => file.kind === 'prod').calls.length, 0);
  assert.equal(findUsage(index, 'lodash', ['template']).calls.length, 1);
});

// --- project index ---------------------------------------------------------------

test('scanProject indexes imports by package and links local files', () => {
  const index = scanProject([
    { path: 'server.js', text: "const routes = require('./src/routes');\n" },
    { path: 'src/routes/index.ts', text: "import { render } from '../render.js';\n" },
    { path: 'src/render.ts', text: "import _ from 'lodash';\n" },
    { path: 'src/render.test.ts', text: "import { render } from './render';\n" },
  ]);
  assert.deepEqual(index.counts, { prod: 3, tooling: 0, test: 1 });
  assert.equal(index.byPackage.get('lodash').length, 1);
  assert.deepEqual(entryChain(index, 'src/render.ts'), ['server.js', 'src/routes/index.ts', 'src/render.ts'], 'tests are not entry points');
  assert.deepEqual(entryChain(index, 'server.js'), ['server.js']);
});

test('entryChain survives import cycles', () => {
  const index = scanProject([
    { path: 'a.js', text: "require('./b');\n" },
    { path: 'b.js', text: "require('./a');\n" },
  ]);
  assert.deepEqual(entryChain(index, 'a.js'), ['a.js']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coerce, compare, diff, format, gt, lte, maxVersion, parse, satisfies } from '../src/semver.js';

test('parse accepts full versions only', () => {
  assert.deepEqual(parse('1.2.3'), { major: 1, minor: 2, patch: 3, pre: [] });
  assert.deepEqual(parse('v1.2.3-beta.1+build.5'), { major: 1, minor: 2, patch: 3, pre: ['beta', '1'] });
  assert.equal(parse('1.2'), null);
  assert.equal(parse('latest'), null);
  assert.equal(parse('https://example.com/pkg.tgz'), null);
  assert.equal(parse(undefined), null);
});

test('coerce fills in what OSV leaves out', () => {
  assert.deepEqual(coerce('0'), { major: 0, minor: 0, patch: 0, pre: [] });
  assert.deepEqual(coerce('1.2'), { major: 1, minor: 2, patch: 0, pre: [] });
  assert.equal(coerce('not-a-version'), null);
  assert.equal(format('1.2'), '1.2.0');
});

test('compare orders releases and prereleases', () => {
  assert.equal(compare('1.2.3', '1.2.3'), 0);
  assert.equal(compare('1.2.3', '1.10.0'), -1);
  assert.equal(compare('2.0.0', '1.99.99'), 1);
  assert.equal(compare('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compare('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compare('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  assert.equal(compare('1.0.0-1', '1.0.0-alpha'), -1);
  assert.ok(gt('4.17.21', '4.17.20'));
  assert.ok(lte('0', '0.0.1'));
  assert.throws(() => compare('x', '1.0.0'), TypeError);
});

test('maxVersion ignores what it cannot parse', () => {
  assert.equal(maxVersion(['1.2.3', 'nope', '1.10.0', '1.9.9']), '1.10.0');
  assert.equal(maxVersion([]), null);
});

test('diff names the part that changes', () => {
  assert.equal(diff('1.2.3', '2.0.0'), 'major');
  assert.equal(diff('1.2.3', '1.3.0'), 'minor');
  assert.equal(diff('1.2.3', '1.2.4'), 'patch');
  assert.equal(diff('1.2.3', '1.2.3'), 'none');
  assert.equal(diff('1.2.3-rc.1', '1.2.3'), 'prerelease');
});

test('satisfies understands npm ranges', () => {
  const cases = [
    ['1.2.3', '^1.2.0', true],
    ['2.0.0', '^1.2.0', false],
    ['0.2.5', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['0.0.4', '^0.0.3', false],
    ['1.9.0', '^1', true],
    ['0.9.0', '^0', true],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.9.9', '~1', true],
    ['1.2.3', '1.2.x', true],
    ['1.3.0', '1.2.x', false],
    ['1.3.0', '1.x', true],
    ['9.9.9', '*', true],
    ['9.9.9', '', true],
    ['1.2.3', '1.2.3', true],
    ['1.2.4', '1.2.3', false],
    ['1.2.3', '=1.2.3', true],
    ['1.5.0', '>=1.2.0 <2.0.0', true],
    ['2.0.0', '>=1.2.0 <2.0.0', false],
    ['1.5.0', '>= 1.2.0 < 2.0.0', true],
    ['1.3.0', '>1.2', true],
    ['1.2.9', '>1.2', false],
    ['1.2.9', '<=1.2', true],
    ['2.5.0', '1.0.0 - 2.9.9', true],
    ['2.5.0', '1.0.0 - 2', true],
    ['3.0.0', '1.0.0 - 2', false],
    ['3.1.0', '^1.0.0 || ^3.0.0', true],
    ['2.1.0', '^1.0.0 || ^3.0.0', false],
    ['6.7.3', '6.7.0', false],
    ['1.0.0-rc.1', '^1.0.0-rc.0', true],
    ['1.0.1-rc.1', '^1.0.0', false],
    ['1.0.0-rc.1', '*', false],
    ['1.4.0', 'npm:other-name@^1.2.0', true],
  ];
  for (const [version, range, expected] of cases) {
    assert.equal(satisfies(version, range), expected, `${version} in "${range}"`);
  }
});

test('satisfies returns null for ranges that are not semver', () => {
  for (const range of ['latest', 'workspace:*', 'file:../local', 'git+https://github.com/a/b.git', 'github:a/b']) {
    assert.equal(satisfies('1.0.0', range), null, range);
  }
  assert.equal(satisfies('not-a-version', '^1.0.0'), null);
});

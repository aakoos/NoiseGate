import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cvss3BaseScore, labelFromScore, resolveSeverity } from '../src/severity.js';

test('CVSS v3 base scores match the published calculator', () => {
  const cases = [
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8],
    ['CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H', 7.2],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L', 5.3],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 7.5],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10],
    ['CVSS:3.0/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H', 8.1],
    ['CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H', 7.8],
    ['CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N', 6.4],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0],
  ];
  for (const [vector, expected] of cases) assert.equal(cvss3BaseScore(vector), expected, vector);
});

test('unusable vectors give null, not a made-up number', () => {
  assert.equal(cvss3BaseScore('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'), null);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:L'), null);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), null);
  assert.equal(cvss3BaseScore(null), null);
});

test('labels follow the CVSS rating scale', () => {
  assert.equal(labelFromScore(9.8), 'critical');
  assert.equal(labelFromScore(9), 'critical');
  assert.equal(labelFromScore(8.9), 'high');
  assert.equal(labelFromScore(7), 'high');
  assert.equal(labelFromScore(6.9), 'moderate');
  assert.equal(labelFromScore(4), 'moderate');
  assert.equal(labelFromScore(3.9), 'low');
  assert.equal(labelFromScore(0), 'none');
});

test('resolveSeverity prefers a CVSS v3 vector', () => {
  const severity = resolveSeverity({
    id: 'GHSA-x',
    severity: [
      { type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' },
      { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' },
    ],
    database_specific: { severity: 'LOW' },
  });
  assert.deepEqual(severity, { score: 9.8, label: 'critical', vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', source: 'cvss3' });
});

test('resolveSeverity falls back to the database label, then to unknown', () => {
  const v4only = resolveSeverity({ id: 'GHSA-y', severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }], database_specific: { severity: 'HIGH' } });
  assert.equal(v4only.source, 'label');
  assert.equal(v4only.label, 'high');
  assert.equal(v4only.score, 8);
  assert.equal(resolveSeverity({ id: 'GHSA-z', database_specific: { severity: 'MODERATE' } }).label, 'moderate');
  assert.equal(resolveSeverity({ id: 'GHSA-m', database_specific: { severity: 'medium' } }).label, 'moderate');
  assert.deepEqual(resolveSeverity({ id: 'GHSA-q' }), { score: 5, label: 'unknown', vector: null, source: 'unknown' });
});

test('malware is always critical', () => {
  assert.deepEqual(resolveSeverity({ id: 'MAL-2025-1234' }), { score: 10, label: 'critical', vector: null, source: 'malware' });
});

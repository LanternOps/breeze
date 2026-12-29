// Run: node --test .github/scripts/fixable-findings.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { collect, render } from './fixable-findings.mjs';

const vuln = (over = {}) => ({
  VulnerabilityID: 'CVE-2026-1', PkgName: 'axios', InstalledVersion: '1.21.1', FixedVersion: '1.22.0',
  Severity: 'MEDIUM', PrimaryURL: 'https://avd.aquasec.com/nvd/cve-2026-1', ...over,
});
const report = (...vulns) => ({ SchemaVersion: 2, Results: [{ Target: 'pnpm-lock.yaml', Type: 'pnpm', Vulnerabilities: vulns }, { Target: 'empty' }] });

test('groups one package version found in several places into one row, at its highest severity', () => {
  const rows = collect([
    { source: 'repository', report: report(vuln(), vuln({ VulnerabilityID: 'CVE-2026-2', Severity: 'LOW' })) },
    { source: 'image-api', report: report(vuln({ Severity: 'HIGH' })) },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].severity, 'HIGH');
  assert.deepEqual(rows[0].advisories.map((a) => a.id), ['CVE-2026-1', 'CVE-2026-2']);
  assert.deepEqual(rows[0].sources, ['image-api', 'repository']);
});

test('sorts by severity, then by package', () => {
  const rows = collect([{ source: 'repository', report: report(
    vuln({ PkgName: 'b', Severity: 'LOW' }), vuln({ PkgName: 'c', Severity: 'MEDIUM' }), vuln({ PkgName: 'a', Severity: 'MEDIUM' }),
  ) }]);
  assert.deepEqual(rows.map((r) => r.pkg), ['a', 'c', 'b']);
});

test('leaves out findings without a fix', () => {
  assert.deepEqual(collect([{ source: 'repository', report: report(vuln({ FixedVersion: '' }), vuln({ FixedVersion: undefined })) }]), []);
});

test('renders names as code, so a scoped package never mentions a user, and escapes table syntax', () => {
  const text = render(collect([{ source: 'repository', report: report(vuln({ PkgName: '@scope/x|y`', FixedVersion: '1\n2' })) }]));
  assert.match(text, /\| `@scope\/x\\\|y` \|/);
  assert.match(text, /\| `1 2` \|/);
  assert.equal(text.trim().split('\n').length, 3);
});

test('links only https advisories', () => {
  const text = render(collect([{ source: 'repository', report: report(vuln({ PrimaryURL: 'javascript:alert(1)' })) }]));
  assert.doesNotMatch(text, /javascript/);
  assert.match(text, /CVE-2026-1/);
});

test('cuts a long table and says how many rows are missing', () => {
  const many = Array.from({ length: 900 }, (_, i) => vuln({ PkgName: `package-${String(i).padStart(4, '0')}` }));
  const text = render(collect([{ source: 'repository', report: report(...many) }]));
  assert.ok(text.length < 60_000, `${text.length} characters`);
  assert.match(text, /\d+ more/);
});

const dirWith = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'fixable-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'report.json'), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
};
const cli = (...args) => spawnSync(process.execPath, [new URL('./fixable-findings.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8' });

test('the CLI prints a table, or nothing when all expected reports are clean', () => {
  const red = cli(dirWith({ 'fixable-repository': report(vuln()), 'fixable-image-api': report() }), '2');
  assert.equal(red.status, 0, red.stderr);
  assert.match(red.stdout, /`axios`.*`1\.21\.1`.*`1\.22\.0`.*repository/);
  const clean = cli(dirWith({ 'fixable-repository': report(), 'fixable-image-api': { SchemaVersion: 2 } }), '2');
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout, '');
});

test('a missing or broken report is an error, never a clean result', () => {
  assert.equal(cli(dirWith({ 'fixable-repository': report() }), '2').status, 2);
  assert.equal(cli(dirWith({ 'fixable-repository': 'not json', 'fixable-image-api': report() }), '2').status, 2);
  assert.equal(cli(dirWith({ 'fixable-repository': [], 'fixable-image-api': report() }), '2').status, 2);
  assert.equal(cli(join(tmpdir(), 'no-such-dir-xyz'), '1').status, 2);
  assert.equal(cli(dirWith({ 'fixable-repository': report() })).status, 2);
});

const workflow = readFileSync(new URL('../workflows/security.yml', import.meta.url), 'utf8');
const job = (id) => workflow.split(/^(?=  [a-z][a-z0-9-]*:$)/m).find((text) => text.startsWith(`  ${id}:\n`));
const steps = (text) => text.split(/^(?=      - )/m).slice(1);
const DAILY = "if: ${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' }}";
const REPORTS = {
  'trivy-fs-scan': { artifact: 'fixable-repository', target: "scan-type: 'fs'", ignore: "trivyignores: '.github/trivy-report.trivyignore'" },
  'trivy-image-scan': {
    artifact: 'fixable-image-${{ matrix.image }}',
    target: "image-ref: 'breeze-${{ matrix.image }}:security-scan'",
    ignore: "trivyignores: ${{ matrix.trivyignores || '.github/trivy-report.trivyignore' }}",
  },
};

for (const [id, { artifact, target, ignore }] of Object.entries(REPORTS)) {
  test(`security.yml: ${id} reports every severity after its blocking scan, on the daily run of main only`, () => {
    const all = steps(job(id));
    const report = all.findIndex((step) => step.includes('name: Report findings that have a fix'));
    const gate = all.findLastIndex((step) => step.includes("exit-code: '1'"));
    assert.ok(gate >= 0 && gate < report, `gate at ${gate}, report at ${report}`);
    for (const line of [DAILY, target, ignore, "severity: 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL'", 'ignore-unfixed: true', "format: 'json'", "output: 'fixable.json'", "exit-code: '0'"]) {
      assert.ok(all[report].includes(line), `the report step needs: ${line}`);
    }
    const upload = all.slice(report + 1);
    assert.equal(upload.length, 1);
    for (const line of [DAILY, `name: ${artifact}\n`, 'path: fixable.json', 'if-no-files-found: error']) {
      assert.ok(upload[0].includes(line), `the upload step needs: ${line}`);
    }
  });
}

// With one shared group, a merge to main during the daily run cancelled it, and
// that day had no report (3 of 30 days up to 2026-12-28).
test('security.yml: the daily run has its own concurrency group', () => {
  assert.match(workflow, /^concurrency:\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\$\{\{ github\.event_name == 'schedule' && '-daily' \|\| '' \}\}\n  cancel-in-progress: true$/m);
});

test('security.yml: the issue job runs on the daily run only and expects one report per image plus the lock files', () => {
  assert.match(job('trivy-image-scan'), /outputs:\n      images: \$\{\{ strategy\.job-total \}\}/);
  const text = job('fixable-findings-issue');
  for (const line of [
    `\n    ${DAILY}`,
    'needs: [trivy-fs-scan, trivy-image-scan]',
    'pattern: fixable-*',
    'path: ${{ runner.temp }}/fixable',
    'IMAGE_COUNT: ${{ needs.trivy-image-scan.outputs.images }}',
    'fixable-findings.mjs "${RUNNER_TEMP}/fixable" "$(( ${IMAGE_COUNT:-0} + 1 ))"',
  ]) assert.ok(text.includes(line), `the issue job needs: ${line}`);
  assert.equal(workflow.split('\n').filter((line) => /^\s+issues: write/.test(line)).length, 2, 'npm-audit-issue and fixable-findings-issue');
});

test('the report ignore file hides nothing', () => {
  const text = readFileSync(new URL('../trivy-report.trivyignore', import.meta.url), 'utf8');
  assert.deepEqual(text.split('\n').filter((line) => line.trim() && !line.startsWith('#')), []);
});

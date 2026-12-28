// Self-tests for Security Scanning guards that must fail CLOSED (#8283):
//   - scripts/security/check-go-version-pins.sh  (a deleted pin must not pass)
//   - scripts/security/run-govulncheck.sh        (an empty scan must not pass)
//   - scripts/security/check-customer-pii.sh     (a scan error must not pass)
// and the Dependabot cooldown rule in check-supply-chain-hardening.sh
// (--check-dependabot-cooldown: a missing, short or exempting cooldown must
// not pass).
//
// Each case builds a throwaway repo layout (the scripts resolve everything
// relative to their own location), runs a COPY of the real script, and mutates
// the scratch copy. The real files are never touched.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'security-guards-selftest-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
const scratch = () => {
  const dir = join(tmp, `case-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const copyIn = (root, rel) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  cpSync(join(REPO_ROOT, rel), join(root, rel), { recursive: true });
};

// ------------------------------------------------------------- customer PII
const PII_SCRIPT = 'scripts/security/check-customer-pii.sh';
// Assemble negative fixtures so this file also passes the real scan.
const rejected = ['MiXeD+Tag', 'notExample.COM'].join('@');
const subdomain = ['X', 'Sub.GitHub.COM'].join('@');

function piiRepo(files) {
  const root = scratch();
  copyIn(root, PII_SCRIPT);
  // Don't inherit a parent worktree or staging index from a Git hook.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  }
  for (const args of [['init', '--quiet'], ['add', '--force', '.']]) {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return {
    root,
    run: () => spawnSync('bash', [join(root, PII_SCRIPT)], {
      env: { ...env, PATH: root + delimiter + env.PATH }, encoding: 'utf8',
    }),
  };
}

test('PII guard accepts zero matches and ignores untracked, binary and excluded paths', () => {
  const { root, run } = piiRepo({
    'apps/plain.txt': 'no mail',
    'apps/image.svg': rejected,
    'agent/breeze-backup': rejected,
    'packages/binary': '\0' + rejected,
    'outside.txt': rejected,
  });
  writeFileSync(join(root, 'apps/untracked.txt'), rejected);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /customer-pii guard: OK/);
});

test('PII guard keeps case-insensitive suffix, exact host and extension exceptions', () => {
  const { run } = piiRepo({
    'docs/sample.txt': 'USER@Sub.ExAmPlE.COM user@GITHUB.com icon@2x.PNG hello@a.TEST',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /customer-pii guard: OK/);
});

test('PII guard reports original hits in order, including duplicates and delimiters in paths', () => {
  const { run } = piiRepo({
    'apps/a:b @file.txt': `header\n${rejected} safe@example.com ${subdomain} ${rejected}`,
    'scripts/sample': subdomain,
  });
  const result = run();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.stderr.split('---\n')[1].trimEnd().split('\n'), [
    `  apps/a:b @file.txt:2:${rejected}`,
    `  apps/a:b @file.txt:2:${subdomain}`,
    `  apps/a:b @file.txt:2:${rejected}`,
    `  scripts/sample:1:${subdomain}`,
  ]);
  assert.match(result.stderr, /4 disallowed email domain reference/);
});

for (const [tool, status] of [['git', 128], ['awk', 1]]) {
  test(`PII guard fails closed when ${tool} exits ${status}`, () => {
    const { root, run } = piiRepo({ 'apps/mail.txt': rejected });
    writeFileSync(join(root, tool), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 });
    const result = run();
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /customer-pii guard: scan failed/);
  });
}

// ---------------------------------------------------------------- pin check
const PIN_SCRIPT = 'scripts/security/check-go-version-pins.sh';
const PIN_FILES = [
  PIN_SCRIPT,
  'agent/go.mod',
  '.github/workflows',
  'apps/docs/src/content/docs/agents/building.mdx',
  'apps/docs/src/content/docs/getting-started/prerequisites.mdx',
  // #6263 W03a: the API images build breeze-yarac from agent/ sources.
  'apps/api/Dockerfile',
  'docker/Dockerfile.api',
  // #10306: the dev API image builds it too, so dev stacks can publish rules.
  'docker/Dockerfile.api.dev',
  // #6263 W03b: the built-in YARA pack filter is its own Go module.
  'scripts/security/yara-pack/go.mod',
];

function pinLayout() {
  const root = scratch();
  for (const rel of PIN_FILES) copyIn(root, rel);
  return root;
}
const runPins = (root) =>
  spawnSync('bash', [join(root, PIN_SCRIPT)], { encoding: 'utf8' });

// Remove every line matching `re` from a scratch workflow file.
function stripLines(root, workflow, re) {
  const p = join(root, '.github/workflows', workflow);
  const before = readFileSync(p, 'utf8');
  const stripped = before.split('\n').filter((l) => !re.test(l)).join('\n');
  assert.notEqual(stripped, before, `fixture precondition: ${workflow} had no line matching ${re}`);
  writeFileSync(p, stripped);
}

test('pin check passes on an unmodified copy of the repo', () => {
  const r = runPins(pinLayout());
  assert.equal(r.status, 0, r.stderr);
});

for (const wf of ['ci.yml', 'security.yml', 'release.yml', 'dev-build-agent.yml', 'yara-pack.yml']) {
  test(`pin check fails when ${wf} loses its GO_VERSION declaration`, () => {
    const root = pinLayout();
    stripLines(root, wf, /^\s*GO_VERSION:/);
    const r = runPins(root);
    assert.notEqual(r.status, 0, 'deleted GO_VERSION must not pass');
    assert.match(r.stderr, new RegExp(`${wf.replace('.', '\\.')} declares no GO_VERSION`));
  });
}

// Rewrite a scratch copy of a repo file (not only workflows).
function rewriteFile(root, rel, re, replacement) {
  const p = join(root, rel);
  const before = readFileSync(p, 'utf8');
  const changed = before.replace(re, replacement);
  assert.notEqual(changed, before, `fixture precondition: ${rel} had no text matching ${re}`);
  writeFileSync(p, changed);
}

test('pin check fails when a Dockerfile golang stage drifts from agent/go.mod', () => {
  const root = pinLayout();
  rewriteFile(root, 'apps/api/Dockerfile', /golang:\d+\.\d+\.\d+-alpine@/, 'golang:1.25.12-alpine@');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apps\/api\/Dockerfile golang:1\.25\.12 !=/);
});

test('pin check fails when a Dockerfile golang stage loses its digest pin', () => {
  const root = pinLayout();
  rewriteFile(root, 'docker/Dockerfile.api', /(golang:\d+\.\d+\.\d+-alpine)@sha256:[0-9a-f]{64}/, '$1');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /docker\/Dockerfile\.api golang stage is not a digest-pinned/);
});

test('pin check fails when a Dockerfile loses its golang stage entirely', () => {
  const root = pinLayout();
  rewriteFile(root, 'apps/api/Dockerfile', /^FROM .*golang:.*$/m, 'FROM scratch AS yarac');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apps\/api\/Dockerfile has no golang build stage/);
});

test('pin check fails when the YARA pack go.mod drifts from agent/go.mod', () => {
  const root = pinLayout();
  rewriteFile(root, 'scripts/security/yara-pack/go.mod', /^go \d+\.\d+\.\d+$/m, 'go 1.25.12');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /scripts\/security\/yara-pack\/go\.mod go 1\.25\.12 !=/);
});

test('pin check fails when the YARA pack go.mod loses its go directive', () => {
  const root = pinLayout();
  rewriteFile(root, 'scripts/security/yara-pack/go.mod', /^go \d+\.\d+\.\d+$/m, '');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /scripts\/security\/yara-pack\/go\.mod has no fully-qualified/);
});

test('pin check fails when codeql.yml loses its literal go-version', () => {
  const root = pinLayout();
  stripLines(root, 'codeql.yml', /^\s*go-version:/);
  const r = runPins(root);
  assert.notEqual(r.status, 0, 'deleted codeql go-version must not pass');
  assert.match(r.stderr, /codeql\.yml declares no literal go-version/);
});

// Replace a matching line's text in a scratch workflow file.
function rewrite(root, workflow, re, replacement) {
  const p = join(root, '.github/workflows', workflow);
  const before = readFileSync(p, 'utf8');
  const changed = before.replace(re, replacement);
  assert.notEqual(changed, before, `fixture precondition: ${workflow} had no text matching ${re}`);
  writeFileSync(p, changed);
}

test('pin check fails when a GO_VERSION drifts from agent/go.mod', () => {
  const root = pinLayout();
  rewrite(root, 'release.yml', /^(\s*GO_VERSION:\s*)'[^']+'/m, "$1'1.25.12'");
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /release\.yml GO_VERSION=1\.25\.12 !=/);
});

test('pin check fails when codeql.yml literal go-version drifts', () => {
  const root = pinLayout();
  rewrite(root, 'codeql.yml', /^(\s*go-version:\s*)'[^']+'/m, "$1'1.25.12'");
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /codeql\.yml hard-codes go-version: 1\.25\.12/);
});

test('pin check fails when codeql.yml go-version is only a template', () => {
  const root = pinLayout();
  rewrite(root, 'codeql.yml', /^(\s*go-version:\s*)'[^']+'/m, '$1${{ env.GO_VERSION }}');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /codeql\.yml declares no literal go-version/);
});

test('pin check fails when a go-version template does not read env.GO_VERSION', () => {
  const root = pinLayout();
  rewrite(root, 'ci.yml', /go-version: \$\{\{ env\.GO_VERSION \}\}/, 'go-version: ${{ env.GOVERSION }}');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ci\.yml go-version templates something other than/);
});

test('pin check fails on a two-part go directive in agent/go.mod', () => {
  const root = pinLayout();
  writeFileSync(join(root, 'agent/go.mod'), 'module x\n\ngo 1.26\n');
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /fully-qualified/);
});

test('pin check fails when a required workflow file is missing', () => {
  const root = pinLayout();
  rmSync(join(root, '.github/workflows/release.yml'));
  const r = runPins(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /release\.yml/);
});

// ------------------------------------------------------------- govulncheck
const VULN_SCRIPT = 'scripts/security/run-govulncheck.sh';

// Layout with a fake `govulncheck` on PATH that prints `output` and exits `code`.
function vulnLayout(output, code = 0) {
  const root = scratch();
  copyIn(root, VULN_SCRIPT);
  writeFileSync(join(root, 'scripts/security/govulncheck-allowlist.txt'), '# empty\n');
  mkdirSync(join(root, 'agent'), { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const payload = join(root, 'payload.json');
  writeFileSync(payload, output);
  writeFileSync(join(bin, 'govulncheck'), `#!/usr/bin/env bash\ncat "${payload}"\nexit ${code}\n`);
  chmodSync(join(bin, 'govulncheck'), 0o755);
  return { root, bin };
}
const runVuln = ({ root, bin }) =>
  spawnSync('bash', [join(root, VULN_SCRIPT)], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
  });

const CONFIG = JSON.stringify({ config: { protocol_version: 'v1.0.0', scanner_name: 'govulncheck' } });
const FINDING = JSON.stringify({
  finding: { osv: 'GO-2099-0001', trace: [{ package: 'x', function: 'F' }, { package: 'agent', function: 'G' }] },
});

test('govulncheck wrapper fails on exit-0 empty output', () => {
  const r = runVuln(vulnLayout(''));
  assert.notEqual(r.status, 0, 'empty output must not read as a clean scan');
  assert.match(r.stderr, /produced no output/);
  assert.doesNotMatch(r.stdout, /no unallowlisted/);
});

test('govulncheck wrapper fails on output with no config record', () => {
  const r = runVuln(vulnLayout('{"progress":{"message":"hi"}}\n'));
  assert.notEqual(r.status, 0, 'output without a config record must not pass');
  assert.match(r.stderr, /no config record/);
  assert.doesNotMatch(r.stdout, /no unallowlisted/);
});

test('govulncheck wrapper fails on output that is not JSON', () => {
  const r = runVuln(vulnLayout('govulncheck: not json\n'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no config record/);
  assert.doesNotMatch(r.stdout, /no unallowlisted/);
});

test('govulncheck wrapper passes a real-shaped clean scan', () => {
  const r = runVuln(vulnLayout(`${CONFIG}\n`));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no unallowlisted/);
});

test('govulncheck wrapper still fails an unallowlisted symbol-level finding', () => {
  const r = runVuln(vulnLayout(`${CONFIG}\n${FINDING}\n`));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /GO-2099-0001/);
});

test('govulncheck wrapper honors the allowlist and warns on stale entries', () => {
  const l = vulnLayout(`${CONFIG}\n${FINDING}\n`);
  writeFileSync(
    join(l.root, 'scripts/security/govulncheck-allowlist.txt'),
    'GO-2099-0001\nGO-2099-9999\n',
  );
  const r = runVuln(l);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ALLOWLISTED GO-2099-0001/);
  assert.match(r.stdout, /WARN stale allowlist entry GO-2099-9999/);
});

test('govulncheck wrapper ignores a finding with no symbol-level trace', () => {
  const pkgOnly = JSON.stringify({ finding: { osv: 'GO-2099-0002', trace: [{ package: 'x' }] } });
  const r = runVuln(vulnLayout(`${CONFIG}\n${pkgOnly}\n`));
  assert.equal(r.status, 0, r.stderr);
});

test('govulncheck wrapper propagates a non-zero govulncheck exit', () => {
  const r = runVuln(vulnLayout(`${CONFIG}\n`, 3));
  assert.notEqual(r.status, 0);
});

// ------------------------------------------------- Dependabot cooldown check
// check-supply-chain-hardening.sh --check-dependabot-cooldown <file> runs only
// the cooldown rule, against a scratch copy of the real .github/dependabot.yml.
const HARDENING_SCRIPT = 'scripts/security/check-supply-chain-hardening.sh';
const DEPENDABOT = '.github/dependabot.yml';

function dependabotLayout() {
  const root = scratch();
  copyIn(root, HARDENING_SCRIPT);
  copyIn(root, DEPENDABOT);
  return root;
}
const runCooldown = (root) =>
  spawnSync('bash', [join(root, HARDENING_SCRIPT), '--check-dependabot-cooldown', join(root, DEPENDABOT)], {
    encoding: 'utf8',
  });

// Insert `block` (lines) before the first line equal to `anchor`; returns the
// 1-based line number of the block's first line in the rewritten file.
function insertBefore(root, anchor, block) {
  const p = join(root, DEPENDABOT);
  const lines = readFileSync(p, 'utf8').split('\n');
  const at = lines.indexOf(anchor);
  assert.notEqual(at, -1, `fixture precondition: ${DEPENDABOT} has no line ${JSON.stringify(anchor)}`);
  lines.splice(at, 0, ...block);
  writeFileSync(p, lines.join('\n'));
  return at + 1;
}
const GOMOD_ANCHOR = '  - package-ecosystem: "gomod"';
const NPM_ROOT_COOLDOWN = '      default-days: 3';
// 1-based line of the first `  - package-ecosystem: "npm"` entry (the root npm entry).
const npmRootLine = () =>
  readFileSync(join(REPO_ROOT, DEPENDABOT), 'utf8').split('\n').indexOf('  - package-ecosystem: "npm"') + 1;

test('cooldown check passes on an unmodified copy of dependabot.yml', () => {
  const r = runCooldown(dependabotLayout());
  assert.equal(r.status, 0, r.stderr);
});

test('cooldown check fails when an entry loses its cooldown', () => {
  const root = dependabotLayout();
  rewriteFile(root, DEPENDABOT, /(package-ecosystem: "gomod"\n(?:.*\n)*?)    cooldown:\n      default-days: 3\n/, '$1');
  const r = runCooldown(root);
  assert.notEqual(r.status, 0, 'an entry with no cooldown must not pass');
  assert.match(r.stderr, /gomod entry \(line \d+\): no cooldown block/);
});

test('cooldown check fails when default-days is below 3', () => {
  const root = dependabotLayout();
  rewriteFile(root, DEPENDABOT, /(package-ecosystem: "docker-compose"\n(?:.*\n)*?)      default-days: 3\n/, '$1      default-days: 1\n');
  const r = runCooldown(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /docker-compose entry \(line \d+\): default-days: 1 at line \d+ is below 3/);
});

test('cooldown check fails on an entry whose first key is not package-ecosystem', () => {
  const root = dependabotLayout();
  const line = insertBefore(root, GOMOD_ANCHOR, [
    '  - directory: "/apps/portal"',
    '    package-ecosystem: "npm"',
    '    schedule:',
    '      interval: "weekly"',
    '',
  ]);
  const r = runCooldown(root);
  assert.notEqual(r.status, 0, 'a reordered entry with no cooldown must not fold into the entry above');
  assert.match(r.stderr, new RegExp(`npm entry \\(line ${line}\\): no cooldown block`));
});

test('cooldown check fails on an entry with no package-ecosystem key', () => {
  const root = dependabotLayout();
  const line = insertBefore(root, GOMOD_ANCHOR, [
    '  - directory: "/apps/portal"',
    '    schedule:',
    '      interval: "weekly"',
    '',
  ]);
  const r = runCooldown(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`\\(unknown ecosystem\\) entry \\(line ${line}\\): no cooldown block`));
});

for (const [key, value] of [['semver-patch-days', 0], ['semver-minor-days', 1], ['semver-major-days', 2]]) {
  test(`cooldown check fails when ${key} is below 3 next to default-days: 3`, () => {
    const root = dependabotLayout();
    rewriteFile(root, DEPENDABOT, new RegExp(`^${NPM_ROOT_COOLDOWN}$`, 'm'), `${NPM_ROOT_COOLDOWN}\n      ${key}: ${value}`);
    const r = runCooldown(root);
    assert.notEqual(r.status, 0, `${key}: ${value} must not pass`);
    assert.match(r.stderr, new RegExp(`npm entry \\(line ${npmRootLine()}\\): ${key}: ${value} at line \\d+ is below 3`));
  });
}

for (const key of ['exclude', 'include']) {
  test(`cooldown check fails on a cooldown ${key} list`, () => {
    const root = dependabotLayout();
    rewriteFile(root, DEPENDABOT, new RegExp(`^${NPM_ROOT_COOLDOWN}$`, 'm'), `${NPM_ROOT_COOLDOWN}\n      ${key}:\n        - "left-pad"`);
    const r = runCooldown(root);
    assert.notEqual(r.status, 0, `a cooldown ${key} list must not pass`);
    assert.match(r.stderr, new RegExp(`npm entry \\(line ${npmRootLine()}\\): cooldown ${key}: at line \\d+ is not allowed`));
  });
}

test('fixture precondition: scripts exist in the real repo', () => {
  assert.ok(existsSync(join(REPO_ROOT, PIN_SCRIPT)));
  assert.ok(existsSync(join(REPO_ROOT, VULN_SCRIPT)));
  assert.ok(existsSync(join(REPO_ROOT, HARDENING_SCRIPT)));
});

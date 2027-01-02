import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), '../..'));
const scripts = join(REPO_ROOT, '.github/scripts');
const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
const job = (name) => {
  const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:|$(?![\\s\\S]))`, 'm'));
  assert.ok(match, `Missing job ${name}`);
  return match[1];
};
const classify = (paths, pr = false, dir = scripts) => {
  const run = spawnSync('bash', [join(dir, 'classify-pr-paths.sh'), ...(pr ? ['--pull-request'] : [])], {
    encoding: 'utf8', input: paths.join('\n') + (paths.length ? '\n' : ''),
  });
  assert.equal(run.status, 0, run.stderr);
  return { ...Object.fromEntries(run.stdout.trim().split('\n').map((line) => line.split('='))), stderr: run.stderr };
};
const classifyPr = (paths, dir) => classify(paths, true, dir);
const entries = (file) => readFileSync(join(scripts, file), 'utf8').split('\n').map((l) => l.split('#')[0].trim()).filter(Boolean);
const withPolicies = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-selection-'));
  try {
    for (const file of ['classify-pr-paths.sh', 'path-reader-map.txt', 'qemu-gate-paths.txt']) {
      if (existsSync(join(scripts, file))) copyFileSync(join(scripts, file), join(dir, file));
    }
    return fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

const REQUIRED_FLOOR = `apps/api/migrations/
apps/api/src/db/
apps/api/src/services/tenantCascade.ts
apps/api/src/services/orgMergeRegistry.ts
apps/api/src/services/tenantExportPolicy.ts
apps/api/src/services/tenantExportPolicyRegistry.ts
apps/api/src/__tests__/
apps/api/vitest.integration.config.ts
apps/api/vitest.config.rls.ts
apps/api/vitest.config.rls-coverage.ts
apps/api/vitest.config.request-db-role.ts
apps/api/vitest.config.integration-suite-coverage.ts
apps/api/vitest.config.site-scope-coverage.ts
ee/
packages/
package.json
pnpm-lock.yaml
pnpm-workspace.yaml
.npmrc
.node-version
.nvmrc
patches/
docker-compose.test.yml
docker/
.github/workflows/ci.yml
.github/scripts/`.split('\n');

test('floor file: every required entry is present', () => {
  const floor = entries('integration-floor-paths.txt');
  for (const path of REQUIRED_FLOOR) assert.ok(floor.includes(path), path);
});
test('floor file: every entry exists in the tree', () => {
  for (const path of entries('integration-floor-paths.txt')) {
    assert.ok(existsSync(join(REPO_ROOT, path)), path);
    assert.equal(statSync(join(REPO_ROOT, path)).isDirectory(), path.endsWith('/'), path);
  }
});
test('floor file: every entry classifies integration=true on a PR', () => {
  for (const path of entries('integration-floor-paths.txt')) {
    const out = classifyPr([path.endsWith('/') ? `${path}probe.ts` : path]);
    assert.equal(out.integration, 'true', path);
    assert.equal(out.code, 'true', path);
  }
});
for (const script of ['prepare-integration.sh', 'run-integration-pair.py']) {
  test(`a PR changing only ${script} schedules integration-test`, () => {
    const { code, app, integration } = classifyPr([`.github/scripts/${script}`]);
    assert.deepEqual([code, app, integration], ['true', 'true', 'true']);
  });
}
test('floor: applied independently of the exclusion rules', () => withPolicies((dir) => {
  writeFileSync(join(dir, 'integration-floor-paths.txt'), 'apps/web/src/floor-probe.ts\n');
  assert.equal(classifyPr(['apps/web/src/floor-probe.ts'], dir).integration, 'true');
  assert.equal(classifyPr(['apps/web/src/other.ts'], dir).integration, 'false');
}));
test('floor: missing or empty file disables the PR gate (fail-closed)', () => withPolicies((dir) => {
  for (const content of [null, '# nothing pinned\n']) {
    if (content !== null) writeFileSync(join(dir, 'integration-floor-paths.txt'), content);
    const out = classifyPr(['apps/web/src/x.ts'], dir);
    assert.equal(out.integration, 'true');
    assert.match(out.stderr, /integration-floor-paths/);
  }
}));
test('floor: changes nothing without --pull-request and nothing on a docs path', () => {
  assert.equal(classify(['apps/api/migrations/x.sql']).integration, 'true');
  assert.equal(classifyPr(['apps/api/README.md']).integration, 'false');
});
test('lint runs this suite', () => {
  assert.match(job('lint'), /^        run: node --test --test-timeout=\d+ \.github\/scripts\/ci-pr-selection\.test\.mjs$/mu);
});

const trackedFiles = (...patterns) => {
  const run = spawnSync('git', ['ls-files', '--', ...patterns], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split('\n').filter(Boolean);
};
test('install inputs: every tracked workspace manifest and install input classifies integration=true on a PR', () => {
  const files = trackedFiles('apps/*/package.json', 'packages/*/package.json', 'ee/*/package.json', 'package.json',
    'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.nvmrc', '.node-version', 'patches/*');
  assert.ok(files.length >= 20);
  for (const file of files) assert.equal(classifyPr([file]).integration, 'true', file);
  for (const dir of ['apps/web', 'apps/mobile', 'packages/shared', 'ee/workspace', 'nested/deep']) {
    for (const file of ['.npmrc', '.nvmrc', '.node-version']) {
      assert.equal(classifyPr([`${dir}/${file}`]).integration, 'true', `${dir}/${file}`);
    }
  }
});
test('install inputs: a manifest change still sets api and integration never exceeds api', () => {
  const out = classifyPr(['apps/web/package.json']);
  assert.equal(out.api, 'true');
  assert.equal(out.integration, 'true');
});
test('apps/docs/package.json is a manifest, not documentation', () => {
  const out = classifyPr(['apps/docs/package.json']);
  for (const flag of ['code', 'docs', 'app', 'api', 'integration']) assert.equal(out[flag], 'true', flag);
  for (const flag of ['web', 'portal', 'addins', 'm365', 'rust', 'agent_code']) assert.equal(out[flag], 'false', flag);
  assert.equal(classifyPr(['apps/docs/src/content/docs/x.mdx']).code, 'false');
});
test('a non-manifest app file still does not run integration', () => {
  for (const file of ['apps/web/src/x.ts', 'apps/m365-communications-executor/Dockerfile', 'apps/mobile/src/App.tsx']) {
    assert.equal(classifyPr([file]).integration, 'false', file);
  }
});

const readerMap = () => entries('path-reader-map.txt').map((line) => {
  const [test, pattern] = line.split(/\s+/u);
  return { test, pattern };
});
const bashMatches = (pattern, paths) => {
  const run = spawnSync('bash', ['-c', 'while IFS= read -r p; do [[ "$p" == $1 ]] && printf "%s\\n" "$p"; done; exit 0', 'match', pattern], {
    encoding: 'utf8', input: paths.join('\n') + '\n', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split('\n').filter(Boolean);
};
const classificationCache = new Map();
const cachedClassify = (path) => {
  if (!classificationCache.has(path)) classificationCache.set(path, classify([path]));
  return classificationCache.get(path);
};
test('reader map: every row names an existing test and matches tracked docs-classified paths', () => {
  const tracked = trackedFiles();
  const map = readerMap();
  assert.ok(map.length >= 9);
  for (const row of map) {
    assert.match(row.test, /\.test\.(ts|tsx|mjs)$/u);
    assert.ok(existsSync(join(REPO_ROOT, row.test)), row.test);
    const matches = bashMatches(row.pattern, tracked);
    assert.ok(matches.length, `dead map row: ${row.test} ${row.pattern}`);
    for (const path of matches) {
      const out = cachedClassify(path);
      // The Go pin check reads code paths too (#12687); its rows are asserted by the pin-check test below.
      if (row.test === 'scripts/security/check-security-guards.test.mjs' && !row.pattern.startsWith('apps/docs/')) continue;
      assert.equal(out.docs, 'true', path);
      if (path !== 'apps/docs/package.json') assert.equal(out.code, 'false', path);
    }
  }
});
test('reader map scan: every docs path a test reads by literal path is declared', () => {
  const tracked = trackedFiles();
  const trackedSet = new Set(tracked);
  const directories = new Map();
  for (const file of tracked) {
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) {
      if (!directories.has(dir)) directories.set(dir, []);
      directories.get(dir).push(file);
    }
  }
  // Fixture file names that collide with tracked root docs: these tests create
  // README.md / CLAUDE.md in a temporary tree (or a mocked git tree listing);
  // nothing is read from the repository.
  const exemptions = {
    'ee/workspace/src/__tests__/support/provisionTestDb.test.ts': ['README.md'],
    'apps/api/src/jobs/wingetIndexSyncWorker.test.ts': ['README.md'],
    'apps/api/src/services/aiModels/prepareSdkChild.test.ts': ['CLAUDE.md'],
    // Reads its own directory's README.md (scripts/ci-shepherd/), not the root one.
    'scripts/ci-shepherd/packaging.test.mjs': ['README.md'],
  };
  const map = readerMap();
  const findings = new Set();
  const missing = new Set();
  for (const file of tracked.filter((p) => /^(?:(?:apps|packages|ee)\/[^/]+\/src\/|scripts\/).*\.test\.(ts|tsx|mjs)$/u.test(p))) {
    for (const line of readFileSync(join(REPO_ROOT, file), 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*|\/\*|#)/u.test(line)) continue;
      for (const match of line.matchAll(/(['"`])([^'"`\n]+)\1/gu)) {
        const literal = match[2];
        if (exemptions[file]?.includes(literal)) continue;
        const candidates = [literal];
        if (/^\.\.?\//u.test(literal)) candidates.push(normalize(join(dirname(file), literal)).replace(/\/$/u, ''));
        for (const path of candidates) {
          if (!trackedSet.has(path) && !directories.has(path)) continue;
          const out = cachedClassify(path);
          if (out.code !== 'false' || out.docs !== 'true') continue;
          findings.add(file);
          // A directory read must cover every tracked descendant, not just one file.
          const targets = directories.get(path) ?? [path];
          const covered = new Set(map.filter((r) => r.test === file).flatMap((r) => bashMatches(r.pattern, targets)));
          if (targets.some((target) => !covered.has(target))) missing.add(`${file} reads ${path}`);
        }
      }
    }
  }
  for (const file of [
    'apps/web/src/components/devices/time/timeSyncDocs.test.ts', 'apps/api/src/config/turnPeerRestrictions.test.ts',
    'apps/api/src/config/envReadComposeCoverage.test.ts', 'apps/api/src/config/redisEvictionPolicyDocs.test.ts',
    'scripts/agents/build-agents-md.test.mjs', 'scripts/security/check-security-guards.test.mjs',
  ]) assert.ok(findings.has(file), `vacuous scan: ${file}`);
  assert.deepEqual([...missing], []);
});
test('classifier: mapped docs name their sorted readers; unmapped docs and code have none', () => {
  const out = classify(['apps/docs/src/content/docs/deploy/turn-server.mdx']);
  assert.equal(out.code, 'false');
  assert.equal(out.docs, 'true');
  assert.equal(out.path_readers, 'true');
  assert.equal(out.reader_tests, 'apps/api/src/config/redisEvictionPolicyDocs.test.ts apps/api/src/config/turnPeerRestrictions.test.ts apps/api/src/services/aiToolsDocs.test.ts apps/api/src/system/connections/registry.test.ts apps/web/src/lib/__tests__/alertingDocs.test.ts apps/web/src/lib/__tests__/maturityDocs.test.ts packages/shared/src/utils/docsMapping.test.ts');
  for (const file of ['docs/guide.md', 'apps/api/src/index.ts']) {
    const other = classify([file]);
    assert.equal(other.path_readers, 'false');
    assert.equal(other.reader_tests, '');
  }
  assert.equal(classify(['CLAUDE.md']).reader_tests, 'scripts/agents/build-agents-md.test.mjs');
  assert.equal(classify(['CLAUDE.md', 'AGENTS.md', 'CLAUDE.md']).reader_tests, 'scripts/agents/build-agents-md.test.mjs');
  // README.md is read by bootstrapDocs.test.ts; the fixture-name collisions are exempted in the scan below.
  assert.equal(classify(['README.md']).reader_tests, 'apps/api/src/db/bootstrapDocs.test.ts');
});
test('classifier: empty list fails closed to path_readers=true with an empty reader list', () => {
  const out = classify([]);
  assert.equal(out.path_readers, 'true');
  assert.equal(out.reader_tests, '');
});
test('classifier: missing or empty reader map fails closed with an empty list, exit 0', () => withPolicies((dir) => {
  rmSync(join(dir, 'path-reader-map.txt'), { force: true });
  for (const content of [null, '# empty\n']) {
    if (content !== null) writeFileSync(join(dir, 'path-reader-map.txt'), content);
    const out = classify(['docs/guide.md'], false, dir);
    assert.equal(out.path_readers, 'true');
    assert.equal(out.reader_tests, '');
    assert.match(out.stderr, /path-reader-map/);
  }
}));
test('classifier: --pull-request does not change reader outputs', () => {
  for (const files of [[], ['CLAUDE.md'], ['docs/guide.md'], ['apps/docs/src/content/docs/deploy/turn-server.mdx']]) {
    for (const flag of ['path_readers', 'reader_tests']) assert.equal(classifyPr(files)[flag], classify(files)[flag]);
  }
});
const summary = job('ci-success');
const summaryScript = summary.split('        run: |\n')[1].split('\n')
  .filter((line) => line.startsWith('          ')).map((line) => line.slice(10)).join('\n');
const allResults = (value) => Object.fromEntries([...summary.matchAll(/^          (\w+_RESULT):/gmu)].map((m) => [m[1], value]));
const triState = (flag, rv) => new RegExp(
  `\\{ \\[\\[ "\\$\\{${flag}\\}" == "true" \\]\\] && \\[\\[ "\\$\\{${rv}\\}" != "success" \\]\\]; \\} \\|\\| \\\\\\n\\s*`
  + `\\{ \\[\\[ "\\$\\{${flag}\\}" != "true" \\]\\] && \\[\\[ "\\$\\{${flag}\\}" != "false" \\]\\]; \\} \\|\\| \\\\\\n\\s*`
  + `\\{ \\[\\[ "\\$\\{${flag}\\}" == "false" \\]\\] && \\[\\[ "\\$\\{${rv}\\}" != "skipped" \\]\\]; \\}`, 'u');
const runSummary = (env) => spawnSync('bash', ['-e', '-c', summaryScript], { encoding: 'utf8', env: { ...process.env, ...env } });
test('changes exposes reader outputs and the merge-group fallback turns readers on with an empty list', () => {
  for (const flag of ['path_readers', 'reader_tests']) assert.ok(job('changes').includes(flag + ': ${{ steps.classify.outputs.' + flag + ' }}'));
  assert.match(job('changes'), /integration=true\\npath_readers=true\\nreader_tests=\\n' \| tee/u);
});
test('path-read-contracts is gated only on path_readers and asserted outside the code block', () => {
  const body = job('path-read-contracts');
  // W05 (#10749): plus, optionally, the thin clause naming its own id and nothing else.
  assert.match(body, /^    if: needs\.changes\.outputs\.path_readers == 'true'(?: && !contains\(needs\.changes\.outputs\.thin_skip, ',path-read-contracts,'\))?$/mu);
  assert.match(body, /run: node \.github\/scripts\/run-reader-tests\.mjs/u);
  assert.match(body, /READER_TESTS: \$\{\{ needs\.changes\.outputs\.reader_tests \}\}/u);
  assert.match(summary, /needs: \[[^\]]*\bpath-read-contracts\b/u);
  assert.match(summary, /PATH_READ_CONTRACTS_RESULT: \$\{\{ needs\.path-read-contracts\.result \}\}/u);
  assert.match(summary, /PATH_READERS_CHANGED: \$\{\{ needs\.changes\.outputs\.path_readers \}\}/u);
  assert.match(summaryScript, triState('PATH_READERS_CHANGED', 'PATH_READ_CONTRACTS_RESULT'));
  assert.ok(summaryScript.indexOf('"${PATH_READERS_CHANGED}"') < summaryScript.indexOf('"${CODE_CHANGED}" != "false"'));
  assert.match(job('lint'), /run: node --test --test-timeout=\d+ \.github\/scripts\/run-reader-tests\.test\.mjs/u);
});
for (const [flag, result, passes] of [
  ['true', 'success', true], ['true', 'failure', false], ['true', 'skipped', false],
  ['false', 'skipped', true], ['false', 'success', false], ['', 'skipped', false], ['maybe', 'success', false],
]) {
  test(`docs-only summary: readers=${JSON.stringify(flag)} result=${result}`, () => {
    const out = runSummary({ ...allResults('skipped'), CHANGES_RESULT: 'success', DOCS_CHANGED: 'true',
      DOCS_CHECK_RESULT: 'success', CODE_CHANGED: 'false', PATH_READERS_CHANGED: flag, PATH_READ_CONTRACTS_RESULT: result });
    assert.equal(out.status, passes ? 0 : 1, out.stdout + out.stderr);
  });
}

const APP_AREAS = ['api', 'web', 'portal', 'addins', 'm365', 'rust'];
const AGENT_JOBS = ['build-agent', 'agent-windows-manifest-guard', 'test-agent', 'test-agent-windows', 'lint-agent', 'windows-runtime-smoke'];
const agentResults = (value) => Object.fromEntries(AGENT_JOBS.map((name) => [name.toUpperCase().replaceAll('-', '_') + '_RESULT', value]));
test('agent area: agent-only paths set agent_code and api, and no other app area', () => {
  // api stays: ~30 test-api contract suites read agent/** by path (the
  // cross-area scan in ci-area-gating.test.mjs enumerates them, including
  // aiAgentDiagnosisPrompt.test.ts, which reads the whole agent/ tree).
  for (const path of ['agent/internal/snmppoll/poller.go', 'agent/go.mod', 'agent/cmd/breeze-agent/main.go', 'agent/Makefile',
    'agent/internal/heartbeat/heartbeat.go', 'agent/installer/breeze.wxs']) {
    const out = classifyPr([path]);
    for (const flag of ['agent_code', 'code', 'app', 'api']) assert.equal(out[flag], 'true', `${path}: ${flag}`);
    for (const flag of ['web', 'portal', 'addins', 'm365', 'rust', 'integration']) assert.equal(out[flag], 'false', `${path}: ${flag}`);
  }
});
test('agent area: app-only paths do not set it', () => {
  for (const path of ['apps/api/src/index.ts', 'apps/web/src/App.tsx', 'apps/portal/src/x.astro', 'apps/excel-addin/src/x.ts',
    'apps/m365-graph-read-executor/src/x.ts', 'apps/viewer/src/x.ts', 'apps/mobile/src/App.tsx', 'agent/README.md']) {
    assert.equal(classifyPr([path]).agent_code, 'false', path);
  }
});
test('agent area: Node-install root manifests do not set it, and no agent-gated job installs Node packages', () => {
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.node-version', '.nvmrc', 'patches/x.patch', 'tsconfig.json']) {
    const out = classifyPr([path]);
    assert.equal(out.agent_code, 'false', path);
    for (const area of APP_AREAS) assert.equal(out[area], 'true', `${path}: ${area}`);
  }
  for (const name of [...AGENT_JOBS, 'test-agent-race']) assert.doesNotMatch(job(name), /setup-node|pnpm/u, name);
});
test('agent area: shared and unknown inputs set it (fail open)', () => {
  for (const path of ['packages/office-addin-core/src/x.ts', '.github/scripts/x.mjs', '.github/workflows/ci.yml',
    'scripts/check-windows-vet.sh', 'docker/Dockerfile.api', 'ee/workspace/src/x.ts', 'some-new-dir/x', '.github/actions/restore-go-cache/action.yml']) {
    const out = classifyPr([path]);
    assert.equal(out.agent_code, 'true', path);
    for (const area of APP_AREAS) assert.equal(out[area], 'true', `${path}: ${area}`);
  }
  // packages/shared still sets the agent area; only `rust` is narrowed to what the Rust sources read (#9847).
  assert.equal(classifyPr(['packages/shared/src/testing/topology-unifi-v1.json']).agent_code, 'true');
});
test('agent area: files the Go tests read set it', () => {
  for (const path of ['apps/api/src/routes/agents/schemas.ts', 'apps/api/src/services/agentCommandResultValidation.ts',
    'apps/api/src/routes/agentWs.ts', 'apps/web/public/scripts/uninstall.sh',
    'apps/api/src/__tests__/integration/agentHotPathQueryBudget.integration.test.ts']) {
    assert.equal(classifyPr([path]).agent_code, 'true', path);
  }
});
test('agent area: the api rule for agent/** is backed by real readers (else it is dead weight)', () => {
  // Representative readers; the exhaustive, derived list is the cross-area scan
  // in ci-area-gating.test.mjs. If every one of these disappears, revisit the rule.
  assert.match(readFileSync(join(REPO_ROOT, 'apps/api/src/services/agentOrgRateLimit.test.ts'), 'utf8'), /agent\/internal\/heartbeat\/heartbeat\.go/u);
  assert.match(readFileSync(join(REPO_ROOT, 'apps/api/src/config/agentInstallerOsFloor.test.ts'), 'utf8'), /agent\/installer\/breeze\.wxs/u);
  assert.match(readFileSync(join(REPO_ROOT, 'apps/api/src/services/aiAgentDiagnosisPrompt.test.ts'), 'utf8'), /\.\.\/agent\//u);
  // And the Go side of the budget contract still reads the API integration test it pins.
  assert.match(readFileSync(join(REPO_ROOT, 'agent/tools/agentsim/sim/budget_contract_test.go'), 'utf8'), /agentHotPathQueryBudget\.integration\.test\.ts/u);
});
test('the seven agent jobs are gated on agent_code; recovery-media-e2e is unchanged', () => {
  // W05 (#10749): a job CI Success has a thin `case` arm for may end with the clause naming its own id.
  const thinArms = new Set([...summary.matchAll(/^ {14}([a-z0-9-]+)\) \[\[ "\$\{\w+_RESULT\}" != "skipped" \]\] \|\| \w+_RESULT=success ;;$/gmu)].map((m) => m[1]));
  assert.ok(thinArms.has('test-agent') && !thinArms.has('test-agent-race'));
  for (const name of [...AGENT_JOBS, 'test-agent-race']) {
    const thin = thinArms.has(name) ? `(?: && !contains\\(needs\\.changes\\.outputs\\.thin_skip, ',${name},'\\))?` : '';
    assert.match(job(name), new RegExp(`^    if: needs\\.changes\\.outputs\\.code == 'true' && needs\\.changes\\.outputs\\.app == 'true' && needs\\.changes\\.outputs\\.agent_code == 'true'${thin}$`, 'mu'), name);
  }
  assert.match(job('recovery-media-e2e'), /^    if: needs\.changes\.outputs\.code == 'true' && needs\.changes\.outputs\.agent == 'true'$/mu);
});
test('Windows agent tests and lint can run in parallel and both feed CI Success', () => {
  const needs = (name) => job(name).match(/^    needs: \[([^\]]+)\]$/mu)?.[1].split(/,\s*/u);
  const dependencies = needs('ci-success');
  for (const name of ['lint', 'test-agent-windows']) {
    assert.deepEqual(needs(name), ['changes'], name);
    assert.ok(dependencies?.includes(name), `CI Success must wait for ${name}`);
  }
  assert.match(summary, /^          LINT_RESULT: \$\{\{ needs\.lint\.result \}\}$/mu);
  assert.match(summary, /^          TEST_AGENT_WINDOWS_RESULT: \$\{\{ needs\.test-agent-windows\.result \}\}$/mu);
});
test('ci-success asserts each agent job with the three-branch pattern and the waiver is gone', () => {
  for (const rv of Object.keys(agentResults('success'))) assert.match(summaryScript, triState('AGENT_CODE_CHANGED', rv));
  assert.doesNotMatch(summary, /6943|waived/u);
  // Race remains a separately gated, non-blocking job, as before W3.
  assert.doesNotMatch(summary, /needs: \[[^\]]*\btest-agent-race\b/u);
});
const appPassing = () => ({
  ...allResults('success'), CODE_CHANGED: 'true', DOCS_CHANGED: 'true', APP_CHANGED: 'true', AGENT_CHANGED: 'true',
  API_CHANGED: 'true', WEB_CHANGED: 'true', PORTAL_CHANGED: 'true', ADDINS_CHANGED: 'true', M365_CHANGED: 'true', RUST_CHANGED: 'true',
  PATH_READERS_CHANGED: 'true', TOPOLOGY_BROWSER_CHANGED: 'true', INTEGRATION_CHANGED: 'true',
  MOBILE_NATIVE_REQUIRED: 'false', BUILD_MOBILE_IOS_RESULT: 'skipped',
});
for (const IS_PR of ['true', 'false']) {
  for (const [label, flag, results, passes] of [
    ['agent green', 'true', agentResults('success'), true],
    ['agent green with lint failure', 'true', { ...agentResults('success'), LINT_RESULT: 'failure' }, false],
    ['agent Windows failure', 'true', { ...agentResults('success'), TEST_AGENT_WINDOWS_RESULT: 'failure' }, false],
    ['agent Windows skipped without reuse', 'true', { ...agentResults('success'), TEST_AGENT_WINDOWS_RESULT: 'skipped', THIN_SKIP: '' }, false],
    ['non-agent skipped', 'false', agentResults('skipped'), true],
    ['non-agent build ran', 'false', { ...agentResults('skipped'), BUILD_AGENT_RESULT: 'success' }, false],
    ['non-agent Windows failed', 'false', { ...agentResults('skipped'), TEST_AGENT_WINDOWS_RESULT: 'failure' }, false],
    ['empty agent flag', '', agentResults('skipped'), false],
    ['invalid agent flag', 'maybe', agentResults('success'), false],
  ]) {
    test(`agent summary: ${label}, IS_PR=${IS_PR}`, () => {
      const out = runSummary({ ...appPassing(), IS_PR, AGENT_CODE_CHANGED: flag, ...results });
      assert.equal(out.status, passes ? 0 : 1, out.stdout + out.stderr);
    });
  }
}
test('scanner: Go reads outside agent/ are covered', () => {
  const tracked = trackedFiles();
  const trackedSet = new Set(tracked);
  const targets = new Set();
  for (const file of tracked.filter((path) => /^agent\/.*_test\.go$/u.test(path))) {
    const source = readFileSync(join(REPO_ROOT, file), 'utf8');
    for (const match of source.matchAll(/"((?:\.\.\/)+(?:apps|packages)\/[^"\n]+)"/gu)) {
      const target = normalize(join(dirname(file), match[1]));
      assert.ok(trackedSet.has(target), `${file}: ${target} is not tracked`);
      targets.add(target);
      assert.equal(classify([target]).agent_code, 'true', `${file} reads ${target}`);
    }
  }
  assert.ok(targets.size >= 4, 'Go reference scan must not be vacuous');
});

// #12687: the Go toolchain pin guard reads code paths (go.mod, Dockerfiles,
// workflows), not only docs. A bump to any of them must run the guards test,
// or the pin check only fires on the next scheduled run on main.
test('reader map: every path the Go pin check reads maps to the guards test and sets path_readers', () => {
  const guards = 'scripts/security/check-security-guards.test.mjs';
  const src = readFileSync(join(REPO_ROOT, guards), 'utf8');
  const block = src.match(/const PIN_FILES = \[([\s\S]*?)\n\];/u);
  assert.ok(block, 'PIN_FILES block not found in the guards test');
  const body = block[1].split('\n').filter((l) => !/^\s*\/\//u.test(l)).join('\n');
  const reads = [...body.matchAll(/'([^']+)'|PIN_SCRIPT/gu)].map((m) => m[1] ?? 'scripts/security/check-go-version-pins.sh');
  assert.ok(reads.length >= 8, 'vacuous PIN_FILES parse');
  // A directory entry (.github/workflows) is read through its descendants.
  const targets = reads.flatMap((p) => (p === '.github/workflows' ? ['.github/workflows/ci.yml', '.github/workflows/security.yml'] : [p]));
  const rows = readerMap().filter((r) => r.test === guards);
  for (const path of targets) {
    assert.ok(rows.some((r) => bashMatches(r.pattern, [path]).length), `guards test reads ${path} but the reader map does not cover it`);
    const out = classify([path]);
    assert.equal(out.path_readers, 'true', path);
    assert.match(out.reader_tests, /scripts\/security\/check-security-guards\.test\.mjs/u, path);
  }
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
const job = (name) => {
  const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:|$(?![\\s\\S]))`, 'm'));
  assert.ok(match, `Missing job ${name}`);
  return match[1];
};
const changes = job('mobile-native-changes');
const build = job('build-mobile-ios');
const summary = job('ci-success');

test('packages/** stays out of the native trigger only while mobile has no workspace dependency', () => {
  // breeze-mobile deliberately has no @breeze/* dependency (Metro bundling; see
  // the MIRROR notes in apps/mobile/src). While that holds, a packages/ change
  // cannot affect the iOS build, so it must not allocate a macOS runner. The
  // moment mobile takes a workspace dependency, packages/** must come back.
  const pkg = JSON.parse(readFileSync(new URL('../../apps/mobile/package.json', import.meta.url), 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
  const workspaceDeps = Object.entries(deps)
    .filter(([name, spec]) => name.startsWith('@breeze/') || String(spec).startsWith('workspace:'))
    .map(([name]) => name);
  const watchesPackages = changes.includes("- 'packages/**'");
  if (workspaceDeps.length > 0) {
    assert.ok(watchesPackages, `breeze-mobile depends on ${workspaceDeps.join(', ')}: add 'packages/**' back to the mobile filter`);
  } else {
    assert.ok(!watchesPackages, "breeze-mobile has no workspace dependency: 'packages/**' must not trigger the iOS build");
  }
});

test('mobile compilation watches all native and workspace dependency inputs', () => {
  for (const input of [
    'apps/mobile/**',
    'pnpm-workspace.yaml', '.npmrc', '.node-version', '.nvmrc', 'patches/**',
    '.github/workflows/ci.yml', '.github/scripts/mobile-native-ci.test.mjs',
    '.github/scripts/mobile-lockfile-closure.mjs',
  ]) {
    assert.ok(changes.includes(`- '${input}'`), `Missing native build input ${input}`);
  }
  // The lockfile and root package.json are NOT direct inputs any more: they
  // gate through the closure comparison so api/web-only bumps never allocate a
  // macOS runner. Both must still be watched by the `lockfile` filter.
  const mobileFilterMatch = changes.match(/mobile:\n([\s\S]*?)\n\s+lockfile:/u);
  assert.ok(mobileFilterMatch, 'mobile: filter block followed by lockfile: block not found');
  const mobileFilter = mobileFilterMatch[1];
  assert.doesNotMatch(mobileFilter, /- 'pnpm-lock\.yaml'|- 'package\.json'/u, 'lockfile edits must go through the closure gate');
  const lockfileFilterMatch = changes.match(/lockfile:\n([\s\S]*?)\n\n/u);
  assert.ok(lockfileFilterMatch, 'lockfile: filter block not found');
  const lockfileFilter = lockfileFilterMatch[1];
  assert.match(lockfileFilter, /- 'pnpm-lock\.yaml'/u);
  assert.match(lockfileFilter, /- 'package\.json'/u);
  assert.match(changes, /id: lockfile\n\s+if: steps\.changes\.outputs\.lockfile == 'true'/u);
  assert.match(changes, /node \.github\/scripts\/mobile-lockfile-closure\.mjs "\$\{RUNNER_TEMP\}\/pnpm-lock\.base\.yaml" pnpm-lock\.yaml \| tee -a "\$GITHUB_OUTPUT"/u);
  assert.match(changes, /steps\.lockfile\.outputs\.changed == 'true'/u, 'closure result must feed the mobile output');
  assert.match(changes, /github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha/u);
  assert.match(changes, /runs-on: ubuntu-latest/u);
  // ci.yml no longer runs on pushes to main (the merge queue evaluated every
  // landing on its merge-group ref), so there is no multi-commit push to span:
  // PRs and merge groups compare against the default branch, and a manual
  // dispatch on main falls through to `mobile: true`.
  assert.doesNotMatch(changes, /github\.event\.before/u, 'no push-only base: main pushes do not run CI');
  // A merge-group ref carries every entry AHEAD of this one, so diffing it
  // against the default branch attributes their changes to this entry: #6032
  // (a Rust helper PR) inherited mobile: true from #6419's version bump sitting
  // ahead of it, paid a 45-minute macOS job, hit `timeout-minutes: 45`, and was
  // silently dequeued. Scope the comparison to THIS entry's own commits, the
  // way the `lockfile` step below and the `changes` classifier already do.
  assert.match(
    changes,
    /base: \$\{\{ steps\.base\.outputs\.ref \}\}/u,
    'compare against the entry-scoped base, not the raw default branch',
  );
  const baseStep = changes.match(/- name: Resolve the diff base\n([\s\S]*?)(?=\n      - name: )/u);
  assert.ok(baseStep, 'the diff base must be resolved in its own step');
  assert.match(baseStep[1], /BASE_SHA: \$\{\{ github\.event\.merge_group\.base_sha \}\}/u);
  assert.match(baseStep[1], /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/u);
  // Absent base sha (pull_request, workflow_dispatch) must fall back to the
  // default branch rather than emit an empty base, which paths-filter would
  // read as "everything changed".
  assert.match(baseStep[1], /if \[\[ -z "\$\{BASE_SHA\}" \]\]; then\n\s+echo "ref=\$\{DEFAULT_BRANCH\}"/u);
  assert.match(baseStep[1], /echo "ref=\$\{BASE_SHA\}"/u);
  // paths-filter cannot diff against a sha the shallow checkout does not have,
  // and a silent miss here reads as "no mobile change" — fail-open, the exact
  // shape this fix exists to remove. The base must be fetched explicitly, the
  // way the lockfile step already fetches its own.
  assert.match(
    baseStep[1],
    /git fetch --no-tags --depth=1 origin "\$\{BASE_SHA\}"/u,
    'the merge-group base sha must be fetched before it is used as a filter base',
  );
  assert.doesNotMatch(workflow, /^  push:\n\s+branches: \[main\]/mu, 'ci.yml must not trigger on push to main; the queue already ran it');
  assert.match(changes, /github\.event_name == 'workflow_dispatch'/u);
  assert.doesNotMatch(changes, /- 'apps\/api\/\*\*'/u);
  assert.match(build, /needs: \[mobile-native-changes\]/u);
  assert.match(build, /if: needs\.mobile-native-changes\.outputs\.mobile == 'true'/u);
});

test('native check compiles a secret-free unsigned simulator build from frozen dependencies', () => {
  assert.match(build, /runs-on: macos-/u);
  assert.match(build, /pnpm install --filter breeze-mobile\.\.\. --frozen-lockfile/u);
  assert.match(build, /pnpm exec expo prebuild --platform ios --no-install/u);
  assert.match(build, /run: pod install/u);
  assert.match(build, /-workspace BreezeRMM\.xcworkspace/u);
  assert.match(build, /-scheme BreezeRMM/u);
  assert.match(build, /-configuration Debug/u);
  assert.match(build, /-sdk iphonesimulator/u);
  assert.match(build, /-destination 'generic\/platform=iOS Simulator'/u);
  assert.doesNotMatch(build, /-arch\s|(?:EXCLUDED_ARCHS|ARCHS|ONLY_ACTIVE_ARCH)=/u, 'keep the generic simulator architectures');
  assert.match(build, /-jobs 3\s/u);
  assert.match(build, /COMPILER_INDEX_STORE_ENABLE=NO\b/u);
  assert.match(build, /CODE_SIGNING_ALLOWED=NO/u);
  assert.match(build, /SENTRY_DISABLE_AUTO_UPLOAD: 'true'/u);
  assert.match(build, /set -o pipefail/u, 'tee must not hide compilation errors');
  assert.doesNotMatch(build, /secrets\.|continue-on-error:|BREEZE_MOBILE_ALLOW_|BREEZE_MOBILE_DEV:/u);
});

test('CI Success keeps existing required checks and requires both new jobs', () => {
  const dependencies = summary.match(/needs: \[([^\]]+)\]/u)?.[1].split(', ');
  for (const name of ['lint', 'typecheck', 'test-api', 'test-web', 'test-agent', 'test-mobile', 'mobile-native-changes', 'build-mobile-ios']) {
    assert.ok(dependencies?.includes(name), `Missing required dependency ${name}`);
  }
  assert.match(job('lint'), /node --test --test-timeout=\d+ \.github\/scripts\/mobile-native-ci\.test\.mjs/u);
  assert.match(job('lint'), /node --test --test-timeout=\d+ \.github\/scripts\/mobile-lockfile-closure\.test\.mjs/u);
});

test('Test Web is sharded six ways like Test API', () => {
  const web = job('test-web');
  assert.match(web, /name: Test Web \(shard \$\{\{ matrix\.shard \}\}\/6\)/u);
  assert.match(web, /shard: \[1, 2, 3, 4, 5, 6\]/u);
  assert.match(web, /fail-fast: false/u);
  assert.match(web, /pnpm --filter=@breeze\/web test --run --shard=\$\{\{ matrix\.shard \}\}\/6/u);
});

// Execute the real summary shell, with other required jobs successful. A path
// detector failure or an unexpectedly skipped native check must never go green.
const summaryScript = summary.split('        run: |\n')[1]
  .split('\n').filter((line) => line.startsWith('          '))
  .map((line) => line.slice(10)).join('\n');
const passingResults = Object.fromEntries(
  [...summary.matchAll(/^          (\w+_RESULT):/gmu)].map((match) => [match[1], 'success']),
);
for (const [label, detector, required, result, passes] of [
  ['relevant change compiles', 'success', 'true', 'success', true],
  ['unrelated change skips', 'success', 'false', 'skipped', true],
  ['compile fails', 'success', 'true', 'failure', false],
  ['compile unexpectedly skips', 'success', 'true', 'skipped', false],
  ['compile cancels', 'success', 'true', 'cancelled', false],
  ['detector fails', 'failure', '', 'skipped', false],
  ['detector skips', 'skipped', '', 'skipped', false],
  ['detector emits no output', 'success', '', 'skipped', false],
  ['unexpected build failure', 'success', 'false', 'failure', false],
]) {
  test(`CI Success: ${label}`, () => {
    const execution = spawnSync('bash', ['-e', '-c', summaryScript], {
      encoding: 'utf8',
      env: {
        ...process.env, ...passingResults, IS_PR: 'true',
        // These non-`_RESULT` classifier outputs are not covered by
        // `passingResults` (auto-discovered only from `*_RESULT:` env lines),
        // but ci-success's fail-closed gates require them to be exactly
        // 'true'/'false' or the whole check goes red regardless of the
        // mobile-specific fixture below.
        AGENT_CHANGED: 'true',
        AGENT_CODE_CHANGED: 'true',
        PATH_READERS_CHANGED: 'true',
        APP_CHANGED: 'true',
        // Every per-area flag true (same fail-closed tri-state as AGENT_CHANGED).
        API_CHANGED: 'true', WEB_CHANGED: 'true', PORTAL_CHANGED: 'true', ADDINS_CHANGED: 'true', M365_CHANGED: 'true', RUST_CHANGED: 'true',
        INTEGRATION_CHANGED: 'true',
        MOBILE_NATIVE_CHANGES_RESULT: detector,
        MOBILE_NATIVE_REQUIRED: required,
        BUILD_MOBILE_IOS_RESULT: result,
      },
    });
    assert.equal(execution.status, passes ? 0 : 1, execution.stdout + execution.stderr);
  });
}

// W05 (#10749): the nightly `schedule` run is the thin queue's full backstop, so it
// compiles iOS. The job's `mobile:` output stays byte-for-byte what the pinned CI
// Gate parses (ci-gate.mjs MOBILE_OUTPUT): any other text makes a gate pinned
// before the change require the iOS build for every queue entry. So the schedule
// is forced through the steps. paths-filter has no base to diff on a schedule
// (it throws without one), so it and its base step are skipped, and the closure
// step runs with no base sha, which it already reads as `changed=true`.
test('the nightly schedule compiles iOS without changing the output line the CI Gate pins', () => {
  assert.match(changes, /^ {6}mobile: \$\{\{ github\.event_name == 'workflow_dispatch' \|\| steps\.changes\.outputs\.mobile == 'true' \|\| steps\.lockfile\.outputs\.changed == 'true' \}\}$/mu);
  const step = (name) => {
    const body = changes.match(new RegExp(`- name: ${name}\\n([\\s\\S]*?)(?=\\n {6}- name: |$(?![\\s\\S]))`, 'u'))?.[1];
    assert.ok(body, `Missing step ${name}`);
    return body;
  };
  assert.match(step('Resolve the diff base'), /^ {8}if: github\.event_name != 'schedule'$/mu);
  assert.match(step('Detect mobile build inputs'), /^ {8}if: github\.event_name != 'schedule'$/mu);
  const closure = step('Compare the mobile dependency closure');
  assert.match(closure, /^ {8}if: steps\.changes\.outputs\.lockfile == 'true' \|\| github\.event_name == 'schedule'$/mu);
  // Run the closure step's own shell the way a schedule does: no base sha.
  const script = closure.split('        run: |\n')[1].split('\n')
    .filter((line) => line.startsWith(' '.repeat(10))).map((line) => line.slice(10)).join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'mobile-nightly-'));
  try {
    const output = join(dir, 'out');
    const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: dir,
      env: { PATH: process.env.PATH, BASE_SHA: '', GITHUB_EVENT_NAME: 'schedule', GITHUB_OUTPUT: output, RUNNER_TEMP: dir } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'changed=true\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

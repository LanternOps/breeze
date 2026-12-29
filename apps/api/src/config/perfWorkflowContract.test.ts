import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Scaling W07 (#8146): the perf gate runs on a SELF-HOSTED runner (`breeze-perf`)
 * in a PUBLIC repository. A `pull_request` trigger would let any fork run code on
 * that machine, so the trigger set, the runner label, the repository guard, the
 * permissions and the action pins are all load-bearing. `apps/api` has no YAML
 * parser, so the workflows are read as text with line-anchored regexes; that is
 * why permissions must be written in block style.
 *
 * `perf-rules.yml` is the GitHub-hosted, PR-triggered, non-blocking half
 * (promtool + comparator tests). Neither workflow may be wired into `ci.yml`'s
 * `ci-success`.
 */
const wf = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../.github/workflows/${name}`, import.meta.url)), 'utf8');

/** Lines of a top-level key's block (`^key:` to the next column-0 line). */
function topBlock(text: string, key: string): string | null {
  const m = text.match(new RegExp(`^${key}:[^\\n]*\\n((?:(?:[ \\t]+[^\\n]*)?\\n)*)`, 'm'));
  return m ? m[0] : null;
}

/** `{ jobId: blockText }` for every job under `jobs:`. */
function jobs(text: string): Record<string, string> {
  const block = topBlock(text, 'jobs');
  expect(block, 'jobs: block').not.toBeNull();
  const out: Record<string, string> = {};
  const parts = block!.split(/^ {2}([A-Za-z0-9_-]+):\s*$/m);
  for (let i = 1; i < parts.length; i += 2) out[parts[i]!] = parts[i + 1]!;
  return out;
}

function jobField(job: string, key: string): string | undefined {
  return job.match(new RegExp(`^ {4}${key}:\\s*(.*)$`, 'm'))?.[1]?.trim();
}

/** Steps of a job, split on `      - `. */
function steps(job: string): string[] {
  return job.split(/^ {6}- /m).slice(1);
}

function expectBlockStylePermissions(text: string, where: string): void {
  for (const m of text.matchAll(/^(\s*)permissions:(.*)$/gm)) {
    expect(m[2]!.trim(), `${where}: permissions must be block style (one key per line), not "${m[2]!.trim()}"`).toBe('');
  }
}

function expectPinnedActions(text: string, where: string): void {
  const uses = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(.*)$/gm)].map((m) => m[1]!.trim());
  expect(uses.length, `${where} uses at least one action`).toBeGreaterThan(0);
  for (const u of uses) {
    // Repo-local composites (./.github/actions/*) have no SHA to pin; check-workflow-security.mjs
    // and ci-cache-policy.test.mjs make the same exception, and the composite's own `uses:` are pinned.
    if (u.startsWith('./')) continue;
    expect(u, `${where}: "${u}" must be pinned to a 40-hex SHA with a # vX comment`).toMatch(
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40} # v\S+$/,
    );
  }
}

describe('perf.yml — self-hosted perf gate (#8146)', () => {
  const text = wf('perf.yml');
  const all = jobs(text);

  it('triggers only on schedule and workflow_dispatch', () => {
    const on = topBlock(text, 'on');
    expect(on, 'on: block').not.toBeNull();
    const keys = [...on!.matchAll(/^ {2}([A-Za-z_]+):/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(text).not.toMatch(/^\s*(pull_request|pull_request_target|push|workflow_run|issue_comment)\s*:/m);
  });

  it('runs breeze-perf jobs only behind the repository guard, and the schedule only behind PERF_NIGHTLY_ENABLED', () => {
    const selfHosted = Object.entries(all).filter(([, j]) => /self-hosted|breeze-perf/.test(jobField(j, 'runs-on') ?? ''));
    expect(selfHosted.length).toBeGreaterThan(0);
    for (const [id, j] of selfHosted) {
      expect(jobField(j, 'runs-on'), `${id} runs-on`).toBe('[self-hosted, breeze-perf]');
      const cond = jobField(j, 'if') ?? '';
      expect(cond, `${id} if:`).toContain("github.repository == 'LanternOps/breeze'");
      expect(cond, `${id} if:`).toContain("vars.PERF_NIGHTLY_ENABLED == 'true'");
      expect(cond, `${id} if:`).toContain("github.event_name == 'workflow_dispatch'");
    }
  });

  it('grants contents: read at the top, and issues: write only to a GitHub-hosted notifier', () => {
    expectBlockStylePermissions(text, 'perf.yml');
    expect(topBlock(text, 'permissions')!.trim()).toBe('permissions:\n  contents: read');
    const writers = Object.entries(all).filter(([, j]) => /^ {6}issues: write$/m.test(j));
    expect(writers.map(([id]) => id)).toEqual(['notify']);
    const notify = all.notify!;
    expect(jobField(notify, 'runs-on')).toBe('ubuntu-latest');
    expect(jobField(notify, 'if')).toContain("github.event_name == 'schedule'");
    expect(jobField(notify, 'if')).toContain("github.repository == 'LanternOps/breeze'");
    for (const [id, j] of Object.entries(all)) {
      const perms = j.match(/^ {4}permissions:\n((?: {6}.*\n)*)/m)?.[1] ?? '';
      for (const line of perms.split('\n').filter(Boolean)) {
        expect(['      contents: read', '      issues: write'], `${id} permission "${line.trim()}"`).toContain(line);
      }
      expect(j, `${id} must not use write-all/read-all`).not.toMatch(/(write|read)-all/);
    }
  });

  // The `perf-regression` label is also put on ordinary performance bugs. Taking
  // the newest open issue with the label sent every nightly red to a backup
  // issue from 2026-11-12 on, so the rolling issue is found by its exact title.
  it('comments on the rolling issue found by its exact title, not the newest labelled issue', () => {
    const notify = all.notify!;
    const title = notify.match(/gh issue create --title "([^"]+)"/)?.[1];
    expect(title, 'the title the notifier creates the rolling issue with').toBeTruthy();
    const lookup = notify.match(/^\s*n="\$\(gh issue list [^\n]*\)"$/m)?.[0];
    expect(lookup, 'the lookup that picks the issue to comment on').toBeTruthy();
    expect(lookup).toContain('--label perf-regression');
    expect(lookup).toContain('--state open');
    expect(lookup).toContain(`select(.title == "${title}")`);
    expect(lookup).toMatch(/--limit \d{3,}/);
    expect(lookup, 'must not take the first labelled issue').not.toContain("'.[0].number");
  });

  it('pins every action to a SHA', () => {
    expectPinnedActions(text, 'perf.yml');
  });

  it('bounds every job and never cancels a run in progress', () => {
    for (const [id, j] of Object.entries(all)) {
      const t = Number(jobField(j, 'timeout-minutes'));
      expect(t, `${id} timeout-minutes`).toBeGreaterThan(0);
      expect(t, `${id} timeout-minutes`).toBeLessThanOrEqual(120);
    }
    expect(topBlock(text, 'concurrency')).toMatch(/^concurrency:\n {2}group: \S+\n {2}cancel-in-progress: false\n/);
  });

  it('uses no repository secrets', () => {
    expect(text).not.toMatch(/secrets\./);
  });

  it('storm warn-only covers a measured gate miss only; a harness failure fails the job (#11623)', () => {
    // On 2026-11-10 the stack never started, run-perf.sh exited 1, and a
    // step-level continue-on-error turned that into a green 3.5-minute job.
    const job = all.storm!;
    expect(job, 'no job-level warn-only switch').not.toMatch(/^ {4}continue-on-error:/m);
    const storm = steps(job).find((s) => /run-perf\.sh --storm /.test(s));
    expect(storm, 'storm-suite step').toBeDefined();
    expect(storm, 'no step-level warn-only switch').not.toMatch(/^ {8}continue-on-error:/m);
    const run = storm!.slice(storm!.search(/^ {8}run: \|$/m));
    expect(run, 'the storm exit code is captured, not swallowed').toMatch(/^ {12}--gate-pool-recovery .* \|\| rc=\$\?$/m);
    expect(run, 'no other way to swallow it').not.toMatch(/\|\| true|set \+e/);
    // The only path that downgrades a non-zero exit: exit 3 (storm.sh: pass is
    // false), enforcement off, AND storm-measured.sh confirming the report is a
    // measured miss — pass is also false when a fault step failed, an event never
    // ran, or a gate saw no data, and those are harness failures.
    expect(run.match(/\bexit 0\b/g)?.length, 'exactly one exit 0').toBe(1);
    const downgrades = [...run.matchAll(/^ {10}if (.*); then\n((?: {12}.*\n)*?) {10}fi$/gm)].filter(([, , body]) =>
      /^ {12}exit 0$/m.test(body!),
    );
    expect(downgrades.length, 'exactly one warn-only branch').toBe(1);
    expect(downgrades[0]![1]).toBe(
      `[ "$rc" -eq 3 ] && [ "$PERF_GATES_ENFORCE" != 'true' ] && load-tests/perf/storm-measured.sh "$OUT/storm/storm.json"`,
    );
    expect(downgrades[0]![2]).toContain('::warning::');
    expect(run.trimEnd().split('\n').at(-1)!.trim(), 'everything else keeps its exit code').toBe('exit "$rc"');
  });

  it('applies the slowdown patch only on a workflow_dispatch with inject=slow-heartbeat', () => {
    const on = topBlock(text, 'on')!;
    const inject = on.match(/^ {6}inject:\n((?: {8}.*\n)*)/m)?.[1];
    expect(inject, 'workflow_dispatch input inject').toBeDefined();
    expect(inject).toMatch(/^ {8}type: choice$/m);
    expect(inject).toMatch(/^ {8}options: \[none, slow-heartbeat\]$/m);
    expect(inject).toMatch(/^ {8}default: none$/m);

    const patchSteps = Object.values(all).flatMap(steps).filter((s) => s.includes('inject/slow-heartbeat.patch'));
    expect(patchSteps.length).toBeGreaterThan(0);
    for (const s of patchSteps) {
      const cond = s.match(/^ {8}if:\s*(.*)$/m)?.[1] ?? '';
      expect(cond, 'patch step if:').toContain("inputs.inject == 'slow-heartbeat'");
      expect(cond, 'patch step if:').toContain("github.event_name == 'workflow_dispatch'");
    }
  });

  it('returns workspace ownership to the runner as the last step of each self-hosted job, on always()', () => {
    // wt-stack bind-mounts the checkout into root containers; without this the next run's
    // actions/checkout cannot clean the workspace and leaves a directory with no repository.
    const selfHosted = Object.entries(all).filter(([, j]) => /self-hosted/.test(jobField(j, 'runs-on') ?? ''));
    expect(selfHosted.map(([id]) => id).sort()).toEqual(['gate', 'storm']);
    for (const [id, j] of selfHosted) {
      const last = steps(j).at(-1)!;
      expect(last, `${id} last step`).toMatch(/^name: Return workspace ownership to the runner$/m);
      expect(last, `${id} last step`).toMatch(/^ {8}if: always\(\)$/m);
      expect(last, `${id} last step`).toContain('chown -R');
      expect(last, `${id} last step`).toContain('-v "$GITHUB_WORKSPACE:/w"');
      expect(last, `${id} last step`).toContain('chown -R "$U:$G" /w');
      expect(last, `${id} last step`).toMatch(/^ {8}continue-on-error: true$/m);
      expect(last, `${id} last step`).toMatch(/docker run --rm [\s\S]*alpine:\d+\.\d+@sha256:[0-9a-f]{64}/);
      expect(last, `${id} last step`).not.toMatch(/sudo/);
    }
  });

  it('fails fast on a low runner disk, as the first step of each self-hosted job (#11623)', () => {
    const prechecks: string[] = [];
    for (const id of ['gate', 'storm']) {
      const first = steps(all[id]!)[0]!;
      prechecks.push(first);
      expect(first, `${id} first step`).toMatch(/^name: Runner disk precheck$/m);
      // Threshold direction, the self-heal sequence and the re-measure after it.
      expect(first.match(/-lt "\$PERF_MIN_FREE_GB"/g)?.length, `${id} threshold compared twice`).toBe(2);
      expect(first).toMatch(/compose -p "\$p" down -v --remove-orphans/);
      expect(first).toContain('docker volume prune -a -f');
      expect(first).toMatch(/docker builder prune -a -f --keep-storage \S+/);
      expect(first.indexOf('docker builder prune'), `${id} re-measure after reclaim`).toBeLessThan(
        first.lastIndexOf('free="$(free_gb)"'),
      );
      expect(first).not.toMatch(/docker (system|image) prune/);
      expect(first, `${id} first step`).toContain('PERF_MIN_FREE_GB');
      expect(first, `${id} first step`).toContain('runner disk low');
      expect(first, `${id} first step`).toMatch(/\bexit 1\b/);
      expect(first, `${id} first step`).not.toMatch(/uses:/);
    }
    expect(prechecks[0]).toBe(prechecks[1]);
    expect(topBlock(text, 'env')).toMatch(/^ {2}PERF_MIN_FREE_GB: '10'$/m);
  });

  it("clears a previous run's leftover compose stacks before measuring (#11623)", () => {
    const pres: string[] = [];
    for (const id of ['gate', 'storm']) {
      const list = steps(all[id]!);
      const names = list.map((s) => s.match(/^name: (.*)$/m)?.[1]);
      const pi = names.indexOf('Clear leftovers from a previous run');
      expect(pi, `${id} preclean step`).toBeGreaterThan(-1);
      const pre = list[pi]!;
      // steps() leaves the next step's leading comment block on this step; drop it.
      pres.push(pre.replace(/^\s*#.*$/gm, '').trim());
      expect(pre).toContain('com.docker.compose.project');
      expect(pre).toContain('breeze-wt-');
      expect(pre).toMatch(/compose -p "\$p" down -v --remove-orphans/);
      expect(pre).toContain('docker volume prune -a -f');
      // Images are reused between runs for speed: never prune them.
      expect(pre).not.toMatch(/docker (system|image) prune/);
      expect(pi, `${id} order`).toBeGreaterThan(names.indexOf('Runner disk precheck'));
      expect(pi, `${id} before measuring`).toBeLessThan(
        names.findIndex((n) => /^(Measure|Run storm-suite|Inject A\/B — clean)/.test(n ?? '')),
      );
    }
    expect(pres[0]).toBe(pres[1]);
  });

  it('tears the stack and caches down on always(), after the upload and before the ownership step (#11623)', () => {
    const bodies: string[] = [];
    for (const id of ['gate', 'storm']) {
      const list = steps(all[id]!);
      const names = list.map((s) => s.match(/^name: (.*)$/m)?.[1]);
      const ti = names.indexOf('Tear down the perf stack and bound the caches');
      expect(ti, `${id} teardown step`).toBeGreaterThan(-1);
      const td = list[ti]!;
      expect(td).toMatch(/^ {8}if: always\(\)$/m);
      expect(td).toMatch(/^ {8}continue-on-error: true$/m);
      expect(td).toMatch(/compose -p "\$p" down -v --remove-orphans/);
      expect(td).toContain('docker volume prune -a -f');
      expect(td).toMatch(/docker builder prune -a -f --keep-storage \S+/);
      expect(td).toMatch(/^ {8}timeout-minutes: \d+$/m);
      expect(td).toContain('go clean -cache');
      expect(td).not.toMatch(/docker (system|image) prune/);
      expect(td).not.toMatch(/sudo/);
      const ui = names.findIndex((n) => /^Upload /.test(n ?? ''));
      expect(ui, `${id} upload step`).toBeGreaterThan(-1);
      expect(ti, `${id} after upload`).toBeGreaterThan(ui);
      expect(ti, `${id} directly before ownership`).toBe(names.indexOf('Return workspace ownership to the runner') - 1);
      bodies.push(td.replace(/^name:.*$/m, ''));
    }
    // One policy, two jobs: the copies must not drift.
    expect(bodies[0]).toBe(bodies[1]);
  });

  // A job that stops before Checkout (low disk, Docker down) still has the
  // previous run's load-tests/perf/out in the persistent workspace. Publishing
  // it posted the day-before regression table as that day's result (#13703).
  // A successful checkout cleans the workspace, so it is the proof that what is
  // in out/ belongs to this run.
  const OWN_OUTPUT = /^ {8}if: always\(\) && steps\.checkout\.outcome == 'success'$/m;

  it('uploads load-tests/perf/out/** on always(), only after this run checked out (#13703)', () => {
    const uploads = Object.values(all).flatMap(steps).filter((s) => /uses: actions\/upload-artifact@/.test(s));
    expect(uploads.length, 'one upload per self-hosted job').toBe(2);
    for (const upload of uploads) {
      expect(upload).toMatch(OWN_OUTPUT);
      expect(upload).toMatch(/^ {10}path: load-tests\/perf\/out\/\*\*$/m);
    }
  });

  it('publishes the comparator summary only after this run checked out (#13703)', () => {
    for (const id of ['gate', 'storm']) {
      const checkout = steps(all[id]!).find((s) => /^name: Checkout$/m.test(s));
      expect(checkout, `${id} checkout step`).toBeDefined();
      expect(checkout, `${id} checkout id`).toMatch(/^ {8}id: checkout$/m);
      // The premise: checkout's default `clean` (git clean -ffdx) empties the ignored out/.
      expect(checkout, `${id} checkout keeps the default clean`).not.toMatch(/^\s*clean:/m);
    }
    const summary = steps(all.gate!).find((s) => /^name: Publish the comparator summary$/m.test(s));
    expect(summary, 'summary step').toBeDefined();
    expect(summary).toMatch(OWN_OUTPUT);
    // The notifier keeps its own line for a run that produced no summary.
    expect(all.notify).toContain('no comparator summary');
  });

  it('low-disk reclaim also clears the Go build caches, and a failure names what filled the disk (#13704)', () => {
    for (const id of ['gate', 'storm']) {
      const first = steps(all[id]!)[0]!;
      // Both homes of the cache: the runner user's, and the runner install
      // directory, which held 14 GB the teardown never saw.
      // Unset-safe under `set -u`, and never the bare variable with the tail left on.
      expect(first).toContain('runner_root="${RUNNER_WORKSPACE:-}"');
      expect(first).toContain('runner_root="${runner_root%/_work/*}"');
      expect(first).toMatch(/for d in "\$\{HOME:-\}" "\$\{runner_root:-\}"; do/);
      // Never `rm -rf "/.cache/go-build"` on an empty variable.
      expect(first).toMatch(/\[ -n "\$d" \] && \[ -d "\$d\/\.cache\/go-build" \] && rm -rf "\$d\/\.cache\/go-build"/);
      expect(first.indexOf('rm -rf "$d/.cache/go-build"'), `${id} cache cleared before the re-measure`).toBeLessThan(
        first.lastIndexOf('free="$(free_gb)"'),
      );
      expect(first.indexOf('rm -rf "$d/.cache/go-build"'), `${id} cache cleared only when low`).toBeGreaterThan(
        first.indexOf('reclaiming leftovers'),
      );
      // Diagnostics sit between the failed re-measure and the exit.
      const fail = first.slice(first.lastIndexOf('-lt "$PERF_MIN_FREE_GB"'));
      expect(fail).toContain('docker system df');
      expect(fail).toMatch(/\[ -n "\$d" \] && du -xh --max-depth=2 "\$d"/);
      expect(fail.indexOf('du -xh'), `${id} diagnostics before exit`).toBeLessThan(fail.indexOf('exit 1'));
      expect(first).not.toMatch(/sudo/);
    }
  });
});

describe('perf-rules.yml — PR-triggered rules + comparator check (#8146)', () => {
  const text = wf('perf-rules.yml');

  it('runs on pull_request, path-filtered to the rules, dashboards and perf tooling', () => {
    const on = topBlock(text, 'on')!;
    expect([...on.matchAll(/^ {2}([A-Za-z_]+):/gm)].map((m) => m[1])).toEqual(['pull_request']);
    const paths = [...on.matchAll(/^ {6}- '([^']+)'$/gm)].map((m) => m[1]).sort();
    expect(paths).toEqual([
      '.github/workflows/perf-rules.yml',
      'load-tests/perf/**',
      'monitoring/alertmanager.yml',
      'monitoring/grafana/dashboards/**',
      'monitoring/rules/**',
    ]);
    expect(text).not.toMatch(/pull_request_target/);
  });

  it('never runs on a self-hosted runner and only reads the repo', () => {
    for (const [id, j] of Object.entries(jobs(text))) {
      expect(jobField(j, 'runs-on'), `${id} runs-on`).toBe('ubuntu-latest');
      expect(Number(jobField(j, 'timeout-minutes')), `${id} timeout`).toBeGreaterThan(0);
    }
    expect(text).not.toMatch(/self-hosted|breeze-perf/);
    expectBlockStylePermissions(text, 'perf-rules.yml');
    expect(topBlock(text, 'permissions')!.trim()).toBe('permissions:\n  contents: read');
    expect(text).not.toMatch(/^ {4}permissions:/m);
    expect(text).not.toMatch(/secrets\./);
  });

  it('pins every action to a SHA', () => {
    expectPinnedActions(text, 'perf-rules.yml');
  });

  it('actually runs the rule unit tests and the comparator tests', () => {
    // Deleting either step would leave every suite green while the recording-rule
    // arithmetic and the 15 % gate stop being tested anywhere in CI.
    expect(text).toMatch(/prom\/prometheus:v\d+\.\d+\.\d+ check rules \/rules\/breeze-rules\.yml/);
    expect(text).toMatch(/prom\/prometheus:v\d+\.\d+\.\d+ test rules \/rules\/tests\/breeze-capacity-kpis\.test\.yml/);
    expect(text).toMatch(/^\s+run: node --test perf\/\*\.test\.mjs$/m);
  });
});

describe('ci.yml stays out of the perf gate', () => {
  it('no ci.yml job references perf.yml, the breeze-perf runner or load-tests/perf', () => {
    const ci = wf('ci.yml');
    expect(ci).not.toMatch(/perf\.yml|perf-rules\.yml|breeze-perf|load-tests\/perf/);
  });
});

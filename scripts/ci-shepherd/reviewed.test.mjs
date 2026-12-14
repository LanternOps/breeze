import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createGitHub } from './github.mjs';
import { assess, reviewed, scheduledReview } from './reviewed.mjs';
import { readJsonl } from './state.mjs';

const start = Date.parse('2026-12-12T00:00:00Z');
const minute = 60_000;
const sha = 'a'.repeat(40);
const iso = (ms) => new Date(ms).toISOString();
const connection = (...nodes) => ({ nodes, totalCount: nodes.length });
const success = { status: 'COMPLETED', conclusion: 'SUCCESS' };

function candidate(number = 7) {
  const headRefName = `fix/change-${number}`;
  const check = (name, file, key) => ({
    ...success, branch: { name: headRefName }, app: { slug: 'github-actions' },
    workflowRun: { file: { path: `.github/workflows/${file}.yml` }, event: 'pull_request' },
    matchingPullRequests: connection({ number }),
    ci: connection(), gate: connection(),
    [key]: connection({ ...success, name, completedAt: iso(start - 15 * minute) }),
  });
  const checkSuites = connection(check('CI Success', 'ci', 'ci'), check('CI Gate', 'ci-gate', 'gate'));
  return {
    id: `PR_${number}`, number, state: 'OPEN', isDraft: false, headRefName, headRefOid: sha, baseRefName: 'main',
    headRepository: { nameWithOwner: 'LanternOps/breeze' }, isCrossRepository: false,
    isMergeQueueEnabled: true, isInMergeQueue: false, autoMergeRequest: null,
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', reviewDecision: null,
    labels: connection(), reviewRequests: connection(), reviewThreads: connection(), latestOpinionatedReviews: connection(),
    attempts: connection(), changed: connection({ id: 'review1' }), ready: connection(),
    commits: connection({ commit: { oid: sha, statusCheckRollup: { state: 'SUCCESS' }, checkSuites } }),
  };
}

function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'reviewed-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const api = { viewer: { id: 'operator' }, role: 'MAINTAIN', prs: [candidate()], now: start, writes: [], details: 0 };
  api.rules = [
    { type: 'workflows', parameters: { workflows: [{ path: '.github/workflows/ci-gate.yml', ref: 'refs/heads/main', repository_id: 11 }] } },
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'CI Success' }] } },
  ];
  const fetchImpl = async (url, request) => {
    if (url.endsWith('/variables/CI_SHEPHERD_MODE')) {
      assert.equal(request.method, 'GET');
      if (api.mode === 'missing') return new Response('', { status: 404 });
      return Response.json({ value: api.mode ?? 'act' });
    }
    if (url.endsWith('/rules/branches/main')) {
      assert.equal(request.method, 'GET');
      return Response.json(api.rules);
    }
    assert.equal(url, 'https://api.github.com/graphql');
    const { query, variables } = JSON.parse(request.body);
    const send = (data) => Response.json({ data });
    const repository = { databaseId: 11, nameWithOwner: 'LanternOps/breeze', viewerPermission: api.role };
    if (query.startsWith('query ReviewedCandidates')) {
      const nodes = api.prs.filter((pr) => !api.paged || pr.number === (variables.cursor ? 8 : 7));
      repository.pullRequests = { nodes, pageInfo: { hasNextPage: api.paged && !variables.cursor, endCursor: 'next' } };
    } else if (query.startsWith('query ReviewedDetails')) {
      api.details++;
      api.beforeDetail?.();
      repository.viewerPermission = api.role;
      for (const pr of api.prs) repository[`pr${pr.number}`] = pr;
    } else {
      api.writes.push({ query, variables });
      if (api.lost) return new Response('unavailable', { status: 503 });
      return send({ enqueuePullRequest: { mergeQueueEntry: { enqueuedAt: iso(api.now), pullRequest: { id: variables.id } } } });
    }
    return send({ viewer: api.viewer, repository });
  };
  const gh = createGitHub({ token: 'fake-private-token', fetchImpl });
  const run = (...args) => reviewed(args, { gh, stateDir, clock: () => api.now, scheduled: api.scheduled });
  return {
    api, gh, pr: api.prs[0], run, dir: join(stateDir, 'reviewed'),
    authorize: (pr = '7') => run('authorize', pr, sha), apply: () => run('tick', '--apply'),
  };
}

test('a pilot sends no mutations or local writes, alerts on green + ready after 15 minutes, and pages', async (t) => {
  const { api, run, dir } = setup(t);
  api.paged = true;
  api.prs.push({ ...candidate(8), ready: connection({ createdAt: iso(start - minute) }) });
  const result = await run();
  assert.equal(result.mode, 'pilot');
  assert.deepEqual(result.alerts, [7]);
  assert.deepEqual(result.candidates.map((c) => [c.pr, c.waitingMinutes, c.authorized]), [[7, 15, false], [8, 1, false]]);
  assert.deepEqual(api.writes, []);
  assert.equal(existsSync(dir), false);
});

test('one explicit local approval is single-use, even if the next listing is stale', async (t) => {
  const { run, api, authorize, apply, dir } = setup(t);
  assert.equal((await apply()).enqueued, undefined);
  await authorize();
  const before = readFileSync(join(dir, 'approvals.json'), 'utf8');
  assert.ok(!before.includes('fake-private-token'));
  assert.equal((await run('tick')).candidates[0].authorized, true);
  assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), before);
  assert.deepEqual(api.writes, []);
  api.now += 2 * minute;
  const { enqueued } = await apply();
  assert.equal(enqueued.approvalToEnqueueMs, 2 * minute);
  assert.equal(enqueued.greenToEnqueueMs, 17 * minute);
  assert.deepEqual(api.writes[0].variables, { id: 'PR_7', sha });
  assert.match(api.writes[0].query, /enqueuePullRequest\(input:\{pullRequestId:\$id, expectedHeadOid:\$sha\}/);
  assert.doesNotMatch(api.writes[0].query, /\bmergePullRequest|enablePullRequestAutoMerge|jump:/);
  api.now += 6 * minute;
  await apply();
  assert.equal(api.writes.length, 1);
  assert.deepEqual(readJsonl(join(dir, 'events.jsonl')).map((e) => e.action), ['authorize', 'attempt', 'enqueued']);
});

test('approval before green waits for the exact completed workflow and both successful checks', async (t) => {
  const { api, authorize, apply, pr } = setup(t);
  const ci = pr.commits.nodes[0].commit.checkSuites.nodes[0];
  ci.status = 'IN_PROGRESS';
  await authorize();
  await apply();
  assert.equal(api.writes.length, 0);
  ci.status = 'COMPLETED';
  assert.equal((await apply()).enqueued.pr, 7);
});

test('permission, SHA, CLI values, holds and history fail closed at authorization', async (t) => {
  const { api, pr, dir, authorize, run } = setup(t);
  for (const args of [['--apply'], ['tick', '--act'], ['tick', '--apply', '--force'], ['revoke', '0'],
    ['authorize', '7', 'abc'], ['authorize', '7', sha, 'foo'], ['authorize', '-7', sha]]) {
    await assert.rejects(run(...args), /Usage/);
  }
  api.role = 'WRITE';
  await assert.rejects(authorize(), /permission/);
  api.role = 'ADMIN';
  await assert.rejects(run('authorize', '7', 'b'.repeat(40)), /mismatch/);
  for (const name of ['ci-shepherd:ignore', 'ci-shepherd:hold', 'ci-shepherd:wait-main', 'blocked:design', 'do-not-merge', 'Hold']) {
    pr.labels = connection({ name });
    await assert.rejects(authorize(), /hold/);
  }
  pr.labels = connection();
  pr.attempts = connection({ __typename: 'RemovedFromMergeQueueEvent' });
  await assert.rejects(authorize(), /not_first_entry/);
  assert.equal(existsSync(join(dir, 'approvals.json')), false);
  assert.deepEqual(api.writes, []);
});

test('all required evidence must be complete, current, successful and from both PR workflows', () => {
  for (const change of [
    (c) => { c.statusCheckRollup.state = 'FAILURE'; },
    (c) => { c.statusCheckRollup.state = 'PENDING'; },
    (c) => { c.oid = 'b'.repeat(40); },
    (c) => { c.checkSuites.totalCount++; },
    (c) => { c.checkSuites.nodes[0].app.slug = 'external'; },
    (c) => { c.checkSuites.nodes[0].matchingPullRequests = connection({ number: 100 }); },
    (c) => { c.checkSuites.nodes[0].branch = null; },
    (c) => { c.checkSuites.nodes[0].workflowRun.event = 'push'; },
    (c) => { c.checkSuites.nodes[0].ci.nodes[0].completedAt = null; },
    (c) => { c.checkSuites.nodes[1].workflowRun.file.path = '.github/workflows/other.yml'; },
    (c) => { c.checkSuites.nodes[1].gate.nodes[0].conclusion = 'SKIPPED'; },
    (c) => { c.checkSuites.nodes[1].gate = connection(); },
    (c) => { c.checkSuites.nodes[1].gate.totalCount++; },
    (c) => { c.checkSuites.nodes[0].ci = connection(); },
    (c) => { c.checkSuites.nodes[0].ci.nodes[0].status = 'QUEUED'; },
    (c) => { c.checkSuites.nodes[0].ci.nodes[0].conclusion = 'FAILURE'; },
    (c) => { c.checkSuites = connection(...c.checkSuites.nodes, c.checkSuites.nodes[0]); },
  ]) {
    const pr = candidate();
    change(pr.commits.nodes[0].commit);
    assert.equal(assess(pr, start).since, undefined, String(change));
  }
});

test('re-read immediately before mutation blocks concurrent changes', async (t) => {
  for (const change of [
    (p) => { p.headRefOid = 'c'.repeat(40); },
    (p) => { p.id = 'different'; },
    (p) => { p.changed.nodes[0].id = 'force-pushed-back'; },
    (p) => { p.state = 'CLOSED'; },
    (p) => { p.isDraft = true; },
    (p) => { p.baseRefName = 'dev'; },
    (p) => { p.headRepository.nameWithOwner = 'fork/breeze'; },
    (p) => { p.headRefName = 'gh-readonly-queue/main/pr-7'; },
    (p) => { p.headRefName = 'main'; },
    (p) => { p.isMergeQueueEnabled = false; },
    (p) => { p.autoMergeRequest = {}; },
    (p) => { p.isInMergeQueue = true; },
    (p) => { p.mergeable = 'UNKNOWN'; },
    (p) => { p.mergeStateStatus = 'BLOCKED'; },
    (p) => { p.reviewDecision = 'CHANGES_REQUESTED'; },
    (p) => { p.reviewRequests.totalCount++; },
    (p) => { p.latestOpinionatedReviews = connection({ state: 'CHANGES_REQUESTED' }); },
    (p) => { p.reviewThreads = connection({ isResolved: false }); },
    (p) => { p.labels.totalCount++; },
    (p) => { p.labels = connection({ name: 'ci-shepherd:backoff' }); },
    (p, a) => { a.viewer.id = 'different'; },
  ]) {
    const { api, pr, authorize, apply } = setup(t);
    await authorize();
    api.beforeDetail = () => { if (api.details === 3) change(pr, api); };
    await apply();
    assert.equal(api.details, 3);
    assert.equal(api.writes.length, 0, String(change));
  }
});

test('revoked, expired and superseded approvals stay inert', async (t) => {
  const { api, pr, run, authorize, apply } = setup(t);
  await authorize();
  await run('revoke', '7');
  await apply();
  await authorize();
  api.now += 12 * 60 * minute;
  await apply();
  await authorize();
  pr.headRefOid = pr.commits.nodes[0].commit.oid = 'b'.repeat(40);
  await apply();
  pr.headRefOid = pr.commits.nodes[0].commit.oid = sha;
  await apply();
  assert.deepEqual(api.writes, []);
});

test('the repository kill switch and the local scheduler opt-in are checked again before writing', async (t) => {
  const { api, authorize, apply, dir } = setup(t);
  await authorize();
  api.mode = 'off';
  assert.equal((await apply()).skipped, 'off');
  api.mode = 'bad';
  await assert.rejects(apply(), /invalid value/);
  for (const mode of ['shadow', 'missing']) {
    api.mode = mode;
    assert.equal((await apply()).skipped, 'shadow');
  }
  api.mode = 'act';
  api.scheduled = true;
  const modeFile = join(dir, '..', 'reviewed-mode');
  writeFileSync(modeFile, 'pilot\n');
  assert.equal((await apply()).skipped, 'mode_changed');
  assert.equal(api.writes.length, 0);
  writeFileSync(modeFile, 'apply\n');
  assert.equal((await apply()).enqueued.pr, 7);
});

test('overlapping ticks are locked and bursts are spaced, even after a lost write response', async (t) => {
  const { api, authorize, apply } = setup(t);
  api.prs.push(candidate(8));
  await authorize();
  await authorize('8');
  api.lost = true;
  const first = apply();
  await assert.rejects(apply(), /busy/);
  await assert.rejects(first, /503/);
  api.lost = false;
  api.now += 4 * minute;
  await apply();
  assert.equal(api.writes.length, 1);
  api.now += minute;
  assert.equal((await apply()).enqueued.pr, 8);
  api.now += 5 * minute;
  await apply();
  assert.equal(api.writes.length, 2);
});

test('enqueue requires active main rules for the pinned workflow and CI Success', async (t) => {
  for (const change of [
    rules => rules.pop(),
    rules => rules.shift(),
    rules => { rules[0].parameters.workflows[0].ref = 'refs/heads/other'; },
    rules => { rules[0].parameters.workflows[0].repository_id = 42; },
    rules => { rules[0].parameters.workflows[0].path = '.github/workflows/unpinned.yml'; },
  ]) {
    const { api, authorize, apply } = setup(t);
    await authorize();
    change(api.rules);
    await assert.rejects(apply(), /required checks/);
    assert.equal(api.writes.length, 0);
  }
});

test('scan tracks queue depth and apply only checks authorized PRs', async (t) => {
  const { api, run, apply, authorize } = setup(t);
  api.prs.push({ ...candidate(8), isInMergeQueue: true }, candidate(9));
  assert.equal((await run()).queueDepth, 1);
  await authorize();
  const result = await apply();
  assert.equal(result.queueDepth, 1);
  assert.deepEqual(result.candidates.map(c => c.pr), [7]);
});

test('scheduled scans use the shared tick budget, default off and stay read-only in shadow', async (t) => {
  const { api, gh, authorize, dir } = setup(t);
  const stateDir = join(dir, '..');
  const tick = { gh, stateDir, mode: 'act', repo: 'LanternOps/breeze', now: start, clock: () => api.now };
  const modeFile = join(stateDir, 'reviewed-mode');
  const log = join(stateDir, 'reviewed.log');
  await scheduledReview(tick);
  writeFileSync(modeFile, 'off');
  await scheduledReview(tick);
  writeFileSync(modeFile, 'apply --force');
  await assert.rejects(scheduledReview(tick), /Invalid reviewed-mode/);
  writeFileSync(modeFile, 'apply');
  await scheduledReview({ ...tick, mode: 'off' });
  await scheduledReview({ ...tick, repo: 'other/project' });
  await scheduledReview({ ...tick, now: start - 10 * minute });
  gh.budget = 39;
  await scheduledReview(tick);
  assert.equal(gh.calls, 0);
  assert.equal(existsSync(log), false);

  gh.budget = 500;
  await authorize();
  await scheduledReview({ ...tick, mode: 'shadow' });
  writeFileSync(modeFile, 'pilot');
  await scheduledReview(tick);
  assert.equal(api.writes.length, 0);
  assert.deepEqual(readJsonl(log).map(r => r.mode), ['pilot', 'pilot']);
  writeFileSync(modeFile, 'apply');
  await scheduledReview(tick);
  assert.equal(api.writes.length, 1);
  assert.equal(readJsonl(log).at(-1).enqueued.pr, 7);
  assert.equal(gh.budget, 500);
});

test('a slow scheduled scan restores the shared budget and cannot enqueue after timeout', async (t) => {
  const { api, gh, authorize, dir } = setup(t);
  const stateDir = join(dir, '..');
  await authorize();
  writeFileSync(join(stateDir, 'reviewed-mode'), 'apply');
  const budget = gh.budget;
  api.beforeDetail = () => { api.now += 12 * minute; };
  const tick = { gh, stateDir, mode: 'act', repo: 'LanternOps/breeze', now: start, clock: () => api.now };
  await assert.rejects(scheduledReview(tick), /time limit/);
  assert.equal(gh.budget, budget);
  assert.equal(api.writes.length, 0);
});

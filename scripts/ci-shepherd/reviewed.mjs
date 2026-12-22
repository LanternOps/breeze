#!/usr/bin/env node
// First queue entry only. A maintainer authorizes a specific head locally.
// Each authorization funds at most one mutation, even after a lost response.
// The default tick is read-only. It never invokes the shepherd's act mode.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readModeDetail } from './apply.mjs';
import { createGitHub } from './github.mjs';
import { acquireLock, appendJsonl, releaseLock } from './state.mjs';
import { createWriter, ghCli, readOnlyGitHub } from './writer.mjs';

const REPO = 'LanternOps/breeze';
const SHA = /^[a-f0-9]{40}$/;
const MINUTE = 60_000;
const TTL = 12 * 60 * MINUTE;
const SPACING = 5 * MINUTE;
const CALL_LIMIT = 40;
const root = `viewer { id } repository(owner:"LanternOps", name:"breeze")`;
const LIST = `query ReviewedCandidates($cursor: String) {
  ${root} {
    nameWithOwner viewerPermission
    pullRequests(first:100, after:$cursor, baseRefName:"main", states:OPEN, orderBy:{field:CREATED_AT,direction:ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number isDraft isCrossRepository isInMergeQueue autoMergeRequest { enabledAt } }
    }
  }
}`;
// GitHub's timelineItems.totalCount includes events outside itemTypes.
// Use the actual, filtered last event to detect e.g. a force-push back to
// the reviewed SHA. A previous queue entry belongs to the existing shepherd.
const DETAIL = `
  id number state isDraft headRefName headRefOid baseRefName headRepository { nameWithOwner }
  isMergeQueueEnabled isInMergeQueue autoMergeRequest { enabledAt }
  mergeStateStatus mergeable reviewDecision reviewRequests { totalCount }
  reviewThreads(first:50) { totalCount nodes { isResolved } }
  latestOpinionatedReviews(first:25) { totalCount nodes { state } }
  labels(first:25) { totalCount nodes { name } }
  attempts:timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { __typename } }
  changed:timelineItems(last:1,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT,HEAD_REF_DELETED_EVENT,BASE_REF_CHANGED_EVENT,
    CLOSED_EVENT,LABELED_EVENT,CONVERT_TO_DRAFT_EVENT,REVIEW_REQUESTED_EVENT,AUTO_MERGE_ENABLED_EVENT,
    PULL_REQUEST_REVIEW,REVIEW_DISMISSED_EVENT]) { nodes { ... on Node { id } } }
  ready:timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt } } }
  commits(last:1) { nodes { commit { oid statusCheckRollup { state }
    checkSuites(first:20) { totalCount nodes {
      app { slug } branch { name } matchingPullRequests(first:1) { totalCount nodes { number } }
      workflowRun { event file { path } }
      status conclusion
      ci:checkRuns(first:1,filterBy:{checkName:"CI Success"}) { totalCount nodes { name status conclusion completedAt } }
      gate:checkRuns(first:1,filterBy:{checkName:"CI Gate"}) { totalCount nodes { name status conclusion completedAt } }
    } }
  } } }
`;
const complete = (c) => Array.isArray(c?.nodes) && c.totalCount === c.nodes.length;
const passed = (c) => c?.status === 'COMPLETED' && c.conclusion === 'SUCCESS';
const held = /^(?:ci-shepherd:|blocked\b|hold\b|on[ -]hold\b|queue:hold\b|do[ -]not[ -]merge\b|no[ -]merge\b|release[ -](?:hold|blocker)\b|wip\b)/i;
const commitOf = (pr) => pr?.commits?.nodes?.[0]?.commit;

function checkTime(pr, suites, field, name, file) {
  if (!complete(suites) || !suites.nodes.every((s) => complete(s[field]))) return NaN;
  const matches = suites.nodes.filter((s) => s[field].nodes.length);
  if (matches.length !== 1) return NaN;
  const suite = matches[0];
  const check = suite[field].nodes[0];
  // Wait for the whole PR workflow (including advisory jobs) so the pinned
  // gate can verify and reuse it instead of falling back to a full queue run.
  if (suite.app?.slug !== 'github-actions' || suite.branch?.name !== pr.headRefName ||
      suite.workflowRun?.event !== 'pull_request' || suite.workflowRun.file?.path !== file ||
      !complete(suite.matchingPullRequests) || suite.matchingPullRequests.totalCount !== 1 ||
      suite.matchingPullRequests.nodes[0].number !== pr.number || !passed(suite) ||
      check?.name !== name || !passed(check)) return NaN;
  return Date.parse(check.completedAt);
}

// Explicit review can precede CI. Every check below the "waiting" boundary
// must pass before a tick can use that approval.
export function assess(pr, now) {
  const commit = commitOf(pr);
  if (!pr?.id || pr.headRepository?.nameWithOwner !== REPO || pr.baseRefName !== 'main' ||
      !pr.headRefName || /^(?:main$|refs\/|gh-readonly-queue\/)/.test(pr.headRefName) ||
      !SHA.test(pr.headRefOid) || commit?.oid !== pr.headRefOid) return { blocked: 'identity' };
  if (pr.state !== 'OPEN' || pr.isDraft !== false || pr.isMergeQueueEnabled !== true ||
      pr.isInMergeQueue !== false || pr.autoMergeRequest !== null || pr.attempts?.nodes?.length !== 0) {
    return { blocked: 'not_first_entry' };
  }
  if (!complete(pr.labels) || pr.labels.nodes.some((l) => !l?.name || held.test(l.name))) return { blocked: 'hold' };
  if (![null, 'APPROVED'].includes(pr.reviewDecision) || pr.reviewRequests?.totalCount !== 0 ||
      !complete(pr.reviewThreads) || pr.reviewThreads.nodes.some((t) => t?.isResolved !== true) ||
      !complete(pr.latestOpinionatedReviews) || pr.latestOpinionatedReviews.nodes.some((r) => r?.state !== 'APPROVED')) {
    return { blocked: 'review' };
  }
  const events = pr.changed?.nodes;
  if (!Array.isArray(events) || events.length > 1 || (events.length && !events[0]?.id)) return { blocked: 'history' };
  const binding = { pr: pr.number, id: pr.id, sha: pr.headRefOid, ref: pr.headRefName, event: events[0]?.id ?? null };
  const ci = checkTime(pr, commit.checkSuites, 'ci', 'CI Success', '.github/workflows/ci.yml');
  const gate = checkTime(pr, commit.checkSuites, 'gate', 'CI Gate', '.github/workflows/ci-gate.yml');
  const ready = pr.ready?.nodes?.length === 0 ? 0 : Date.parse(pr.ready?.nodes?.[0]?.createdAt);
  const green = Math.max(ci, gate);
  const since = Math.max(ready, green);
  if (pr.mergeable !== 'MERGEABLE' || pr.mergeStateStatus !== 'CLEAN' ||
      commit.statusCheckRollup?.state !== 'SUCCESS' || !Number.isFinite(since) || since > now) {
    return { binding, waiting: true };
  }
  return { binding, green, since };
}

function verify(data, privileged) {
  const repo = data?.repository;
  if (repo?.nameWithOwner !== REPO || !data.viewer?.id) throw new Error('Unexpected GitHub identity or repository');
  if (privileged && !['MAINTAIN', 'ADMIN'].includes(repo.viewerPermission)) throw new Error('Maintainer permission required');
  return repo;
}

async function details(gh, numbers, privileged) {
  // Small batches keep a scan to a few GraphQL calls. Interpolate only validated integers.
  const fields = numbers.map((n) => {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid PR number');
    return `pr${n}:pullRequest(number:${n}) { ${DETAIL} }`;
  });
  const data = await gh.graphql(`query ReviewedDetails { ${root} { nameWithOwner databaseId viewerPermission ${fields.join('\n')} } }`);
  const repo = verify(data, privileged);
  return numbers.map((n) => {
    const pr = repo[`pr${n}`];
    if (pr?.number !== n) throw new Error(`Unknown PR #${n}`);
    return { pr, actor: data.viewer.id, repoId: repo.databaseId };
  });
}

function matches(auth, binding, actor, now) {
  return auth?.actor === actor && binding && Object.entries(binding).every(([k, v]) => auth[k] === v) &&
    Number.isSafeInteger(auth.at) && auth.at <= now && now - auth.at < TTL;
}

function load(dir) {
  let raw;
  try { raw = readFileSync(join(dir, 'approvals.json'), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { approvals: {}, lastAttempt: 0 };
    throw error;
  }
  const state = JSON.parse(raw);
  if (!state?.approvals || typeof state.approvals !== 'object' || Array.isArray(state.approvals) ||
      !Number.isSafeInteger(state.lastAttempt)) throw new Error('Invalid reviewed queue state');
  return state;
}

function save(dir, state) {
  const temp = join(dir, `approvals.${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(dir, 'approvals.json'));
}

// A successful check named CI Gate is insufficient if the ruleset no
// longer requires the pinned main workflow. Re-read it before enqueue.
async function checkRules(gh, repoId) {
  const { status, body } = await gh.rest('GET', `repos/${REPO}/rules/branches/main`);
  const rules = status === 200 && Array.isArray(body) ? body : [];
  const pinned = Number.isSafeInteger(repoId) && rules.some(rule => rule.type === 'workflows'
    && rule.parameters?.workflows?.some(w => w.repository_id === repoId && w.ref === 'refs/heads/main'
      && w.path === '.github/workflows/ci-gate.yml'));
  const ci = rules.some(rule => rule.type === 'required_status_checks'
    && rule.parameters?.required_status_checks?.some(check => check.context === 'CI Success'));
  if (!pinned || !ci) throw new Error('Cannot confirm both required checks on main');
}

async function scan(gh, state, apply, now) {
  // List only cheap fields. Asking for every PR's rollup in the listing can
  // time out. Apply ticks hydrate only explicitly authorized heads.
  const numbers = new Set();
  const queued = new Set();
  let cursor = null;
  do {
    const data = await gh.graphql(LIST, { cursor });
    const { nodes, pageInfo } = verify(data, apply).pullRequests;
    for (const pr of nodes) {
      if (pr.isInMergeQueue) queued.add(pr.number);
      if (state.approvals[pr.number] || (!apply && !pr.isCrossRepository && !pr.isDraft &&
          !pr.isInMergeQueue && !pr.autoMergeRequest)) numbers.add(pr.number);
    }
    if (pageInfo.hasNextPage && !pageInfo.endCursor) throw new Error('Incomplete PR list');
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);

  const candidates = [];
  const remaining = {};
  const list = [...numbers];
  while (list.length) {
    for (const { pr, actor } of await details(gh, list.splice(0, 5), apply)) {
      const { binding, since, green } = assess(pr, now);
      const auth = state.approvals[pr.number];
      const authorized = matches(auth, binding, actor, now);
      if (authorized) remaining[pr.number] = auth;
      if (since === undefined) continue;
      const waitingMinutes = Math.floor((now - since) / MINUTE);
      candidates.push({ pr: pr.number, sha: binding.sha, greenAt: new Date(green).toISOString(), waitingMinutes,
        authorized: Boolean(authorized), alert: waitingMinutes >= 15 });
    }
  }
  // Discard closed, superseded, expired or held approvals. A pilot never saves this.
  state.approvals = remaining;
  candidates.sort((a, b) => b.waitingMinutes - a.waitingMinutes);
  return { candidates, queueDepth: queued.size };
}

async function run({ action, number, sha, apply }, { gh, dir, clock, scheduled }) {
  const state = load(dir);
  const read = readOnlyGitHub(gh);
  const record = (event) => appendJsonl(join(dir, 'events.jsonl'), { ...event, at: new Date(clock()).toISOString() });
  if (action === 'revoke') {
    delete state.approvals[number];
    save(dir, state);
    record({ action, pr: number });
    return { action, pr: number };
  }
  if (action === 'authorize') {
    const [{ pr, actor }] = await details(read, [number], true);
    const { binding, blocked } = assess(pr, clock());
    if (!binding || binding.sha !== sha) throw new Error(`Cannot authorize #${number}: ${blocked ?? 'head mismatch'}`);
    const auth = { ...binding, actor, at: clock() };
    state.approvals[number] = auth;
    save(dir, state);
    record({ action, pr: number, sha, actor });
    return { action, pr: number, sha, expiresAt: new Date(auth.at + TTL).toISOString() };
  }

  const { candidates, queueDepth } = await scan(read, state, apply, clock());
  const summary = { at: new Date(clock()).toISOString(), mode: apply ? 'apply' : 'pilot', queueDepth, candidates,
    alerts: candidates.filter((c) => c.alert).map((c) => c.pr) };
  if (!apply) return summary;
  save(dir, state);
  const next = candidates.find((c) => c.authorized);
  if (!next || clock() - state.lastAttempt < SPACING) return summary;
  const [{ pr, actor, repoId }] = await details(read, [next.pr], true);
  const auth = state.approvals[next.pr];
  const { binding, since, green } = assess(pr, clock());
  const valid = matches(auth, binding, actor, clock());
  if (valid && since === undefined) return summary; // Checks restarted while scanning.
  delete state.approvals[next.pr];
  if (!valid) {
    save(dir, state);
    return summary;
  }
  await checkRules(read, repoId);
  const mode = await readModeDetail(read, REPO);
  if (mode.warning) throw new Error(mode.warning);
  if (mode.mode !== 'act') return { ...summary, skipped: mode.mode };
  if (!matches(auth, binding, actor, clock())) return { ...summary, skipped: 'expired' };
  if (scheduled && readFileSync(join(dir, '..', 'reviewed-mode'), 'utf8').trim() !== 'apply') {
    return { ...summary, skipped: 'mode_changed' };
  }

  // Consume before the network call. A timeout or crash requires a human
  // to reconcile the outcome. Never retry with an uncertain result.
  state.lastAttempt = clock();
  save(dir, state);
  const attempt = { pr: next.pr, sha: auth.sha, actor, authorizedAt: new Date(auth.at).toISOString(), greenAt: new Date(green).toISOString() };
  record({ action: 'attempt', ...attempt });
  const data = await createWriter({ gh, repo: REPO }).enqueueReviewed(auth.id, auth.sha);
  const entry = data?.enqueuePullRequest?.mergeQueueEntry;
  const at = Date.parse(entry?.enqueuedAt);
  if (entry?.pullRequest?.id !== auth.id || !Number.isFinite(at)) throw new Error('Unconfirmed enqueue, check GitHub before reauthorizing');
  const result = { ...attempt, enqueuedAt: entry.enqueuedAt, approvalToEnqueueMs: at - auth.at, greenToEnqueueMs: at - green };
  record({ action: 'enqueued', ...result });
  return { ...summary, enqueued: result };
}

function parseArgs(args) {
  const [action = 'tick', value, sha] = args;
  if (action === 'tick' && (args.length <= 1 || (args.length === 2 && value === '--apply'))) return { action, apply: value === '--apply' };
  if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) {
    if (action === 'authorize' && args.length === 3 && SHA.test(sha)) return { action, number: Number(value), sha };
    if (action === 'revoke' && args.length === 2) return { action, number: Number(value) };
  }
  throw new Error('Usage: reviewed.mjs [tick [--apply] | authorize PR FULL_HEAD_SHA | revoke PR]');
}

export async function reviewed(args, { gh, stateDir, clock = Date.now, scheduled = false }) {
  const opts = parseArgs(args);
  const dir = join(stateDir, 'reviewed');
  if (opts.action === 'tick' && !opts.apply) return run(opts, { gh, dir, clock });
  const lock = acquireLock(dir, clock());
  if (!lock.ok) throw new Error('Reviewed queue is busy');
  try { return await run(opts, { gh, dir, clock, scheduled }); }
  finally { releaseLock(dir, lock.token); }
}

// Run inside the existing tick lock, call budget and read-only client.
// Leave time before the 15-minute lock expires, including for the final
// request and its possible read retry. Never retry a write.
export async function scheduledReview({ gh, repo, mode, stateDir, now, clock }) {
  if (repo !== REPO || !['act', 'shadow'].includes(mode)) return;
  let local;
  try { local = readFileSync(join(stateDir, 'reviewed-mode'), 'utf8').trim(); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (local === 'off') return;
  if (!['apply', 'pilot'].includes(local)) throw new Error('Invalid reviewed-mode');
  if (gh.budget - gh.calls < CALL_LIMIT || clock() - now >= 10 * MINUTE) return;
  const checkTimeLeft = () => {
    if (clock() - now >= 12 * MINUTE) throw new Error('Reviewed scan exceeded tick time limit');
  };
  const client = {
    readOnly: gh.readOnly,
    graphql(...args) { checkTimeLeft(); return gh.graphql(...args); },
    rest(...args) { checkTimeLeft(); return gh.rest(...args); },
  };
  const budget = gh.budget;
  gh.budget = gh.calls + CALL_LIMIT;
  try {
    const args = local === 'apply' && mode === 'act' ? ['tick', '--apply'] : ['tick'];
    const result = await reviewed(args, { gh: client, stateDir, clock, scheduled: true });
    appendJsonl(join(stateDir, 'reviewed.log'), result);
  } finally {
    gh.budget = budget;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const stateDir = process.env.BREEZE_CI_SHEPHERD_STATE || join(homedir(), '.local/state/breeze-ci-shepherd');
    const gh = opts.action === 'revoke' ? null : createGitHub({
      token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ghCli(['auth', 'token', '--hostname', 'github.com']).trim(),
      budget: CALL_LIMIT, timeoutMs: 15_000,
    });
    console.log(JSON.stringify(await reviewed(process.argv.slice(2), { gh, stateDir })));
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}

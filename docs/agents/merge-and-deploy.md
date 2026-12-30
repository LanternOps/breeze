# Merge queue and production deploy

Moved verbatim from `CLAUDE.md` (2026-10-07). Read before merging a PR or deploying to the EU/US droplets.

## PR Merge Process — merge queue (since 2026-09-07)
- Enqueue a reviewed, green PR with `gh pr merge <N>`. GitHub builds a merge group on top of the entries ahead of it. The queue owns the squash strategy and lands entries in order. Leave off the strategy and admin flags.
- **Never `--admin`.** Admin bypass skips the queue and lands the commit directly, which is exactly what produced the 09-06/09-07 pile-ups: concurrent sessions each admin-merging cancelled 59 of 80 main CI runs in 48h, so main's true state was never evaluated, and sibling PRs went CONFLICTING mid-sweep. Reserve `--admin` for a genuine emergency (main red and the fix itself cannot pass the queue), say so in the PR, and immediately run `gh workflow run CI --ref main` — `ci.yml` no longer runs on pushes to main (queue landings were already evaluated on their merge-group ref), so a bypass merge is untested until you dispatch it.
- Both `CI Success` and the pinned `CI Gate` workflow are required. The ruleset requires zero GitHub approvals. Complete the `/pr-review-toolkit:review-pr` review round and record it on the PR. Only `ci.yml` may report `CI Success`, including for docs-only changes that run `docs-check` and skip code jobs.
- The queue classifies the merge-group diff again. Smoke jobs block applicable queue entries even though they are advisory on PRs. Only the pinned gate can authorize reuse of PR results. Ambiguous selection falls back to full checks. Investigate failures and re-enqueue after a fix.
- Any session may enqueue its own reviewed, green PR as soon as it is ready. For a [reviewed commit awaiting CI](../../scripts/ci-shepherd/README.md#first-queue-entry-for-a-reviewed-commit), a maintainer can authorize that exact SHA locally. Start with the read-only pilot. Keep coordinated release batches manual.
- Native stacked PRs work with CI and the merge queue for docs-only changes (trial 2026-12-08); wave PRs stay based on `main` until a code stack has been through. See `docs/agents/stacked-prs.md`.

## CI Gate (pinned merge-queue gate, #10746)

`.github/workflows/ci-gate.yml`, job `CI Gate`. An org ruleset requires it and reads it from `main`, so a change cannot edit the gate that judges it. `CI Success` stays required and means what it did.

The active organization ruleset runs the pinned workflow even though both ordinary triggers filter on the never-matching branch `ci-gate-ruleset-only`. Check enforcement with `gh api repos/LanternOps/breeze/rules/branches/main --jq '[.[]|select(.type=="workflows")]'`. The endpoint lists the workflow rule only under Active enforcement. Evaluate and Disabled both return an empty list. The rollout steps are in `docs/superpowers/plans/ci/2026-11-05-ci-throughput-w02.md`.

**What it does:**
- `merge_group`: `ci-gate.mjs select` first publishes the entry's queue selection (below). Then `ci-gate.mjs verify` waits for the entry's `ci.yml` run, classifies the entry diff with the **base** revision's classifier, and runs the **base** revision's `ci-success` script against job results from the Actions API and that selection. Exit 0 only on `verdict=pass`.
- `pull_request`: `ci-gate.mjs anchor` passes at once and uploads a record of the merge commit tested, for W05. A green `CI Gate` on a PR says nothing about tests. `CI Success` still judges the PR.

**What it claims:** a PR cannot lower its own selection by editing the classifier, floor, reader map, the `changes` job, `ci-success.needs` or the `ci-success` script, or by skipping, removing or renaming a required job.

**What it does not claim:** it does not prove tests ran honestly. A PR can still replace a job's `run:` under the same id, and can edit `package.json` test scripts, vitest config or the tests themselves. Do not describe it as more than a selection check.

**Reading a run.** Each run logs exactly one `ci-gate: verdict=… reason=… event=… base=… head=… ci_run=… attempt=… policy_paths=… flags=… oracle=… thin=…` line. `thin=…` counts the jobs the published selection let this entry skip: 0 unless it said `mode=thin`, `none` on a PR. `ci-gate-identity:` has the workflow ref and sha. Reasons:

| Reason | Meaning |
|---|---|
| `required_jobs_passed` | pass |
| `required_jobs_failed:<jobs>` | the base script said no; these jobs are why |
| `required_jobs_failed` | the base script said no, and no single job explains it; read the `ci-gate-script:` lines |
| `thin_skip_unjustified:<jobs>` | the base script said no, and every job it blames is a thinnable job that was skipped though the published selection did not list it. A selection fault, not a test failure: the entry's CI skipped a job nothing allowed it to skip, either because the PR's own `ci.yml` skips it or because a thin queue consumer misread the list. If the PR does not explain it and the thin queue is on, turn the thin queue off |
| `not_pinned` | the workflow sha is not on `main`, so this is not the pinned copy, or the check could not run; `ci-gate-detail:` says which |
| `base_unreadable` | a queue sha, base or head, could not be fetched or read; `ci-gate-detail:` says which and why |
| `head_unreadable`, `head_unparseable`, `aggregator_unparseable`, `aggregator_exec`, `duplicate_job_name`, `continue_on_error_unsupported` | the verdict could not be computed; fails closed |
| `ci_run_missing` | no `ci.yml` run for this exact sha within 15 minutes |
| `ci_cancelled` | the entry's CI run was cancelled, usually a stale group |
| `deadline` | still not finished after 140 minutes |
| `api_error` | the Actions API failed for 15 consecutive minutes; infrastructure, not the PR |
| `wrong_event`, `invalid_repository`, `error` | a bug in the gate or its wiring |
| `anchor_written` | PR only: the anchor was recorded |
| `merge_head_mismatch`, `anchor_invalid_input`, `anchor_error` | PR only, and still `verdict=pass`: no anchor was written, because `github.sha` was not a merge of the head, an input was bad, or writing it failed |

`oracle=disagree:<n>` is a warning and never changes a verdict, but it means the gate's rollup differs from `needs.<job>.result`. Look into it. On a PR, no anchor is safe: W05 treats it as "run everything". So when counting verdicts, read `reason`, because a PR with no anchor also logs `verdict=pass`.

**The queue selection (W05, #10749).** Before CI fans out, a queue run's `select` step decides which jobs the entry may skip, writes `ci-gate-selection.json`, and the next step uploads it as `ci-gate-selection-attempt-<n>` (kept 7 days; the one soft step, since a failed upload only means CI finds no list and runs everything). `verify` then judges the entry against exactly that file: only `mode=thin` hands its `thin_skip` list to the base revision's `ci-success` as `THIN_SKIP`, and a base without the W05 block ignores it. A `mode=full` file lists nothing. A file that is missing, unreadable, or for another head, base, ref, run or attempt is judged as `mode=full` and logs `ci-gate-detail: selection unusable: …`. A thin list only ever removes jobs: `would_skip`, intersected with the thinnable jobs (W04's build, unit, integration and reader classes) and with the base `ci-success`'s case labels. A re-run of the gate re-publishes attempt 1's file rather than choosing again, because CI may already have acted on it. With `CI_THIN_QUEUE` unset or `off`, every selection is `mode=full reason=thin_disabled`, so the selection changes nothing.

Each queue run logs one `ci-gate-selection: mode=… reason=… thin_queue=… thin_skip=… source_attempt=… would_reason=… would_thin_skip=… pr=… head=… B=… p=… …` line; the fields after `would_thin_skip` are the candidate-side `queue-selection:` line's. `would_reason` and `would_thin_skip` are what `enforce` would have published. They are logged only, so the shadow record (and the audit sample's list) survives the kill switch without any file carrying a list. `select` always exits 0: an exception is `reason=error`, and its children and sleeps stop after 3 minutes so it cannot eat the wait `verify` needs. Its evidence comes only from sources the candidate cannot write: anchors from pinned gate runs, and the latest attempt of the PR's newest `ci.yml` run, judged by the base's script and classifier. `provenance.json` is never read. A pinned run is one at `.github/workflows/ci-gate.yml` whose `workflow_id` is not listed by `actions/workflows`, with a `ci-gate-identity:` line naming `@refs/heads/main`. `record_stats` has the detail. Each of these means "run everything":

| Reason | Meaning |
|---|---|
| `thin_disabled` | `CI_THIN_QUEUE` is neither `enforce` nor `shadow`; `would_reason` says what enforce would have done |
| `not_pinned`, `base_unreadable` | as for the verdict: not the pinned gate, or a queue sha could not be fetched |
| `no_base_flags` | the base classifier's flags could not be computed, so no selection was |
| `no_anchor` | no usable anchor for this head: no gate run, nothing written, expired after 7 days, or rejected (`record_stats.rejected`) |
| `anchor_not_pinned` | anchors exist, but only from runs that are not the pinned gate (`record_stats.not_pinned`); a PR enabling its own copy of the gate looks like this |
| `anchor_policy_in_p` | an anchor's files include a policy path |
| `anchor_base_not_on_main` | an anchor's base is not a commit `main` has pointed at (its first-parent line): a stacked pull request, whose merge commit sits on its parent branch. Nothing is read from that base |
| `no_verified_pr_run` | the PR's run did not pass the base's script, or could not be checked (`record_stats.verification`) |
| `thin_unsupported_at_base` | the base revision's `ci-success` has no W05 block it can read exactly, so it could not excuse a skip |
| `nothing_to_skip` | nothing in `would_skip` is both thinnable and labelled at the base |
| `audit_sample` | under `enforce`, one thin-eligible entry in 5 (by head sha) runs full while logging the list it would have skipped |
| `attempt1_selection_missing` | a re-run found no usable attempt-1 selection in its own run; if CI already skipped jobs, the entry goes red, which is the safe direction |
| `error` | a bug or an unreadable input; `error` on the line has the cause |
| `selection_time_limit`, `selection_ancestry`, `base_io_refused` | text rather than a `reason=` value: usually in `error` under `reason=error`. Out of time, the check that a run's sha is on `main` or the listing of `main` for an anchor's base could not run, or a read tried to run something other than the base classifier. Running out of time can also show as `delta_uncomputable` or `no_verified_pr_run`, and a child killed at the limit shows a timeout error |

Any other reason is a W4 fallback (`stale_base`, `entry_outside_p`, `entry_not_single_commit`, and so on). `mode=shadow` carries the real list but means "run everything" too.

**Changing the gate.** Any PR changing `ci-gate.mjs` or `ci-gate.yml` attaches a green replay run: `gh workflow run CI --ref <branch>`, then read the `ci-gate-replay:` line (`disagreements=0 controlFailures=0`). The dispatch cannot run `ci-gate.yml` itself. `pinned-ci-gate-invariants` in `check-workflow-security.mjs` fixes the workflow's shape.

**Removing a required job takes two PRs.** The queue judges a PR with its base's `ci-success`, so deleting a job in the PR that drops it reads as `missing` and goes red. First drop it from `ci-success`'s `needs` and script, keeping the job. Delete the job in a later PR, once the first has landed. Changing only a display name needs no staging: job ids are the identity.

### Thin queue kill switch

`CI_THIN_QUEUE` is a repository variable that the gate's `select` step reads (W05, #10749). Unset or `off`, the default: every queue selection is `mode=full`, so CI runs everything. `shadow`: the gate publishes its real list but CI still runs everything, as a dress rehearsal. `enforce`: CI may skip what the list allows, and the gate judges the entry against that list. Any other value counts as off.

- Turn it off with `gh variable set CI_THIN_QUEUE --body off -R LanternOps/breeze` and confirm with `gh variable get CI_THIN_QUEUE -R LanternOps/breeze`. Anyone working the queue may do this unprompted; tell the owner.
- A change applies from the next queue entry. Entries already running finish under the list their gate published, so a flip never ejects anything. If a thin entry may have let a failure through, also remove and re-add every in-flight entry whose gate published `mode=thin`, so each one rebuilds in full.
- Never set the ruleset to **Evaluate** while `CI_THIN_QUEUE` is `enforce`: in Evaluate the gate still runs and publishes, so CI would skip jobs while nothing enforces the verdict.

### Thin queue negative leg (N3)

N3 proves that a queue entry whose own CI skips a thinnable job the gate never listed is ejected, with `CI Gate` red as `thin_skip_unjustified:<job>`, even though the entry's own `CI Success` is green. The tamper is one line: the `changes` job's `thin_skip` output hard-codes `,test-shared,` instead of reading the gate's selection. `.github/scripts/thin-queue-n3.mjs` makes that edit, and also rewrites the three pins in `queue-selection.test.mjs` that the untampered line satisfies (two literals of the line, and T6's count of lines reading the consume step), so the throwaway passes its own PR CI. (The first attempt, PR 11583, changed only `ci.yml` and could not be enqueued.)

**Automated, on every PR.** The `N3 automated` tests in `ci-gate.test.mjs` run the gate's real `select` and `verify` on an entry whose head carries exactly this tamper, under `THIN_QUEUE=shadow`, and expect `verdict=fail reason=thin_skip_unjustified:test-shared … thin=0` with exit 1. Controls: the entry's own `ci-success` passes the same jobs, the same entry with `test-shared` run passes, and a forged selection file cannot excuse the skip. The `N3 tamper` tests fail if `ci.yml` or its pins move, so the live steps below cannot silently go stale.

**Live, once, on the owner's go** (the automated leg cannot prove the ruleset, the pinned gate's checkout, or the ejection itself). Run it with `CI_THIN_QUEUE` at `shadow`, as the plan's S1 does:

1. `gh variable get CI_THIN_QUEUE -R LanternOps/breeze` says `shadow`.
2. From a fresh `origin/main`: `git switch -c test/n3-thin-skip-unjustified origin/main`, then `node .github/scripts/thin-queue-n3.mjs apply`. `git diff --stat` shows exactly `ci.yml` (1 line) and `queue-selection.test.mjs` (3 lines). A `stale` error means the tamper no longer matches the tree: stop, fix `thin-queue-n3.mjs` in its own PR first.
3. Every suite `lint` runs is green on the tampered tree: `node --test .github/scripts/*.test.mjs scripts/ci-shepherd/*.test.mjs`. A test that newly pins the output line fails here, not in PR CI; teach `thin-queue-n3.mjs` about it in its own PR first. (`the real TimingSequencer …` needs `pnpm install` locally; it does not read `ci.yml`.)
4. Commit, push, open the PR with the title `test(ci): N3 negative leg — DO NOT MERGE (throwaway, #10749)`, body `Refs #10749`, and the label `ci-shepherd:ignore`, so the shepherd never re-queues it. Do not turn on auto-merge.
5. Wait for the PR's `CI Success` to be green. `test-shared` is skipped there too (the hard-coded list applies to every event) and the PR's own `ci-success` counts it as satisfied. The iOS build runs, because `ci.yml` is a native input.
6. Enqueue it once: `gh pr merge <N> -R LanternOps/breeze`.
7. Expected, and the evidence to post on #10749:
   - the merge-group `CI` run: `Test Shared` skipped, `CI Success` green;
   - the `CI Gate` run (`gh run list -R LanternOps/breeze --workflow "CI Gate" --event merge_group --limit 5`, then `gh run view <id> --log | grep -E 'ci-gate(-selection)?:'`): `ci-gate-selection: mode=full …` (the entry changes a policy path, so its list is empty), then `ci-gate: verdict=fail reason=thin_skip_unjustified:test-shared … thin=0`;
   - the PR's timeline shows it removed from the queue for failed checks.
8. **If it merges, the gate failed open.** Set `CI_THIN_QUEUE=off` at once, revert the merge in a PR, report it. G3 stays blocked.
9. Close the PR and delete the branch: `gh pr close <N> -R LanternOps/breeze --delete-branch`.

### CI Gate rollback

**Under Active, a broken gate blocks its own fix**, and a revert of itself. Enforcement goes off first, always, and only the owner can do it (`admin:org`).

0. Turn the thin queue off first: `gh variable set CI_THIN_QUEUE --body off -R LanternOps/breeze`, then confirm with `gh variable get CI_THIN_QUEUE -R LanternOps/breeze`. In Evaluate the gate still runs and publishes its selection, so CI would keep skipping jobs while nothing enforces the gate's verdict.
1. The owner sets the org ruleset to **Evaluate** or **Disabled**. In the UI: LanternOps → Settings → Repository → Rulesets → `Breeze pinned CI gate` → Enforcement status. By API: find the id with `gh api orgs/LanternOps/rulesets --jq '.[]|{id,name,enforcement}'`, then `gh api -X PUT orgs/LanternOps/rulesets/<id> -f enforcement=evaluate`.
2. Confirm with `gh api repos/LanternOps/breeze/rules/branches/main --jq '[.[]|select(.type=="workflows")]'`. An empty list means the rule is no longer enforced, because that endpoint returns only active rules. `gh api orgs/LanternOps/rulesets/<id> --jq .enforcement` shows which state it is in.
3. Only then touch the workflow or `ci-gate.mjs`.

Do not remove or rename `ci-gate.yml` while the rule is Active.

## Production Deploy (EU + US droplets)

Droplets pull from `/opt/breeze` and use mutable image tags driven by `BREEZE_VERSION` in `/opt/breeze/.env`. The flow is:

```bash
ssh root@<droplet> "cd /opt/breeze && \
  cp .env .env.bak-pre-<new-version> && \
  sed -i 's/^BREEZE_VERSION=.*/BREEZE_VERSION=<new-version>/' .env && \
  sed -i '/^BREEZE_API_IMAGE_TAG=/d' .env && \
  W=\$(grep -qE '^COMPOSE_PROFILES=.*worker-split' .env && echo worker || true) && \
  docker compose pull api web portal \$W && \
  docker compose up -d binaries-init api web portal \$W && \
  docker image prune -af --filter 'until=168h' && \
  docker builder prune -af"
```

Then `curl -sf https://<region>.2breeze.app/health` to verify (200 = healthy).

**Two droplet-local overrides the line above handles** (both added 2026-10-07):
- **Worker split.** A droplet running the optional `worker` container (`COMPOSE_PROFILES=worker-split` in `.env`, see `apps/docs/src/content/docs/deploy/worker-split.mdx`) must roll it with the API, or it keeps running the old image's job code against the new schema. `W` adds it to the pull/up only where the profile is on.
- **API hotfix pin.** `BREEZE_API_IMAGE_TAG` in `.env` pins the API (and worker) image to a hotfix tag independently of `BREEZE_VERSION`. A full release must drop it, or the API stays on the hotfix image while `/health` reports the new version (compose sets `APP_VERSION` from `BREEZE_VERSION`); only the parity check below shows it, as SKEW. The `sed` deletes it.

**The two prune lines are part of the deploy, not optional cleanup.** Every release pulls a fresh set of images and nothing removes the previous ones. On 2026-09-22 stale images held 18 GB on US and 20 GB on EU (about 75% of all image storage), and the US root disk had already hit 100% twice (09-04, 09-06). `prune -a` only removes images no container references, running or stopped, so the locally built `breeze-billing:local` survives. The `until=168h` filter keeps last week's images so a rollback to the previous `BREEZE_VERSION` needs no re-pull.

**Local image builds MUST stamp the version — hard rule (2026-12-30).** The Dockerfile defaults (API `APP_VERSION=0.2.0`, web `PUBLIC_APP_VERSION=0.1.0`, empty `BUILD_STAMP`) are upstream placeholders and must never ship: a bare `docker build` makes the sidebar report those defaults instead of the release. Every locally built image carries `--build-arg APP_VERSION=$BREEZE_VERSION --build-arg BUILD_STAMP=DT-<UTC YYYYMMDDHHMM>-<short-commit>` (web: `PUBLIC_APP_VERSION` + `PUBLIC_BUILD_STAMP`, same values). The working baseline is always the latest breezermm stable named by `.env` `BREEZE_VERSION` (0.134.0 at the time of writing) — never the Dockerfile defaults, never an older release. On the dove droplet `/opt/breeze/scripts/build-stamped.sh api|web|both [tag]` does this mechanically; prefer it over a hand-rolled `docker build`. Regression that prompted the rule: the fixes3–fixes6 rebuilds dropped the args and the sidebar read Web 0.1.0 · API 0.2.0 until fixes7 re-stamped `0.134.0` + `DT-202612301442-4c283416`.

**The service list is hand-maintained and WILL go stale — always assert version parity after deploying.** The line names services explicitly (not a bare `docker compose pull && up -d`) because `billing` builds from a local `breeze-billing:local` image with no registry to pull from, and a bare `up -d` would needlessly bounce `caddy`/`redis`/`tunnel`. The cost is that adding a new first-party service silently breaks the rollout: `portal` was added in v0.94.0, never made it into the deploy line, and sat on `0.94.0` through five releases while `/health` reported `0.98.1` — a portal fix from v0.97.0 was invisible in production for 11 days (2026-07-20). Watchtower is not a backstop: it runs `WATCHTOWER_LABEL_ENABLE=true` and no service carries the label, so it updates nothing.

`/health` is served by the API and cannot detect this, so enumerate what is actually running instead of trusting the list:

```bash
ssh root@<droplet> "cd /opt/breeze && set -a && . ./.env && set +a && \
  docker ps -a --format '{{.Names}}\t{{.Image}}' | grep 'ghcr.io/lanternops/breeze/' | \
  while IFS=\$'\t' read -r n i; do t=\${i##*:}; \
    [ \"\$t\" = \"\$BREEZE_VERSION\" ] && echo \"OK    \$n \$t\" || echo \"SKEW  \$n \$t (expected \$BREEZE_VERSION)\"; done"
# every line must be OK; any SKEW means that service was never rolled.
```

### Several API processes (multi-API override, #14262)

Where `.env` sets `BREEZE_API_SLOTS` and the stack runs `deploy/docker-compose.multi-api.yml`, the line above is wrong twice: it names only `api` (slot `api-1`), so `api-2..N` stay on the old image, and a plain `up -d` recreates every API process together, which drops every agent socket at once and boots several versions concurrently (#14378 items 1 and 2 are not fixed for that). Roll one process at a time with the server-paced drain instead. `BREEZE_API_DRAIN_TOKEN` must be set (at least 32 characters); without it the drain answers 404 and the script stops.

First check that the other processes can carry the whole fleet (**Can the others carry the fleet?** below). Do not roll a release with a database change that the running version cannot live with, or one that skips a release: both versions run at the same time. Then edit `.env`: `BREEZE_VERSION`, and with the shipped compose files also the image of each service, by digest (`BREEZE_API_IMAGE_REF`, `BREEZE_WEB_IMAGE_REF`, `BREEZE_PORTAL_IMAGE_REF`, `BREEZE_BINARIES_IMAGE_REF`). From a repo checkout:

```bash
ssh root@<droplet> 'cd /opt/breeze && bash -s -- roll' < scripts/prod/multi-api-roll.sh
```

`scripts/prod/multi-api-roll.sh` rolls the slots in `.env` one at a time: it drains a slot, replaces it, waits until it serves, and goes to the next one. Then it recreates `worker`, `web` and `portal`: **that last step restarts them.** It says "Done" only when every slot serves and all of these run on their target images. It reads `.env` as data and nothing in it runs. It does not prune images; the prune lines above still belong to the deploy.

- **The agent binaries move with the release.** The script runs `binaries-init` itself, once, when the first slot is out of service and just before it is replaced. So a drain that stops at the first slot leaves the volume as it was, and a rollback takes the volume back too. The order matters with `BINARY_SOURCE=local`: a hosted API process refuses to start over the binaries of another release. From then on, until it is replaced itself, a process on the old release hands out the new release's agent files, also when asked for its own version (`BINARY_SOURCE=local` only; with object storage, once a new process has copied them there, but the Windows MSI at once). Do not restart such a process by hand; run `roll` again instead. A roll that ends early in this state says so.
- **Order:** the AI slot goes last, so AI sessions are cut once. Before each drain the script checks that every other process answers `/health/serving` `ok` (not `/ready`, which stays 200 on a draining process): a drain sends its agents to them. Size for N−1 (spec W5c's "start the replacement capacity first" does not apply to fixed slots).
- **Can the others carry the fleet?** While one process drains, the others carry every agent, and all of its plain HTTP moves to them within seconds. In our lab, with 2,000 agents on an 8 vCPU / 16 GB host, two processes could not do it: the drains stopped by themselves after 2 to 5.5 minutes and nothing was replaced. Three could. Two could at 1,000 agents. Check before you start: every process shows `breeze_admission_level` 0, and the mean of `avg_over_time(breeze_nodejs_eventloop_utilization[15m])` over the API processes, times N/(N−1), stays well under 1. In the lab the drains that finished had about 0.6 and those that stopped had 1.15 or more; nothing in between was measured. If it does not fit, add a process or roll without a drain (below).
- **After a stop, run the same command again.** A slot is skipped when its container runs the target image (by image id, not tag) and Compose would not recreate it for a changed setting; it is undrained if an earlier run left it drained. So a change of `.env` alone is rolled the same way. One run at a time: a second one in the same directory is refused, and a lock whose run is gone is taken over.
- **The slot list must match.** The script refuses a slot named twice, one that the Compose configuration does not have, and an API process of the configuration that `BREEZE_API_SLOTS` does not list.
- **Roll without a drain:** `bash -s -- roll --no-drain`. For each slot it runs `docker compose stop <service>`, then `up -d --no-deps <service>`, waits for `/health/serving`, and goes to the next slot. A stopped process closes its agents' sockets at once, each with a time to come back. Measured in our lab with `docker stop` on one of three processes at 2,000 agents: the process ended after 6 s, its agents were back in 68 s, and none failed to connect. It needs no drain token; `rebalance` does.
- **The last serving process is not drained.** The API refuses a drain (409 `last_serving_process`, nothing changes) while no other live process serves, read from the live-instance registry, and refuses it (409 `serving_state_unknown`) when Redis cannot answer. `drain --force` overrides both and is recorded in the audit row: only for a deliberate full stop. The registry knows a process serves from its last refresh, so a process that crashed still counts for up to 30 s (its key's lifetime); the script's own `/health/serving` check of every other slot covers that, and its `sleep 12` gives a restarted process one refresh before the next drain reads it.
- **Restart or cancel to undrain.** A drained process stays out of the proxy until it is restarted or cancelled (a drain stopped at its hold bound serves again by itself, outside a shutdown): `docker exec <container> node dist/scripts/api-drain.cjs cancel` (`breeze-api`, `breeze-api-2`, …) stops a drain, finished or not, and the process serves again (it holds few agents until a rebalance). When the script ends early, an interrupted or lost session included, it cancels its drain. A slot that it had stopped, or was replacing, it starts again: on the old release while the binaries volume is still there, else on the new one. A run that is killed outright (SIGKILL, or a host that goes down) can do neither; see **Alerts** below.
- **What a drain does:** `/health/serving` answers 503 at once, the proxy ejects the process within about 6 s, then the agents get a drain frame with their redial window and a 1001 close, in batches spread over 5 minutes and never faster than half of what the other *live, serving* processes' socket accept limits admit (shared with any other process draining at the same time). Remote sessions on the process end as on any move, after its other agents.
- **The drain paces on the processes that take the agents (#14773).** Each process publishes its admission level (`breeze_admission_level`) to the registry on every change and every 10 s refresh, with a 15 s expiry. Only a process in admission `enforce` mode publishes a level above 0: in `observe` and `off` (`BREEZE_ADMISSION_MODE`) it refuses nothing, so it publishes 0 and never holds or refuses a drain. The drain holds its closes while any of those processes reports level 1 or more, while one has no current level record, while none serves, and while the registry cannot be read. It closes again only after they have read level 0 for 10 s in a row, the agents' redial window, so the first close does not come at 6 s: in our lab it came 12 to 13 s after the call when they stayed clear. While held, nothing closes and the 5-minute spread pauses; `status` shows `hold` (reason, held time, each process's level), and `breeze_api_drain_hold{reason}` and `breeze_api_drain_held_seconds_total` show it in metrics.
- **A drain stops when its takers stay overloaded.** One unbroken hold of 2 minutes (a clear spell shorter than 10 s does not break it), or 5 minutes held in all (`--max-hold-ms N` changes the total, at least 20 s), stops the drain: nothing more closes, nothing is forced, and the process serves again, as after `cancel`. `drain --wait` then exits 1 with the reason, and the script stops. It means the other processes could not carry this one's agents (N−1 too small for the fleet, or a quieter window needed); add capacity, or roll without a drain, before you replace it. `breeze_api_drain_hold_limit_total` counts these stops.
- **A drain is refused while the processes that would take the agents already shed load** (409 `survivors_overloaded`), or while one publishes no level (409 `survivor_load_unknown`). Nothing changes. Withdrawing a process moves all of its plain HTTP to the others at once, before any hold can act. Right after a replacement this is normal: the others are still taking the agents. The script tries again 5 times, 30 s apart, and stops at any other refusal. `drain --ignore-load` drains anyway: the drain still holds its closes while one of them reports level 1 or more, and paces a process with no level record (an older build, or a record that lapsed) at the configured rate instead of holding on it. `--force` (a deliberate full stop) skips this refusal and the holds, and paces as before.
- **`drain --wait`** prints progress and exits 0 when the process holds no agent socket and no remote-session stop is pending. It exits 1 when the drain stopped at its hold bound, and 2 one minute after the end it expected plus the time its closes were held (then the script stops: find out why before you stop a process that still holds agents).
- **Stopping a draining process** lets the drain go on first, paced and held as above, for up to 5 minutes (the override's stop grace is 7 minutes); no cancel is accepted meanwhile. A drain that reaches its hold bound during that wait stays withdrawn, and the shutdown close takes the rest. Whatever is left then closes at once. That applies too to a process stopped without a drain: its sockets close at once, before its database pool closes. The redial window is sized for what the most loaded of the other processes admits at its current level, at most 10 minutes (the longest the agent honours). When the registry cannot be read, or no other process serves, it is the window of the configured slots, as before the paced drain.
- **Alerts.** `BreezeApiProcessLeftDrained` fires when a process has been draining or drained for 15 minutes, `BreezeApiDrainStoppedAtHoldLimit` when a drain or shed stopped at its hold bound (`monitoring/rules/breeze-rules.yml`). A slot that is stopped exports nothing, so neither fires for it: `APIServiceDown` does, after 2 minutes. Each process exports only its own state, so Prometheus must scrape every slot for all three. The shipped `monitoring/prometheus.yml` scrapes `api:3001` only: add `api-2:3001` and the further slots to that job.
- **Rebalance afterwards.** Agent sockets are long-lived, so the process replaced last ends with few or none. `rebalance` (below) waits until the socket counts add up to the fleet, or stay within 1 % for 30 s: read right after a roll of two processes in our lab, they covered 7 to 40 % of the agents. After 10 minutes without that it stops and sheds nothing. Then it sheds `count - min` from each process above the minimum, one process at a time. That closes more sockets than it moves (2,000 closes to move about 670 at three processes), but fewer do not even them out: the proxy's round robin gives each process, the shedding one included, 1/N of the closes. A `shed` holds its closes the same way as a drain, counting this process's own level too, and stops short at the same bound; the script then stops, and you run it again later. `roll` prints the command with the fleet it counted before it started:

```bash
ssh root@<droplet> 'cd /opt/breeze && bash -s -- rebalance --fleet <N>' < scripts/prod/multi-api-roll.sh
```

- **Parity covers every slot.** `roll` checks this itself before it says "Done". The `docker ps` check above lists every container of the image, `breeze-api-2..N` included, and also covers `worker`, `web` and `portal`: run it as usual. `breeze-api-shared-init` shows SKEW there: it has exited, it only prepares the shared directories, and this roll does not recreate it.
- **Rollback** is the same command with the previous version and images in `.env`. A process that does not run, or that answers nothing because it cannot start on the new image, goes first and without a drain: it holds no agents.

**Assert every promoted agent slot is still downloadable (#12843).** Hosted runs `AGENT_AUTO_PROMOTE=false`, so after a deploy the promoted release is the *previous* one while the binaries volume holds only the new build. The Windows install command pins its download to the promoted version, so that download must be served from the kept copy in object storage (`agent/versions/<version>/`). A release synced before the kept copies existed has none, and new installs 409 until you promote. Run from anywhere:

```bash
U=https://<region>.2breeze.app/api/v1
for slot in windows/amd64 linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
  os=${slot%/*}; arch=${slot#*/}; p=$os; [ "$os" = darwin ] && p=macos
  v=$(curl -sf "$U/agent-versions/latest?platform=$p&arch=$arch&component=agent" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
  [ -n "$v" ] || { echo "FAIL  $slot: no promoted version"; continue; }
  code=$(curl -s -o /dev/null -w '%{http_code}' "$U/agents/download/$os/$arch?version=$v")
  case $code in 200|302) echo "OK    $slot $v ($code)";; *) echo "FAIL  $slot $v ($code)";; esac
done
# every line must be OK. FAIL with 409 = the promoted release's bytes are gone:
# promote the deployed release, or roll back, before new installs are attempted.
```

The loop probes the agent component only, because that is what the install command downloads. Watchdog, backup and user-helper are kept the same way. A pinned download of one of them 409s only when the agent's does too.

**The proxy config is not part of the image roll — check it for drift on every deploy (#11647).** The droplets run their own copy of `Caddyfile.prod`, not the repo file, so a route added in the repo never reaches production unless someone carries it over. `@webBillingAutopay` (added in v0.122.0) was missing from both regions for weeks, and `/billing/autopay` served the billing sidecar instead of the Autopay page. Run from a repo checkout (the script is pinned to the release's file by `--repo`):

```bash
git show v<new-version>:docker/Caddyfile.prod > /tmp/release.Caddyfile
ssh root@<droplet> "cd /opt/breeze && docker compose exec -T caddy cat /etc/caddy/Caddyfile" | \
  node scripts/prod/caddy-route-parity.mjs drift --running - --repo /tmp/release.Caddyfile
# OK = every repo matcher is present and every /billing/<page> carve-out sits ahead of the sidecar route.
# DRIFT lines name what to carry over. Hosted-only extra matchers are fine; a repo matcher
# the region deliberately omits goes in --allow @name (say why in the deploy notes).
node scripts/prod/caddy-route-parity.mjs smoke --url https://<region>.2breeze.app
# Unauthenticated GETs: FAIL means that /billing/<page> returns the same response as /billing (the sidecar),
# or a 404/5xx.
```

After carrying a route over: `docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile`, then `docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile` (graceful, no restart), then run both checks again.

**Required env vars added by v0.65+ — droplets without these refuse to start:**

- `RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS` — base64 SPKI of the Ed25519 release manifest signing key. Source: `internal/release-keys/release-manifest.ed25519.pub` (the base64 between `-----BEGIN PUBLIC KEY-----` and `-----END PUBLIC KEY-----`, single line). The API config validator refuses to boot in production without it when `BINARY_SOURCE=github`.
- `IS_HOSTED` — must be explicitly set to `true` (hosted SaaS) or `false` (self-hosted) in production. Without this, a misconfigured deploy (e.g. `.env` value not mapped through compose) silently drops new partners straight to `status='active'`, bypassing the email-verification gate in `/auth/register-partner` (issue #570).

When introducing a new required env var: add it to `/opt/breeze/.env` AND map it explicitly in the `api`/`web` service `environment:` block of `/opt/breeze/docker-compose.yml`. Compose interpolation only happens for vars listed there — having a value in `.env` is necessary but not sufficient.

**Watchtower policy (#603):** repo-tracked compose files never include Watchtower (enforced by `check-supply-chain-hardening.sh`). On droplets, Watchtower is acceptable for sidecars (caddy, redis, postgres-exporter, cloudflared) but **must not** auto-update `breeze-api` or `breeze-web`. Concretely, the `com.centurylinklabs.watchtower.enable: "true"` label is forbidden on those two services. The hardening check additionally rejects that label string in any tracked compose file as defense-in-depth.

**Known drift:** the deployed `/opt/breeze/docker-compose.yml` uses Watchtower + mutable tags, while `deploy/docker-compose.prod.yml` in the repo uses digest-pinning + no Watchtower. The `check-supply-chain-hardening.sh` rule scans repo files only, so the droplet drift isn't fully enforced. Reconciling this is tracked separately.

---
name: release
description: Use when cutting, shipping, or announcing a Breeze RMM release — "cut a release", "ship vX.Y.Z", "release notes for X", "what do self-hosters need to know", "draft the release announcement", "do the release write-up". Orchestrates the whole release-comms pass: a self-hoster-focused GitHub Release body (breaking changes, required env vars, migrations), then /update-breeze-release-notes (marketing site), /update-breeze-docs (technical docs), a Discord announcement, and an email update to subscribers sent through Sequenzy. Also covers the post-release deploy + agent-fleet promote steps that the tag alone does NOT do.
---

# Breeze Release

This skill drives the **communication and rollout** pass for a release: the GitHub Release body (especially the self-hoster section), the marketing release notes, the technical docs, the Discord announcement and the subscriber email update — plus the post-release deploy/promote steps the tag alone doesn't handle.

It assumes the **code is already merged to `main` and green**. Tagging is the trigger; this skill is about everything that surrounds it.

> **Infra specifics live in `internal/ops/release-infra.md`** (gitignored; read it from the
> MAIN checkout at `~/breeze/internal/ops/release-infra.md` when working in a worktree).
> This skill refers to those values as `$EU_IP`, `$US_IP`, `$EU_FW`, `$US_FW`, `$JUMP`.
> Read that file FIRST when you reach Step 6 — do not guess or reconstruct the values.

## How a release actually fires

`.github/workflows/release.yml` triggers on **`push: tags: v*`**. The tag's *contents are whatever commit it points at*, and the version is the tag minus the `v`. There is no VERSION file — cutting a release **is** pushing the tag.

- CI builds + pushes GHCR images (api/web/portal/binaries) and creates the GitHub Release with `generate_release_notes: true` — i.e. an **auto-generated commit list** ("What's Changed" + Full Changelog). It does **not** write the curated Summary / Added / Improved / Fixed / Security / Self-Hosting sections. **You add those afterward** via `gh release edit`.
- Versions are bare semver everywhere except git tags. The git **tag** is `v0.84.0`; the agent version string, `BREEZE_VERSION`, and ldflags are `0.84.0`.

## Step 0.0 — Policy gate: read the checklist before planning anything

A release is a change under the company's written policies (change management, vulnerability remediation clocks, disclosure, incident logging, AI-assisted work). They are easy to half-remember and expensive to discover late: on 2026-12-09 a release plan built from memory was checked against the policies afterwards and ten gaps turned up, several of which changed the order of the whole rollout.

So this step comes first, before Step 0:

1. Open the private checklist `~/breeze-security/release-policy-checklist.md` and re-read the policy documents it names. Section A applies to every release. Section B applies when the release carries privately developed security fixes.
2. Copy both tables into this release's entry in the private release register and fill the evidence column as the release proceeds. Plan the release in the order the checklist implies (rollback statement, review, private verification, then anything public), not the other way round.
3. Before tagging, every row is closed by evidence or by Todd's waiver recorded in that register with his words and the date. An unchecked row is a stop, not a note.
4. If a policy changed since the checklist's "checked on" date, or this release taught something the checklist lacks, update the checklist in the same session.

The checklist and the register are private. Nothing from them (findings, clocks, advisory ids, lab hosts) goes in the release body, a PR, an issue or this file.

## Step 0 — Know the blast radius BEFORE tagging

A tag off `main` HEAD ships **all accumulated merged-but-unreleased work**, not just "the latest thing", and **auto-runs every pending migration** on prod via `autoMigrate` on API boot. This has surprised us (the 0.83.1→0.83.2 "hotfix" carried 327 files + 10 migrations). So always look first:

```bash
PREV=v0.83.3            # the last released tag
NEW=v0.84.0             # the tag you're about to cut
git -C ~/breeze fetch --tags
git -C ~/breeze diff $PREV..HEAD --stat | tail -1          # total churn
git -C ~/breeze diff $PREV..HEAD --name-only -- apps/api/migrations/   # migrations that will auto-run on prod
git -C ~/breeze log --oneline $PREV..HEAD                  # everything that will ship
```

- **Full release of everything on main** (the normal case): tag off `main` HEAD.
- **True surgical hotfix**: branch + tag off `$PREV`, cherry-pick *only* the fix. Do **not** tag off main HEAD if you don't intend to ship all of main.

**Candidate / hotfix prerelease tags (commit not on main): register first, then tag.** The Release workflow's Validate Release Lineage step reads `.github/release-provenance/candidate-tags.tsv` from `origin/main`, so the row must be on main before the tag build runs:

1. Open a PR adding the row `<tag>\t<exact candidate commit SHA>\t<integration ref>\t<note>`. A row whose tag does not exist yet is skipped by both CI's Check Migrations and other candidates' Validate Release Lineage (#8132), so it does not block anything while pending.
2. Merge it.
3. Push the tag at exactly that SHA. Once the tag exists, both scripts check the row whenever they read the registry: a tag that peels to a different commit fails with `candidate registry SHA mismatch`. If a candidate is abandoned before tagging, remove its row.

**Agent-version gates.** Server-side `*_AGENT_VERSION` constants gate a feature on the agent release that first carries it, and are written before that release exists. A value that is too low shows the feature to agents that cannot do it; too high hides it from agents that can. List them and check every value above `$PREV`:

```bash
rg -n "[A-Z_]*AGENT_VERSION[A-Z_]* = '[0-9]" apps/api/src ee packages -g '!*.test.ts' -g '!node_modules'
```

- A gated feature whose agent code is in `$PREV..HEAD` must carry exactly `$NEW` (bare semver). If the tag is a different number than the constant guessed (a patch or a skipped minor), fix the constant on main first.
- A value above `$NEW` is only right when the feature's agent code is not in this tag. `999.0.0` means gated off on purpose.
- A value at or below `$PREV` whose agent code is in `$PREV..HEAD` is wrong; it claims an older agent can do it.
- Example: `MIN_WAKE_STATUS_AGENT_VERSION` (`apps/api/src/services/wakeAvailability.ts`) is `0.130.0` because the wake readiness collector (#11996) merged after v0.129.0 was tagged.

If migrations are listed, you're committing prod to those migrations the moment the new API boots. Read them; confirm there are no large-table rewrites/backfills before you proceed (call those out in the upgrade notes if present).

**Check UI QA coverage (scheduled sweep).** The QA Mac sweeps `main` nightly (`ui-qa-sweep` Scheduled mode). Everything it records lives in the **private** repo `LanternOps/breeze-qa`, never on the public repo or its PRs: findings are `qa-sweep` issues there, and the runner keeps a `QA sweep ledger` issue whose body has a "Coverage: swept through main <sha9>" line, the last 20 runs and one `pr=<n> result=<r> main=<sha9> run=<id>` line per PR (latest verdict per PR, the newest 400), with per-PR detail in one comment per run. Before tagging:
```bash
QA=LanternOps/breeze-qa
LEDGER=$(gh issue list -R $QA --label qa-sweep --state open --json number,title --jq '.[] | select(.title=="QA sweep ledger") | .number')
gh issue view -R $QA "$LEDGER"                       # Coverage line at or near the HEAD you're tagging?
gh issue list -R $QA --label qa-sweep --state open   # triage as ship/block
# release-range PRs with no recorded verdict
comm -23 <(git -C ~/breeze log --first-parent --format=%s $PREV..HEAD | sed -nE 's/.*\(#([0-9]+)\)[[:space:]]*$/\1/p' | sort -u) \
         <(gh issue view -R $QA "$LEDGER" --json body --jq .body | sed -nE 's/^pr=([0-9]+) .*/\1/p' | sort -u)
```
An open `[QA] Environment change on main needs upgrade notes` lists every runtime pin/env-var change (e.g. a Postgres major bump) that the Self-Hosting / Upgrade Notes must cover; `[QA] Dev stack fails to boot on main` is an automatic blocker. PRs with no verdict (the `comm` output, plus anything merged after the swept SHA) are un-QA'd: run `launchctl kickstart gui/$(id -u)/io.lanternops.breeze-qa-sweep` on the QA Mac (or a manual `ui-qa-sweep`) if they touch UI. A finding that needs a public issue is promoted **by hand**: open it on `LanternOps/breeze` yourself, rewritten from the QA issue (don't paste the sweep's text wholesale), and note the link on the QA issue.

**Smoke-test privileged migrations as a NON-SUPERUSER role (learned the hard way, v0.95.0→v0.95.1).** CI and the local docker-compose test DB both migrate as the Postgres **superuser** (`POSTGRES_USER=breeze`), which silently passes statements a least-privilege role would be *denied*. Prod is DO-managed **`doadmin` — NOT a superuser**, so a migration that only a superuser can run passes every test and then **crash-loops the API on deploy** (this is exactly what took EU down on v0.95.0: `ALTER FUNCTION ... OWNER TO <role>` requires the *new owner* to hold `CREATE` on the schema; a superuser bypasses that check, doadmin does not → `permission denied for schema public`). So: any migration in the range that does `CREATE ROLE`, `ALTER ... OWNER TO`, `GRANT`/`REVOKE` on a schema, `CREATE EXTENSION`, or a `SECURITY DEFINER` function — **run it against a non-superuser role before tagging.** Two ways: pipe the migration to a real managed DB (or a droplet's `doadmin`) inside `BEGIN; ...; ROLLBACK;` with `ON_ERROR_STOP=1`, or `SET ROLE <nosuperuser-createrole-role>` on a local DB that already has the full schema. If it only works as a superuser, fix it forward (grant the owning role the privilege for the one statement, then revoke) **before** it reaches prod.

## Step 0.2 — Pre-cut gates: the sweep doc and the lab rigs

**Every release ships the agent.** `release.yml` builds and registers the full agent family on every tag, and the fleet promote is a standing rollout step — so "needs an agent release" is never a blocker or a special to-do, it is just what a release is. What an agent-side change *does* need is its real-host check done **before** the tag.

1. Read the newest `docs/testing/release-sweeps/*.md` and its **"Before the release cut"** list, plus `docs/release-notes/next-release-draft.md` → "Release to-do". Any sweep fix PR named there merges before the tag.
2. **Rows a sweep left `BLOCKED` / `PARTIAL` for want of a live agent are run on the SSH lab rigs before tagging — not deferred to after the cut, and not left for a reporter to find.** Use the non-prod rigs (the second Windows Server VM and the lab-hyperv-host `lab-ubuntu-src` VM are lab-enrolled against a local stack; the first Windows VM and the Ubuntu KVM rig are prod-enrolled — leave those alone unless the row is about prod upgrade behaviour). Recipe: `pnpm wt-stack up` at the commit to be tagged → cross-compile the agent family from that commit (`GOOS=… CGO_ENABLED=0 go build -ldflags "-X main.version=<v>"`) → back up the rig's agent config → re-point `server_url` at the Mac's Tailscale/LAN address and re-enroll → run the rows → restore the config. Record results in the sweep doc.
3. A row that still cannot be run (no hardware for it) is carried into the release body's known-gaps note with the exact prerequisite, by name.
4. At the commit to be tagged, `bash scripts/check-migration-release-order.sh` passes (it needs full history and tags). It fails when a migration listed in `scripts/migration-release-order.tsv` would ship in the same release as the one it must follow; take the later change out of the release instead of cutting both.

## Step 0.25 — macOS upgrade-in-place gate: no re-prompt, desktop still works

**Why this gate exists.** Every macOS remote-desktop regression since September 2026 (#5953, #8058, #8390, #8755, #10868) broke the same promise: an agent update pushed to a Mac that *already* has Screen Recording granted must not show another permission prompt and must leave Breeze Remote Desktop working. Each fix was verified in isolation and the next build re-broke it, so partners pinned their fleets and treated every release as a beta. This step makes the promise an acceptance test. It is **not** a hand-install test — the whole point is the auto-update path.

**Hardware.** The Intel leg runs on the lab Intel Mac mini (2018, Sequoia 15.8.1 on the boot volume, a second volume for the previous Sequoia point release; access and recipes live in Todd's memory notes, not in this repo). The Apple Silicon leg runs on the video-lab MacBook Air. Never run a lab agent on a host that carries the installed prod agent. If a leg's host is down, that leg goes into the release body's known-gaps note **by name** ("Intel macOS upgrade-in-place not verified: lab Intel mini offline") — it is never silently skipped.

**Lab stack setup that bites.** The Mac enrolls against a wt-stack over the LAN, so bring it up with `BREEZE_WT_BIND_ADDR=0.0.0.0` and a pinned `BREEZE_WT_CADDY_PORT`, and after every `pnpm wt-stack up` set `PUBLIC_API_URL` in `.env.stack` to the origin the Mac actually uses (for example `http://<lan-ip>:<port>`) and recreate the api container. `wt-stack up` rewrites it to `http://localhost:<port>`, the API hands the agent that URL for the pkg download, and the agent refuses it with `cleartext_not_allowed` because it is not the configured server origin (#5401 family). The candidate is promoted by setting `BREEZE_VERSION=<candidate>` with `AGENT_AUTO_PROMOTE=true` so the API registers the GitHub release and marks it latest, or by the `agent_versions` row change from Step 6.

**Procedure, per leg (Intel, Apple Silicon), on the two newest macOS majors available:**
1. Start state: the **previous promoted** agent + helper version installed via the normal pkg, enrolled against the lab stack at the commit to be tagged, Screen Recording + Accessibility already granted, a desktop session known to connect. Record the helper's `desktop helper startup probe` line from `~/Library/Logs/Breeze/desktop-helper.log` and the TCC rows for the helper (do not run the probe from Remote Terminal — the result is charged to whatever launched it, #5953).
2. Promote the candidate on the lab stack and let the device **auto-update** on its own heartbeat. No hand install, no `kickstart`, no `launchctl bootstrap`.
3. Assert, in order, and paste the evidence into the sweep doc:
   - **No TCC prompt** of any kind (Screen Recording, Accessibility, monthly acknowledgement) during the update, on the helper restart, or over the next 10 minutes idle. Watch the console session (screenshot from SSH), not just logs.
   - **Helper is running and loaded within 60 s of the pkg install, with no manual action:** `pgrep -fl breeze-desktop-helper` shows the user-session helper and `launchctl print gui/<uid>/com.breeze.desktop-helper-user` reports it loaded. A helper that is missing until re-login is #10868 (postinstall bootout/bootstrap race) and blocks the tag on its own; the agent log signature is `post-update: launchctl kickstart failed … exit status 37`.
   - The new startup probe line carries the **candidate** version and reports `captureAccess=granted` / `canCapture=true` / `screenRecording=true`; the agent log shows `TCC permissions received … screenRecordingState=granted`; the device page shows Screen Recording present and the new helper version.
   - A desktop session connects from the Viewer: video, pointer move, a typed string arrives with the right keys (modifier-latch family, #9595). After the session ends the console wallpaper is back within 60 s (#5859).
   - The TCC DB still shows the helper's grants at `auth_value=2` with the **same** `last_modified` as before the update, and the stored `csreq` decodes to the installed helper's designated requirement (`codesign -dr - /usr/local/bin/breeze-desktop-helper`). A grant that was re-created means the signing identity changed, which is a packaging regression even if no prompt appeared; a grant that is kept but no longer matches the binary is the #5953 Host B state (granted in the table, denied by preflight, no prompt).
4. Any failure blocks the tag. Open an issue with the probe output, `codesign -dvv` of the installed helper, the launchd state, and the macOS build, and link it from the sweep doc.

**YARA on the signed build (#10375).** The YARA engine executes code it compiles at run time, which the hardened runtime kills unless `breeze-agent` carries `com.apple.security.cs.allow-unsigned-executable-memory`. On each leg, after the update: `codesign -d --entitlements - --xml /usr/local/bin/breeze-agent` lists that key (and `breeze-desktop-helper` / `breeze-watchdog` do not), then dispatch an IOC scan with one marker rule over a folder holding the marker. Pass = the agent PID is unchanged, no new `breeze-agent-*.ips` in `/Library/Logs/DiagnosticReports`, and the scan result reports engine `yara` (not `legacy` / `engine_unavailable`) with the marker found. Before the cut, `cd agent && go test -count=1 -run Hardened ./internal/yarascan/yarac` on any Mac (without `-short`) re-signs a test binary with the hardened runtime and proves the plists still behave.

**Restore:** leave the lab host on the promoted release, not a lab build, and note which version it runs.

## Step 0.27 — Hosted-edition upgrade gate: test the bits the fleet will actually get

**Why this gate exists.** The lab legs above install the public draft, which is the **self-host** edition. The hosted fleet never runs those files: the private hosted signing lane (Step 0.6) rebuilds the whole agent family as the hosted edition, with its own Windows signing and its own macOS signing, notarization and `.pkg`. A stranding bug in that build (signing identity, entitlements, host-policy enforcement, installer scripts) passes every self-host lab leg and only shows up when the fleet updates. Standard practice since v0.130.0 (Todd, 2026-11-19).

**On the last release candidate before the final tag** (the rc whose agent code the final will ship; confirm with `git diff --stat <rc-sha> <final-sha> -- agent/` being empty or understood):
1. Dispatch the hosted lane in **audit mode**: same command as Step 0.6 but `publish_image=false` (details in `internal/ops/release-infra.md`). It builds, signs and verifies everything and keeps the outputs as private workflow artifacts (30-day retention); it publishes no image and touches nothing in prod. Signing quota is spent, so it needs Todd's go like any lane run.
2. Run the upgrade-in-place legs (Step 0.25 for macOS, the Windows lab VM for Windows) with **those hosted artifacts**, over an agent that is already enrolled and running the previous hosted release. The pass criteria are Step 0.25's, plus: the agent comes back on its own after the update, heartbeats within 2 minutes, reports the candidate version, and the watchdog is running.
3. The hosted edition enforces a control-plane host allowlist. A lab server is not on it, so fresh enrollment against a lab stack is refused by design. Upgrade-in-place of an already-enrolled agent is the case under test. If the edition refuses something on the lab host that it would allow against prod, record it as a lab limit, not a pass, and cover that path in the canary (Step 6).
4. Any failure blocks the tag. Record the run id, the artifacts used and the results in the sweep doc (no private repo names, hostnames or allowlist values in public files).

## Step 0.3 — Dynamic security gates, at the exact commit you will tag

Unit tests and static analysis read the code. These gates exercise it running. All three are run against the SHA you are about to tag, not "main around now". Results and any findings go in the **private** release register in `~/breeze-security`, never in the release body, a PR, or an issue.

Both workflow gates are dispatched at the SHA and watched to the end. `gh run list -L1` right after `gh workflow run` often returns the PREVIOUS run, and a dispatch run's head SHA is the workflow's branch, not your `ref`, so pick the run created after your dispatch. Each run's summary records the commit it actually tested; check it says your SHA.

```bash
SHA=$(git -C ~/breeze rev-parse HEAD)
dispatch_and_watch() {   # $1 = repo, $2 = workflow file
  local since run; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  gh workflow run "$2" -R "$1" -f ref="$SHA" || return 1
  until run=$(gh run list -R "$1" -w "$2" -e workflow_dispatch -L5 --json databaseId,createdAt \
      --jq "[.[] | select(.createdAt >= \"$since\")] | last | .databaseId // empty") && [ -n "$run" ]; do sleep 5; done
  gh run watch "$run" -R "$1" --exit-status
}
```

1. **Extended fuzzing (private).** The agent's fuzz targets (`agent/**/*_fuzz_test.go`) run time-boxed in the private security repo so a crashing input never appears in public logs: `dispatch_and_watch LanternOps/breeze-security agent-fuzz.yml`. Green is required. A red run means a crasher: it blocks the cut until it is triaged privately (fixed, or written up as not exploitable with Todd's sign-off). Do not re-run to get green.
2. **Tenant isolation through the browser.** `e2e-tests/tests/tenant-isolation.spec.ts` signs in as one tenant and probes a second tenant's pages and API resources, with a positive control for every probe. It runs nightly on `main`, but the nightly run is not the gate: dispatch it at the SHA with `dispatch_and_watch LanternOps/breeze tenant-isolation-e2e.yml`. To run it locally instead: `pnpm wt-stack up`, then `pnpm wt-stack test -- tests/tenant-isolation.spec.ts`.
3. **Pentest playbook on a running lab, for what this release touched.** Against a `wt-stack` or lab rig at this SHA, run the private playbook's per-release quick set, plus the chapters that `~/breeze-security/pentest/release-gate-map.md` selects for this release's changed paths (Step 0's `git diff --name-only $PREV..HEAD`). Any change to tenancy/RLS, auth/sessions/MFA, roles and permissions, agent enrollment, install or update, IPC, remote access, or AI tools always includes the cross-tenant quick leg. Record date, SHA, chapters run and results in the private release register. A finding of Medium or higher blocks the cut until fixed or explicitly accepted by Todd.

If a gate cannot run (lab down, no hardware), the cut waits or Todd explicitly waives that gate for this release in the private register. A waiver is never implied.

## Step 0.4 — Author the in-app "What's New" entry (BEFORE tagging)

The post-upgrade splash (`WhatsNewSplash`, shown on dashboard load) renders an entry from
`WHATS_NEW_ENTRIES` in `apps/web/src/lib/whatsNew.ts` — a list **bundled into the web image
at build time**. No entry for the release = no splash after the upgrade, regardless of what
the server version says. This got skipped for 0.106.0 and 0.107.x, so the splash never fired
in prod even though the feature shipped in 0.105.0.

Ordering is the whole point: this is the **one comms artifact that is pre-tag**. The entry
must be merged to `main` before the tag is pushed, or the build won't contain it. Everything
else (release body, marketing notes, docs, Discord) happens after.

Add a new entry at the **top** of `WHATS_NEW_ENTRIES` (newest-first):

```ts
{
  version: '0.X.Y',   // bare semver — must equal the tag minus the 'v'
  date: 'YYYY-MM-DD', // release date
  title: '<one-line theme — same theme as the release body>',
  highlights: [
    // 2–5 short, user-facing bullets. Technician/MSP language, not commit
    // subjects. Same audience as the marketing notes, tighter than both.
  ],
  learnMoreUrl: 'https://breezermm.com/release-notes',
},
```

- Source the bullets from the same `$PREV..HEAD` sweep as Step 1 — the 2–5 things a
  technician would actually notice in the UI. Skip infra, deps, internal refactors. A
  mostly-internal release can honestly say "hardening and reliability" — or skip the entry
  entirely (skipping is a valid choice, just a deliberate one).
- Sanity-check: `cd apps/web && npx vitest run src/lib/whatsNewState.test.ts src/components/whatsNew/WhatsNewSplash.test.tsx`
- **Already tagged without an entry? Do NOT backdate.** Users' `lastSeenVersion` floor in
  localStorage is already baselined at the version they're running, so an entry versioned at
  or below the shipped release will never auto-show for them. Version the entry as the *next*
  release and fold the missed highlights into it.

## Step 0.45 — Bump the mobile store version (BEFORE tagging)

Xcode Cloud builds the iOS app on every push to `main` and uploads to App Store Connect.
Apple closes a version "train" the moment App Review approves it; every later upload
stamped with that version is rejected (`ITMS-90186 Invalid Pre-Release Train` +
`ITMS-90062 CFBundleShortVersionString must be higher`) and Apple emails Todd on each
commit. From 10-23 to 10-25 that silently discarded builds 85–93, including the iOS 27
crash fix. The cure is a new train per Breeze release, so Todd submits the store update at
release time from a build that already exists.

Bump the **patch** component (store version is independent of the Breeze semver) in the
two files that carry it, plus the doc, in one commit merged to `main` before the tag:

```bash
OLD=$(node -p "require('./apps/mobile/app.json').expo.version")
NEW=$(echo "$OLD" | awk -F. '{print $1"."$2"."$3+1}')
sed -i '' "s/\"version\": \"$OLD\"/\"version\": \"$NEW\"/" apps/mobile/app.json apps/mobile/package.json
sed -i '' "s/^- Store version: \`$OLD\`/- Store version: \`$NEW\`/" apps/mobile/STORE_SUBMISSION.md
cd apps/mobile && npx vitest run src/config/appJson.test.ts   # app.json shape guards
```

- `ios.buildNumber` and `android.versionCode` are **not** part of this step: Xcode Cloud
  assigns iOS build numbers itself, and Android's `versionCode` is bumped only when a Play
  upload is actually made (`STORE_SUBMISSION.md`).
- Skip the bump only if the current version was never approved (check App Store Connect →
  the version's status is still "Prepare for Submission" or "Waiting for Review"). A train
  that was never approved is still open and accepts new builds.
- After the release is tagged and the Xcode Cloud build for the bump commit finishes, the
  build appears in TestFlight under the new version. Todd then creates that version in App
  Store Connect, attaches the build, and submits. That submission is **his** step, outside
  this skill; the skill's job ends at making sure a submittable build exists.
- Optional hardening (App Store Connect UI, not code): restrict the Xcode Cloud workflow's
  start condition to tags `v*` instead of every `main` push. Then builds only happen at
  release cuts and the rejection emails cannot recur between releases.

## Step 0.5 — After tagging: WAIT for the build, confirm ALL artifacts exist

Pushing the tag kicks off `release.yml`, which is a **long, multi-job build** (~20–40 min): api/web/portal GHCR images, agent binaries for every platform, the **signed** Windows MSI, the **notarized** macOS agent/viewer/helper, watchdog + user-helper, and the signed `release-artifact-manifest.json` (+ `.ed25519`/`.minisig`) and `checksums.txt`. The GitHub Release is created by the **final** job — you cannot `gh release edit` the body until then, and **you must not roll out until every artifact is present**.

A partial or half-failed build can still publish a Release with **missing binaries** — installers and agent auto-update would then 404 in prod. So gate explicitly:

```bash
# Block until the run finishes (re-invokes you on completion):
RUN=$(gh run list --repo lanternops/breeze --workflow Release --branch $NEW --limit 1 -q '.[0].databaseId' --json databaseId)
gh run watch "$RUN" --repo lanternops/breeze --exit-status

# Then confirm success AND a full asset set — compare the count to the previous release:
gh release view $NEW  --repo lanternops/breeze --json assets -q '.assets | length'
gh release view $PREV --repo lanternops/breeze --json assets -q '.assets | length'   # expected baseline (~40)
gh release view $NEW  --repo lanternops/breeze --json assets -q '.assets[].name' | sort
```

Before proceeding, verify the new release has the **same asset families** as the prior one — the macOS `.pkg`/`.dmg`/`.app.tar.gz`, the viewer/helper installers, the `-unsigned` BYO-signing inputs, and `release-artifact-manifest.json` + `.ed25519` + `.minisig` + `checksums.txt`. A short asset list = signing or notarization failed midway.

- **If the run failed**, re-run just the failed jobs (`gh run rerun "$RUN" --failed`) and re-watch. Don't hand-publish a release off a red build, and don't roll out.
- **`gh run watch` can exit non-zero while the run is still in progress** (seen 2026-07-02) — before treating a watch failure as a build failure, check `gh run view $RUN --json status`: `in_progress` means keep waiting (a `status`-polling loop is more reliable than `gh run watch`).
- You *can* draft the release body and the Discord message (Steps 1–5) while the build runs — just don't **publish** the body or **deploy** until this gate is green.

## Step 0.6 — Abuse-asset gate + hosted signing lane (fork-era releases, ≥ v0.105.0)

Since the installer-trust fork, the public release must contain **nothing abuse-usable**, and the signed hosted agent build comes from a separate private lane. Both are release-blocking; the tag lands as a **draft** (`RELEASE_DRAFT_FIRST=true`) and stays one until the hosted cutover completes.

**1. Verify the public draft's assets — bytes and manifest, not job color:**

- Every agent-family Windows exe and the MSI must be **unsigned** (`edition=self-host` in `release-artifact-manifest.json`; zero `edition=hosted` entries). Check the actual bytes: PE security-directory size 0 on the exe, no `DigitalSignature` stream in the MSI, and the `-unsigned` asset byte-identical (`cmp`) to its non-suffixed twin.
- Only Viewer/Helper installers are Authenticode-signed (currently an OV cert — SmartScreen reputation warnings after a cert change are expected, not a failure).
- Spot-check `checksums.txt` against downloaded assets.

**2. Dispatch the private hosted signing lane.** Repo name, dispatch command, edition choice (gap vs strict), and token gotchas live in `internal/ops/release-infra.md` ("Hosted signing lane") — read it, don't reconstruct. Key facts:

- The lane verifies the signed official manifest + tag↔sourceCommit binding before building, rebuilds the agent family as the **hosted** edition (control-plane allowlist baked in), signs with the production provider, and publishes only a **private** GHCR image — never public assets.
- It runs against the **draft** release, so its verify job needs the cross-repo PAT described in the infra doc (draft releases are invisible to read-only credentials — the PAT needs contents **read and write** on the public repo).
- Signing consumes production signing quota: get Todd's explicit go for the dispatch, per run.
- Order (fork runbook): public build green → asset gate above → hosted lane green → **droplet flip** → only then publish the draft → fleet promote. Each arrow is a separate explicit go from Todd — approval for one step never carries to the next.

## Step 1 — Source the content (PRs + git only)

**Read `docs/release-notes/next-release-draft.md` FIRST.** It is the running
scratch list where operator-visible details get written down at the moment
they're introduced — new env vars, new log lines, new metrics, behaviour changes
— rather than being reconstructed from a commit subject weeks later. Fold each
entry into the body below (most of it belongs in Self-Hosting / Upgrade Notes),
then **clear the file in the same PR that publishes the release**, so a stale
entry can't be shipped twice. It is a supplement to the git history, not a
replacement: still do the `$PREV..$NEW` sweep, because anything nobody thought to
write down only exists there.

Release content otherwise comes from **merged PRs and git history only** — never blog posts, design docs, or product docs (those describe *planned*, not *shipped*, work).

```bash
git -C ~/breeze log --oneline $PREV..$NEW
gh pr view <N> --repo lanternops/breeze --json title,body
git -C ~/breeze log --format="%B" -1 <SHA>   # expand a squash-merge body
```

Skip from user-facing notes: `chore(deps):`, `chore:`, `ci:`/`fix(ci):`, internal `refactor:`, internal `docs:`/`test:`. Keep anything a self-hoster or operator would notice.

### Feature-coverage check (do this before writing a single bullet)

Big features are the ones most likely to fall out of the headline bullets, because
they land as five or ten wave PRs with titles like `feat(x): W02 — …` and no single
commit says "feature X shipped". v0.123.0 shipped Trust Center (three wave PRs) and
the body listed it under Added only; the Summary, the marketing notes and the Discord
post all missed it until the owner noticed. So enumerate features first, commits second:

```bash
# Every wave PR in the range, grouped by its feature parent (the issue in parentheses)
git -C ~/breeze log --format='%s' $PREV..$NEW | grep -E '^feat' | grep -E ' W[0-9]+[ A-Za-z0-9-]* — | wave ' \
  | sed -E 's/.*\(#([0-9]+)\) \(#([0-9]+)\)$/\1 \2 &/' | sort -n
# Feature parents whose waves closed in the range (GitHub is the source of truth, not the plan doc)
gh issue list -R lanternops/breeze --label feature --state all --search "closed:>=<PREV release date>" --json number,title,state
```

For every feature parent with at least one wave merged in the range, decide
explicitly: **Summary bullet** (a buyer or technician would notice it, even if only
the first wave shipped: say "first release" and what is still to come), **Added /
Improved only** (plumbing a technician sees but would not buy), or **omit** (internal).
Write the decision down in the release scratchpad; the same list drives the What's New
entry (Step 0.4), the marketing notes (Step 3) and the Discord post (Step 5), so a
feature cannot appear in one and vanish from the others. A feature that is in the
Summary is in all four.

## Step 2 — Write the GitHub Release body

The GitHub Release is the **operator/self-hoster source of truth**. Model the body on the most recent release for structure and tone:

```bash
gh release view $PREV --repo lanternops/breeze   # reference template
```

Structure (omit empty sections):

```markdown
Breeze RMM **vX.Y.Z** — one-line theme of the release.

## Summary
- **Area** — what shipped, in operator language (#PR).

## Added
- **Feature** — what it does for the user (#PR)

## Improved
- ... (#PR)

## Fixed
- ... (#PR)

## Security
- Hardening summary; "Self-hosters are encouraged to upgrade." (#PRs)

## Self-Hosting / Upgrade Notes
<the most important section — see below>
```

### The Self-Hosting / Upgrade Notes section (do not skip)

Self-hosters run their own droplets and read this section to decide whether an upgrade is safe and what they must touch. Always answer these four questions explicitly, even when the answer is "nothing required" — silence reads as "I don't know":

1. **Upgrade command.** Give both paths, because the right one depends on how the install pins its images (`grep '^BREEZE_API_IMAGE_REF=' .env`):
   - **Digest-pinned** (value ends in `@sha256:…` — every `guided-setup.sh` install for v0.112.0+): `bash guided-setup.sh --upgrade 0.X.Y` (fetch the current script from `main` first). It verifies the signed image inventory and rewrites `BREEZE_VERSION` and all four `BREEZE_*_IMAGE_REF` digests together, then pulls and restarts.
   - **Tag-form** (value ends in `:${BREEZE_VERSION}`): bump `BREEZE_VERSION`, then `docker compose pull api web portal && docker compose up -d` (and `pnpm install` if they build from source).

   Link the [Upgrade Guide](https://docs.breezermm.com/deploy/upgrades/#docker-compose-upgrade). **Never write "set `BREEZE_VERSION`, then pull" as the only upgrade line.** On a digest-pinned install that re-pulls the images already running, so nothing upgrades. Until v0.118.2, `/health` also reported the edited version because Compose copied `BREEZE_VERSION` into `APP_VERSION` (#7024), so operators believed they had upgraded. Only the web footer showed the real version. Every release note from v0.112.0 to v0.118.2 gave that line, and self-hosters were stranded on 0.115→0.116 and 0.117→0.118.2. Keep `portal` in the tag-form pull list: it is a separate container and was left behind for 11 days (stuck on 0.94.0 while api/web ran 0.98.1) when the line pulled only `api web`.

2. **Database / migrations.** State the count and that they're idempotent and auto-apply on boot via `autoMigrate` (unless `AUTO_MIGRATE=false`). **Explicitly flag any large-table rewrite or backfill** — that's the difference between a 2-second upgrade and a stalled boot. If nothing: "**Database — nothing required.**"
3. **New required environment variables.** Anything the config validator now refuses to boot without (e.g. past examples: `RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS`, `IS_HOSTED`). A new required env var must *also* be mapped in the `api`/`web` `environment:` block of their compose, not just `.env` — say so. If none: "**No new required environment variables.**" Then list notable *optional* ones in one line each with what they unlock (e.g. v0.123.0: `PUBLIC_ABUSE_CONTACT` / `PUBLIC_SECURITY_CONTACT` / `PUBLIC_SECURITY_POLICY_URL` → login-page abuse/security footer + `/.well-known/security.txt`, #8872) — self-hosters only learn about opt-in surfaces from here.
4. **Behavior changes & feature flags.** Anything whose default changed (call out grandfathering of existing orgs), and any feature gated behind a flag (e.g. `PUBLIC_ENABLE_EDR_INTEGRATIONS`) — name the flag and its default.

End with the compare link: `**Full Changelog:** https://github.com/LanternOps/breeze/compare/$PREV...$NEW`

### Breaking changes

If there are any, set the tone up front (a bolded **⚠️ Breaking changes** callout near the top *and* its own bullet in upgrade notes). Be concrete: what breaks, who is affected, what action they must take, and whether there's a grandfather/opt-out. If there are none, say "No breaking changes." somewhere in the upgrade notes — self-hosters look for that reassurance. Most Breeze releases are non-breaking; behavior-default changes (like the PAM UAC opt-in flip) are the usual "soft" breaking case and must be flagged.

### Publishing the body

CI already created the release with the auto-generated "What's Changed". **Preserve that** — append your curated sections above it rather than clobbering:

```bash
gh release view $NEW --repo lanternops/breeze --json body -q .body > /tmp/auto-notes.md
# Write curated sections to /tmp/curated.md, then:
cat /tmp/curated.md /tmp/auto-notes.md > /tmp/release-body.md
gh release edit $NEW --repo lanternops/breeze --notes-file /tmp/release-body.md
```

## Step 3 — Marketing release notes

Invoke **`/update-breeze-release-notes`**. That skill owns the breezermm.com content schema, the dev→user language translation, and the `categories` grouping for major releases. Don't duplicate its rules here — hand it the version range and let it work. (Its notes are for MSP owners/technicians; tone is lighter and more marketing than the GitHub body.) Remember the site only publishes via its deploy script (`npm run deploy:notify`) — a commit alone changes nothing live.

## Step 4 — Technical docs

Invoke **`/update-breeze-docs`** in diff mode for the version range (e.g. "update docs since $PREV"). It maps changed code → affected docs pages, filters by audience, and bumps its review tracker. Required env vars, new feature workflows, and behavior changes from this release should land in the Starlight docs.

## Step 5 — Discord announcement

Draft a short, friendly announcement for the community Discord. Keep it scannable — highlights, not the full changelog — and **always** include the self-hoster upgrade line and any breaking/behavior change. Show it to Todd before posting; don't post it yourself unless asked.

Template:

```
🚀 **Breeze vX.Y.Z is out**

<one-line theme>

**Highlights**
• <feature 1>
• <feature 2>
• <feature 3>
• <security note, if any>

**Self-hosting:** <one line — "`guided-setup.sh --upgrade X.Y.Z` (or bump `BREEZE_VERSION` + pull on tag-form installs), N idempotent migrations, no new env vars" OR the specific action needed>
<⚠️ one line if there's a breaking/behavior-default change>

📝 Full notes: https://github.com/LanternOps/breeze/releases/tag/vX.Y.Z
```

Tone: operator-to-operator, not corporate. Lead with what people can do now. If a release is mostly internal/security, say so plainly ("mostly hardening + reliability — recommended upgrade").

## Step 5b — Email update via Sequenzy

Draft an email update for the Breeze subscriber list and send it through Sequenzy from the `updates@` sender. **Sending is external comms: show Todd the full draft (subject, preview text, body, audience) and send or schedule only on his explicit go.** A go for the release does not cover this send.

**Where it goes (verify each time, don't assume):**
- Sequenzy MCP (`mcp__sequenzy__*`). If only `authenticate` is listed, run it and have Todd finish the sign-in, or ask him to re-auth with `/mcp`. Then load the campaign/broadcast tools with `ToolSearch "+sequenzy campaign"`, and read their schemas before calling them.
- Company: the **Breeze** workspace (`get_account`, then `select_company`). Do not send from the LanternOps workspace.
- Sender: `Breeze <updates@hello.breezermm.com>`, the company default. Confirm it with `get_company`.
- Audience: the Breeze subscriber list(s) from `list_lists`. Name the list and its active-subscriber count in the draft you show Todd.
- If the MCP has no campaign tool, build the draft in the Sequenzy dashboard instead, and file `submit_feedback` about the missing tool.

**When to send:** after the marketing release-notes page is **deployed** (the email links to it) and the hosted regions run the new version (Step 6). Draft it alongside Discord, and send it last.

**Content.** Use the same source as the marketing notes (Step 3). Write for MSP owners and technicians, not developers, and follow the `lanternops-marketing` voice: operator to operator, plain, no hype.

```
Subject:  Breeze vX.Y.Z: <the one or two headline things>   (≤ 60 chars)
Preview:  <one line that adds to the subject, not a repeat>

<2–3 sentence opener: what you can do now that you couldn't last week>

What's new
• <headline 1, one sentence>
• <headline 2>
• <headline 3>
• <security line, if any: "N security fixes; self-hosters should upgrade">

<⚠️ one short paragraph if there's an action-required / breaking change, saying what to do and where the steps are>

Self-hosting? <one line: upgrade command, or "see the upgrade notes">.

Read the full release notes → https://breezermm.com/releases/<YYYY-MM-DD-vX-Y-Z>/

— Todd
```

Rules:
- Use 3–5 highlights. Give the action-required item its own paragraph, never a bullet.
- Name security areas at most, never mechanics. Link to the GitHub release for detail.
- Leave out features that ship dark or API-only, and leave out internal tooling. Use the Step 3 rule.
- Don't promise dates for "still to come" items.
- Before you ask for a go, send a test to Todd's own address if the tools allow it, and check that the links resolve.
- After the send, note the campaign id and the recipient count in the release session log.

## Step 6 — Roll it out

The tag built images and registered binaries; it does **not** deploy prod or update the agent fleet on its own. The intent **is** for cutting a release to flow straight into rollout — but **always confirm with Todd before touching prod**, then proceed. Three parts, per region: **back up the DB → deploy the droplet → (later) promote the agent fleet**.

**Read `internal/ops/release-infra.md` now** (main checkout: `~/breeze/internal/ops/release-infra.md`) for the real droplet IPs (`$EU_IP`/`$US_IP`), firewall IDs (`$EU_FW`/`$US_FW`), and jump-host name (`$JUMP`) used below.

### New env vars since the previous release — carry into the droplet compose before deploy

- `AGENT_ECH_ENABLED` (api service; default `true`; added in the release after v0.122.1). `false` makes every agent dial plain on its next connection. It is the kill switch for the ECH rollout (#8869) and never tears down live sockets. Leave unset to ship ECH on. Warning: turning it off strands every device that currently depends on ECH (it dials plain on its next reconnect, goes offline, and turning the switch back on cannot reach it until it is on an unfiltered network).
- `BREEZE_PREVIEW_FEATURES` (api and worker services, through the `x-api-env` anchor; default empty; added in the release after v0.131.0, #13350). Comma-separated keys of hidden features in the feature maturity registry (`packages/shared/src/featureMaturity.ts`) to make available on that server; unsupported, for testing. With it empty, Cloud Backup, the backup encryption-key list, Hyper-V restore as a new VM, instant boot, device compare, HP warranty collection, the viewer's display picker, session recording links and circuits are unavailable after the deploy, and saved Cloud Backup schedules start no syncs; set a key only if a region must keep that feature. It never stops boot: unknown keys are ignored with a `[config] WARNING` line. Recreate api and worker after changing it (`restart` keeps the old environment).

### Prerequisite — get SSH access to the droplets

Two access paths, in order of preference:

1. **Jump host** `ssh -J $JUMP root@<ip>` — works when the bastion is up **and you can complete its browser re-auth**; the bastion's SSH is posture-gated with an interactive check, so **headless sessions usually cannot use it** — if it prompts with a login URL or hangs, don't burn time, fall back to (2).
2. **Direct SSH + a temporary DO firewall exception.** Each droplet sits behind a DO cloud firewall that only allows port 22 from an allowlisted IP. Add your current IP, deploy, then **remove it afterward** to restore posture:

```bash
MYIP=$(curl -s4 ifconfig.me)
for fw in $EU_FW $US_FW; do
  doctl compute firewall add-rules $fw --inbound-rules "protocol:tcp,ports:22,address:$MYIP/32"
done
# ... do the rollout via  ssh root@$EU_IP  /  ssh root@$US_IP ...
# then restore:
for fw in $EU_FW $US_FW; do
  doctl compute firewall remove-rules $fw --inbound-rules "protocol:tcp,ports:22,address:$MYIP/32"
done
```

`add-rules`/`remove-rules` are additive/surgical — they won't touch the existing allowlisted IP. Remove your exception once both regions are healthy and promoted (an RMM's prod SSH shouldn't stay open to a residential IP). If the fleet-promote step is deferred pending Todd's go-ahead, remove the exception anyway and re-add it when he approves — it's two commands.

### Back up the managed DB FIRST — before each region's deploy

Migrations auto-run the moment the new API boots (`autoMigrate`), so the only safe rollback artifact is a snapshot taken **immediately before** deploying that region. Prod uses **DigitalOcean managed Postgres** (no `breeze-postgres` container on the droplet) — back it up with the on-demand encrypted off-region wrapper, which sources `backup.env`, `pg_dump -Fc`s the live DB, gpg-encrypts it, and uploads off-region:

```bash
# On the region's droplet (do this right before you deploy that region):
ssh root@<droplet> "bash /opt/breeze-backup/run-backup.sh"
```

- The entrypoint is **`/opt/breeze-backup/run-backup.sh`** (the same cron wrapper) — it `set -a; . backup.env` then runs the encrypted-offsite script. Don't call the inner script directly (it needs the env sourced); dumps are timestamp-named (`db_YYYYMMDD_HHMMSS.dump`).
- **`defaultdb` gotcha:** the backup must target the live `breeze` DB via the `DATABASE_URL` in `/opt/breeze/.env`, **not** `doctl databases connection` (that points at an empty `defaultdb`, ~4K dump). `backup.env` is already configured for the right DB — just run the wrapper.
- **Confirm the dump is real** before deploying: the log prints `Database backup complete: …/db_*.dump (NNM)` and ends with `Off-region encrypted backup complete`. Real sizes are tens-to-hundreds of MB — per-region baselines are in `internal/ops/release-infra.md`. A ~4K dump means you hit the `defaultdb` trap; stop and fix `backup.env`.
- This is *belt-and-suspenders* on top of DO's own daily managed backups + PITR, but the explicit pre-deploy dump is the artifact you actually want when a migration goes wrong — don't skip it.
- The backup GPG passphrases live only on the droplets and must already be vaulted offline; without them a backup is unrecoverable. (Full infra specifics: `internal/ops/off-region-backup-runbook.md`, gitignored.)

Do this **per region, in the night-first order below** — back up region 1, deploy region 1, verify, then back up region 2, deploy region 2.

Two parts after backup: deploy the droplets, then promote the agent fleet.

### Region order — deploy the *sleeping* region first

EU and US are separate droplets/DBs. **Deploy whichever region is in the middle of its local night first**, verify it, then do the other. The point is to let any bad upgrade surface against the smallest live audience.

- Roughly: deploy **EU first** during US daytime/evening (EU is overnight); deploy **US first** during EU daytime (US is overnight). Check the current UTC hour and pick the region whose local clock is deepest into the small hours.
- Per region: **back up its DB → deploy → confirm `/health` 200 and spot-check** → only then move to the other region.

**Auto-detect the night region** (DST-aware — EU droplet ≈ Amsterdam time, US ≈ NYC time). Run this and deploy the region it prints first:

```bash
# Picks whichever region's local time is closest to 3 AM (deepest into the night).
eu=$(TZ="Europe/Amsterdam" date +%H); us=$(TZ="America/New_York" date +%H)
# circular distance from 03:00, in hours
d(){ h=$((10#$1)); a=$(( (h-3+24)%24 )); b=$(( (3-h+24)%24 )); echo $(( a<b ? a : b )); }
if [ "$(d "$eu")" -le "$(d "$us")" ]; then
  echo "Deploy EU first (Amsterdam ${eu}:00, NYC ${us}:00), then US"
else
  echo "Deploy US first (NYC ${us}:00, Amsterdam ${eu}:00), then EU"
fi
```

Per droplet:
```bash
ssh root@<droplet> "cd /opt/breeze && \
  cp .env .env.bak-pre-$NEW && \
  sed -i 's/^BREEZE_VERSION=.*/BREEZE_VERSION=0.X.Y/' .env && \
  sed -i '/^BREEZE_API_IMAGE_TAG=/d' .env && \
  W=\$(grep -qE '^COMPOSE_PROFILES=.*worker-split' .env && echo worker || true) && \
  docker compose pull binaries-init api web portal \$W && \
  docker compose up -d binaries-init api web portal \$W && \
  docker image prune -af --filter 'until=168h' && \
  docker builder prune -af"
# then verify:
curl -sf https://<region>.2breeze.app/health     # 200 = healthy; check "version" in the JSON
# and confirm migrations applied cleanly:
ssh root@<droplet> "docker logs breeze-api 2>&1 | grep -aE 'auto-migrate' | tail -5"
# expect "[auto-migrate] Applied N migration(s)" and the unprivileged app-user line
# the two prune lines keep stale release images from filling the root disk (US hit 100% twice in Sept 2026)
```

**A droplet that pins the binaries image by digest needs one more edit in the SAME command** (learned on v0.131.0). If `.env` sets `BREEZE_BINARIES_IMAGE_REF` to an `@sha256:` digest (`grep '^BREEZE_BINARIES_IMAGE_REF=' .env`; both hosted droplets do, because they serve the hosted-edition binaries with `BINARY_SOURCE=local`), bumping `BREEZE_VERSION` does not move it. `binaries-init` then re-seeds the previous release's binaries, the new API applies its migrations, refuses to start on the stale binaries volume (`[binarySync] … refuses to fall back … stale binaries volume`), and restarts in a loop while `web` and `portal` wait in `Created`. Add this line before the `BREEZE_VERSION` `sed`, with the digest of the hosted binaries image built for this release (where to read it: `internal/ops/release-infra.md`):
```bash
  sed -i 's|^BREEZE_BINARIES_IMAGE_REF=.*|BREEZE_BINARIES_IMAGE_REF=<hosted binaries image>@<sha256:digest>|' .env && \
```
After a full-release deploy, `/health` must report `binariesVersion` equal to `version`. The rollback digest is the old value in `.env.bak-pre-$NEW`. `binaries-init` is in the `pull` list so the new image is fetched before `up`, whatever pull policy the droplet's hand-copied compose file carries. (`guided-setup.sh --upgrade` rewrites this reference for self-hosters; the hand-run line here does not, which is why it is called out.)

**Two droplet-local overrides the line above handles** (both added 2026-10-07):
- **Worker split.** A droplet running the optional `worker` container (`COMPOSE_PROFILES=worker-split` in `.env`, see `apps/docs/src/content/docs/deploy/worker-split.mdx`) must roll it with the API, or it keeps running the old image's job code against the new schema. `W` adds it to the pull/up only where the profile is on.
- **API hotfix pin.** `BREEZE_API_IMAGE_TAG` in `.env` pins the API (and worker) image to a hotfix tag independently of `BREEZE_VERSION`. A full release must drop it, or the API stays on the hotfix image while `/health` reports the new version (compose sets `APP_VERSION` from `BREEZE_VERSION`); only the parity check below shows it, as SKEW. The `sed` deletes it.

**New compose env passthroughs the droplets don't carry — diff before you deploy.** The droplets run a *hand-copied* `docker-compose.yml` that has drifted from the repo's `deploy/docker-compose.prod.yml` (381 vs 1049 lines as of 2026-10-13). A release that adds a variable to a service's `environment:` block in the repo does **nothing** on the droplet until the same line is added to `/opt/breeze/docker-compose.yml` by hand — setting it in `.env` alone is a silent no-op (the `envComposeParity` contract test guards the repo, not the droplets). Before deploying, list what the range added:
```bash
git diff v$PREV..v$NEW -- deploy/docker-compose.prod.yml | grep -E '^\+\s+[A-Z_]+:' 
```
and port each line into the droplet's compose for the right service, then set the value in `.env`. Per-release ledger of the ones that need an operator decision (append as releases add them):
- **v0.123.0 — operator abuse/security contacts (#8872, `web` service):** `PUBLIC_ABUSE_CONTACT`, `PUBLIC_SECURITY_CONTACT`, `PUBLIC_SECURITY_POLICY_URL` render the login-page "Report abuse / Security" footer and `/.well-known/security.txt`; unset = nothing published (self-hoster default). Hosted values: `security@breezermm.com` (exists), `abuse@breezermm.com` (**reserved alias in Google Workspace** — it can't be created as a user/alias; Google accepts the mail and it is read only if an admin *subscribes* to it: Admin console → Apps → Google Workspace → Gmail → "abuse and postmaster" subscription. Do that before publishing the address, or reports vanish), policy URL = the trust center page once live, else leave unset (Security then falls back to the mailto). Verify after `up -d web`: `curl -s https://<region>.2breeze.app/.well-known/security.txt` returns the Contact lines, and `/login` shows the footer. Reason this exists: the hosted domain was listed as Malicious by reputation feeds and hijacked by ISP gateway filters on 2026-10-15; a visible abuse channel is one of the signals reviewers check (#8868).

**MCP OAuth host check: run on each region BEFORE its deploy, every release.** The consent page's requests carry a host-only cookie that the `OAUTH_ISSUER` host sets, so they must go to exactly that host. A separate consent origin (`OAUTH_CONSENT_URL_BASE`) must be on the same site as it. A droplet where they differ returns 403 for every MCP connection approval. The repo's compose meets the rule (`PUBLIC_API_URL` is `https://${BREEZE_DOMAIN}`), but the droplets run a hand-copied compose, so read the running containers:
```bash
ssh root@<droplet> 'sh -s' <<'EOF'
cenv() { docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(docker ps --format '{{.Names}} {{.Image}}' | awk -v s="/breeze/$1[:@]" '$2 ~ s {print $1; exit}')" | sed -n "s/^$2=//p" | tail -1; }
host() { printf %s "$1" | sed -E 's#^[a-z]+://##; s#[/:].*$##' | tr 'A-Z' 'a-z'; }
site() { printf %s "$1" | awk -F. '{print (NF>1 ? $(NF-1) "." $NF : $0)}'; }
[ "$(cenv api MCP_OAUTH_ENABLED)" = true ] || { echo "SKIP  MCP OAuth is off"; exit 0; }
ih=$(host "$(cenv api OAUTH_ISSUER)"); ah=$(host "$(cenv web PUBLIC_API_URL)"); ch=$(host "$(cenv api OAUTH_CONSENT_URL_BASE)")
[ -n "$ih" ] || { echo "FAIL  OAUTH_ISSUER is empty"; exit 1; }
rc=0; callhost=${ah:-${ch:-$ih}}
[ "$callhost" = "$ih" ] && echo "OK    consent API calls go to the issuer host ($ih)" || { echo "FAIL  consent API calls go to $callhost, issuer host is $ih"; rc=1; }
if [ -n "$ch" ] && [ "$ch" != "$ih" ]; then
  [ "$(site "$ch")" = "$(site "$ih")" ] && echo "OK    consent page host $ch shares the last two labels with $ih (confirm they are one site)" || { echo "FAIL  consent page host $ch is not on the same site as $ih"; rc=1; }
fi
exit $rc
EOF
# Every line must be OK or SKIP. On FAIL do not deploy that region: fix OAUTH_ISSUER,
# the web service's PUBLIC_API_URL or OAUTH_CONSENT_URL_BASE first, then re-run.
# After the deploy, approve one MCP connection in a browser on that region.
```
The rule is in the MCP server docs page (`features/mcp-server`, "Deployment requirement").

**Then assert version parity across EVERY first-party container — `/health` does NOT cover this.**

`/health` is served by the API, so it reports the new version even when a sibling container was never rolled. Don't eyeball the service list; enumerate what is actually running and compare each tag to `BREEZE_VERSION`:

```bash
ssh root@<droplet> "cd /opt/breeze && set -a && . ./.env && set +a && \
  docker ps -a --format '{{.Names}}\t{{.Image}}' | grep 'ghcr.io/lanternops/breeze/' | \
  while IFS=\$'\t' read -r n i; do t=\${i##*:}; \
    [ \"\$t\" = \"\$BREEZE_VERSION\" ] && echo \"OK    \$n \$t\" || echo \"SKEW  \$n \$t (expected \$BREEZE_VERSION)\"; done"
# every line must be OK. Any SKEW = that service was not rolled — pull/up it and re-check.
# Today that is api, web, portal, binaries-init. It self-updates as services are added,
# which is the point: the hand-maintained list above is what failed before.
```

**Why this check exists.** The deploy line names services explicitly (rather than a bare `docker compose pull && up -d`) for two real reasons: `billing` is built from a local `breeze-billing:local` image that has no registry to pull from, and a bare `up -d` would bounce `caddy`/`redis`/`tunnel` unnecessarily. But that makes the service list a **hand-maintained list that goes stale the moment a new first-party service is added** — and nothing else catches it. `portal` was added in v0.94.0, never made it into the deploy line, and silently sat on `0.94.0` through five releases while `/health` cheerfully reported `0.98.1`; a portal fix shipped in v0.97.0 was invisible in production for 11 days until a customer-facing proposal link surfaced it. Watchtower is **not** a safety net here: it runs with `WATCHTOWER_LABEL_ENABLE=true` and no service carries the enable label, so it updates nothing. The parity check is the backstop that does not depend on anyone remembering to update a list.

### Record the deploy (required)

Once a region is running the new build (`/health` 200 and every parity line `OK`), record it before moving on. Read the digest of the image the running api container was started from, on that host:

```bash
ssh root@<droplet> "docker image inspect --format '{{index .RepoDigests 0}}' \$(docker inspect --format '{{.Image}}' breeze-api)"
# prints ghcr.io/lanternops/breeze/api@sha256:<64 hex>; keep the part from "sha256:" on
```

Then append one line for that region, in exactly this form, to the release register at the path given in `internal/ops/release-infra.md` as `SECURITY_RELEASE_REGISTER`:

```
deploy <EU|US> <tag> <YYYY-MM-DD> <sha256:digest>
```

for example `deploy EU v0.X.Y 2026-10-24 sha256:<64 hex>`, with the tag as pushed (`v` prefix) and the UTC date of the deploy. One line per region, written after that region's deploy, never ahead of it. The security steward publishes security advisories only against these lines: a tag missing the line for either region holds every advisory for that tag. `/health` is not a substitute.

Then commit and push that line in the register's own repository. The steward may read a different clone, so a line that is only on this machine counts as missing:

```bash
REG=$(sed -n 's/^SECURITY_RELEASE_REGISTER=//p' ~/breeze/internal/ops/release-infra.md); REG=${REG/#\~/$HOME}
D=$(dirname "$REG")
git -C "$D" pull --rebase && git -C "$D" add "$REG" && \
  git -C "$D" commit -m "register: deploy <EU|US> <tag>" -- "$REG" && git -C "$D" push
```

Commit only the register file. If `pull --rebase` refuses because that checkout has other local changes, do not stash, commit or discard them: run `git -C "$D" fetch` and, if the branch is not behind its upstream, commit and push as above. If it is behind, stop and ask Todd.

### Rolling back is NOT clean if a migration failed mid-set — the partial-migration trap

`autoMigrate` applies each migration file in its own transaction and records success per file. If migration #7 of 10 fails, files #1–6 have **already committed**. Rolling `BREEZE_VERSION` back to `$PREV` restores the old *code* but the DB is now on a **newer-than-$PREV schema**, and the old code can choke on it. This bit us on v0.95.0: the auth-epochs migration committed a `NOT NULL`-no-default column (`refresh_token_families.absolute_expires_at`) before a *later* migration failed; after rolling back, the old version could not `INSERT` a refresh-token family (the column it doesn't know about is `NOT NULL`), so **new logins silently failed while `/health` stayed green**.

So after any rollback that followed a mid-set failure:
1. **`/health` is not proof of recovery.** Test the real write paths — especially minting a refresh-token family (login) — against the actual DB (`INSERT ... ` in a `BEGIN; ... ROLLBACK;`).
2. **Scan for forward columns the old code can't satisfy:** `NOT NULL` columns with no default, or new CHECK constraints, added by the committed-but-newer migrations on tables the old version writes (`users`, `refresh_token_families`, `oauth_*`, `devices`, `audit_logs`).
3. **Un-break minimally:** `ALTER COLUMN <col> SET DEFAULT <sane value>` (keeps `NOT NULL`, lets the old code insert) is the lightest fix; it's inert on the new version (which sets the value explicitly). Note the divergence and **drop the DEFAULT once you're forward again** so the schema matches a fresh install.
4. **The clean alternative is to roll *forward*** to a fixed build rather than back — completing the migration set makes code and schema match. Prefer this when the fix is understood; the pre-deploy dump is the fallback if it isn't.

### Canary before the fleet promote (standard practice)

A fleet promote is the one step that can strand agents across every tenant at once, so it never goes out cold. After both regions are deployed and healthy, and **before** the fleet-wide promote:
1. **Pin the canary orgs** (our own tenant on US, plus one consenting customer org if Todd names one) to the release via `organizations.settings->'defaults'->'agentVersionPins'`. Todd's go is required, because it is a prod change.
2. **Record a baseline first.** For each canary org, note the online device count per platform and the version of each device.
3. **Soak.** The default is 24 hours; Todd can shorten it per release. Pass means:
   - every device that was online before the pin reports the new version and is still online;
   - there are no new offline devices against the baseline;
   - no device shows repeated update attempts;
   - macOS devices keep Screen Recording, and a remote session connects.

   A device that was online, took the update and then went quiet is a **stranding signal**. Stop: do not promote, and investigate.
4. Promote the fleet only after the canary passes. Then clear the canary pins in the same session (see below).

### Promote the agent fleet — via a DB row change

Prod sets `AGENT_AUTO_PROMOTE=false`, so deploying registers the new binaries in `agent_versions` (`is_latest` stays on the prior version) and devices don't update until you promote. **Promote with a direct DB row change** — this is the method precisely because it **does not require an MFA session**. The API `/promote` endpoint is gated on a platform-admin MFA session (which we can't drive headlessly), so editing `agent_versions` directly is the authorized, MFA-free path. Confirm with Todd first, then run it per region (US and EU have **separate DBs — promote each**).

The droplets have `psql` installed; run against the region's live DB:
```bash
ssh root@<droplet> 'set -a; . /opt/breeze/.env; set +a; psql "$DATABASE_URL" -f /tmp/promote.sql'
```

The promotion is **slot-aware**: it's per `(component, platform, architecture)` and must only demote slots the target version actually covers — a naive `SET is_latest=false WHERE is_latest=true` strands any platform/arch the new version lacks. Correct SQL, single transaction:

```sql
BEGIN;
UPDATE agent_versions a SET is_latest=false
  WHERE a.is_latest=true
    AND EXISTS (SELECT 1 FROM agent_versions t
                WHERE t.version='0.X.Y'
                  AND t.component=a.component
                  AND t.platform=a.platform
                  AND t.architecture=a.architecture);
UPDATE agent_versions SET is_latest=true WHERE version='0.X.Y';
COMMIT;
```

Caveats:
- **Omitting `component`** in the SQL above promotes everything (agent + helper + watchdog + user-helper). Narrow with `AND component='agent'` etc. if doing a partial roll.
- The DB path **skips the `audit_logs` row** the API endpoint would write. The table is hash-chained — do **not** hand-forge an audit row (a bad row corrupts the chain). Just note the audit gap; re-running the real `/promote` endpoint later is idempotent on the version rows and writes the audit entry.
- Verify after: `select component,platform,architecture,version,is_latest from agent_versions where is_latest and edition='<BINARY_EDITION of this droplet>' order by 1,2,3;` — expect the new version across all covered slots, and no slot left with zero `is_latest`.
  - **Hosted:** agent/backup/watchdog on linux amd64+arm64, macos amd64+arm64, windows amd64; user-helper windows/amd64; helper windows/amd64, macos amd64+arm64, linux amd64.
  - **Self-host:** the same set plus whatever the public release ships.
  - **Hosted specifically:** expect `helper` rows for windows/amd64, macos/amd64, macos/arm64, linux/amd64. Zero helper rows means `BINARY_SOURCE=local` sync did not see `/data/binaries/helper` (#6872) — Assist bootstrap is down until it does.

Rolling the fleet is a user-facing change — get Todd's go-ahead before promoting, and don't promote until both regions are deployed and healthy.

**Canary pins must be cleared at promote time.** The canary step pins the canary orgs (our own tenant + one customer org on US) to the release via `organizations.settings->'defaults'->'agentVersionPins'`. A pin is upgrade-only *to the pinned version*, so once the next release is promoted fleet-wide the canary orgs are the ONLY tenants left behind (10-22: the customer canary org stuck on 0.123.0 five days after 0.124.0 went out). In the same session as the promote, run per region and expect zero rows afterwards for the canary orgs:
```sql
SELECT set_config('breeze.scope','system',true);
UPDATE organizations SET settings = jsonb_set(settings,'{defaults,agentVersionPins}','{}'::jsonb), updated_at=now()
 WHERE settings->'defaults'->'agentVersionPins' @> '{"agent":"0.X.Y"}'::jsonb;   -- the version the canary was pinned to
SELECT name, settings->'defaults'->'agentVersionPins' FROM organizations
 WHERE settings->'defaults'->'agentVersionPins' NOT IN ('{}'::jsonb,'null'::jsonb);
```
Leave any pin that is NOT the canary version alone (August 2026 pins to 0.105.1/0.107.0 are deliberate holdbacks).

**Security releases:** publish the GHSA advisory **after** rollout completes, never before (fix → quiet release → roll out → then publish). Internal cadence docs: `internal/security-disclosure-policy.md` (the decision doc), `internal/security-advisory-queue.md` (what's owed), `internal/security-hardening-tracker.md`.

### Advisory-debt pre-flight — run this FIRST, every release, no exceptions

Not a "security release only" step. Run it before writing the release body, because a pending
advisory changes how *this* release's notes are worded.

```bash
gh api repos/lanternops/breeze/security-advisories \
  --jq '.[] | select(.state=="draft") | "DRAFT \(.ghsa_id) patched=\(.vulnerabilities[0].patched_versions // "?") — \(.summary)"'
```

**GATE — this release does not proceed if a draft advisory's `patched_versions` has already rolled
out.** Publish it first (`internal/security-advisory-queue.md` has the exact commands). Once a fix
ships, it is visible in the diff and the release notes; the advisory is the only thing that turns it
into a *notification*. Holding it protects nobody and leaves self-hosters unaware they're exposed.

This gate exists because the old trailing checkbox ("GHSA published after rollout") **never once
fired**: it sat last, after manual go-ahead-gated steps, so the release session always ended before
rollout finished — and nothing persisted the debt afterward. Two High advisories from v0.69.0 sat
unpublished for 2.5 months and 36 releases. Binding the check to the *next* release works because
releases reliably recur; "after rollout" is a moment nobody revisits.

### Release-notes security sections

Split by urgency — one bullet in the first section carries more signal than a paragraph buried in
forty:

```markdown
### Security — action required
Self-hosted operators on <affected range> should upgrade immediately. <what an attacker could DO>.
(GHSA-xxxx, #NNNN)

### Security — hardening
<routine defense-in-depth, batched, no urgency language>
```

Say what an attacker could **do**, not what the code now does — "could execute arbitrary code as
root on macOS agents with auto-update enabled", not "now verifies the .pkg against the manifest".
Name the affected version range; self-hosters do not know whether they're affected. Full taxonomy
and per-severity clocks: `internal/security-disclosure-policy.md`.

## Step 7 — Mobile apps: remind Todd to submit the store releases

The tag does not ship the mobile app. The App Store and Play submissions are Todd's to make, and nothing else in this skill mentions them after Step 0.45, so they are easy to forget. This step is a reminder, not an automation: do the checks, then tell Todd plainly in the release summary.

1. **Is there anything to ship?** `git log --oneline $PREV..$NEW -- apps/mobile packages/shared` . If nothing user-visible changed in the app, say so and recommend skipping this release's store update (the version bump from Step 0.45 still keeps the train open).
2. **iOS.** Confirm the Xcode Cloud build for the Step 0.45 bump commit finished and is in TestFlight under the new store version (Todd can see it in App Store Connect; if you cannot check, say so). Remind Todd: create that version in App Store Connect, attach the build, fill "What's New", submit for review.
3. **Android.** A Play upload needs a new `android.versionCode` in `apps/mobile/app.json` and a signed build, per `apps/mobile/STORE_SUBMISSION.md`. Remind Todd that the Play release is owed and whether the `versionCode` bump has been made.
4. **Store "What's New" text.** Draft two or three plain lines for the stores from the mobile changes in step 1 (not the server release notes) and hand them to Todd with the reminder. He reviews and pastes them; do not submit anything.
5. **Push and API compatibility.** If this release changed a mobile-facing API contract or the push setup, say which app version is the minimum that works with the new server, so the store release is not left behind the hosted deploy.

Record in the release summary: store version, iOS build present (yes / not checked), Android `versionCode` bumped (yes / no), and "store submission: Todd".

## Quick checklist

- [ ] **Advisory-debt pre-flight run** (`gh api ... select(.state=="draft")`) — any draft whose patched version already rolled out is **published before this release proceeds**
- [ ] `docs/release-notes/next-release-draft.md` read and folded into the body — then cleared
- [ ] **Mobile store version bumped** (Step 0.45) before the tag; after the release, **Todd reminded to submit the iOS and Android store releases** (Step 7) with draft "What's New" text
- [ ] **Policy gate** (Step 0.0): private release policy checklist copied into the release register; every row closed by evidence or by Todd's recorded waiver
- [ ] `git diff $PREV..HEAD --stat` + migrations reviewed — blast radius understood
- [ ] **Agent-version gates** (Step 0): every `*_AGENT_VERSION` constant above `$PREV` equals `$NEW` when its agent code ships in this tag (e.g. `MIN_WAKE_STATUS_AGENT_VERSION`)
- [ ] **Pre-cut gates** (Step 0.2): newest sweep doc's "Before the release cut" list cleared, sweep fix PR merged, live-agent rows run on the lab rigs (not deferred)
- [ ] **Dynamic security gates** (Step 0.3) at the tag SHA: private extended fuzz green, Tenant Isolation E2E green, touched-area pentest playbook entries run on the lab and recorded privately
- [ ] **macOS upgrade-in-place gate** (Step 0.25): previous version → candidate via auto-update on each Mac leg; no TCC prompt, helper loaded within 60 s with no manual bootstrap (#10868), `canCapture=true`, desktop connects, wallpaper back — a leg with no lab host is named in the release body's known gaps
- [ ] **Hosted-edition upgrade gate** (Step 0.27): hosted lane audit run (`publish_image=false`) on the last rc, and lab upgrade-in-place with those hosted artifacts on macOS and Windows; any failure blocks the tag
- [ ] In-app What's New entry added to `WHATS_NEW_ENTRIES` (`apps/web/src/lib/whatsNew.ts`) and **merged to main BEFORE the tag** — version = bare semver of this release (or deliberately skipped for an internal-only release)
- [ ] Tag pushed (off main for full release / off $PREV for surgical hotfix)
- [ ] **Abuse-asset gate** (Step 0.6): agent-family exes/MSI verified unsigned at the byte level, manifest all `edition=self-host`, checksums spot-checked
- [ ] **Hosted signing lane dispatched and green** (private repo — see `internal/ops/release-infra.md`), with Todd's explicit go; draft stays unpublished until the droplet flip completes
- [ ] **Build finished green + ALL artifacts present** (signed MSI, notarized macOS, manifest+sigs, checksums) — asset count matches prior release; do not publish/roll out before this
- [ ] GitHub Release body written — Summary/Added/Improved/Fixed/Security + **Self-Hosting/Upgrade Notes** (env vars, migrations, behavior changes, breaking changes), appended above auto "What's Changed"
- [ ] `/update-breeze-release-notes` (marketing site) — published via the site's deploy script, not just committed
- [ ] `/update-breeze-docs` (technical docs)
- [ ] Discord announcement drafted, shown to Todd
- [ ] **Email update** (Step 5b) drafted in Sequenzy from `updates@hello.breezermm.com` to the Breeze list, shown to Todd, sent only on his go — after the marketing page is deployed and hosted is on the new version
- [ ] Confirmed rollout with Todd
- [ ] **MCP OAuth host check** (Step 6) run on each region before its deploy: every line OK or SKIP; one MCP connection approved in a browser after the deploy
- [ ] DB backed up per region (encrypted off-region dump) **immediately before that region's deploy** — verified non-trivial dump size (not the `defaultdb` 4K trap)
- [ ] Droplets deployed — **night region first** (back up → deploy → verify), then the other + `/health` green
- [ ] Deploy lines recorded and pushed for EU and US
- [ ] **Canary passed** (Step 6): canary orgs pinned, baseline recorded, soak clean (no stranded devices) — with Todd's go
- [ ] Agent fleet promoted via slot-aware DB row change (both DBs) — only with Todd's go-ahead
- [ ] Firewall exception removed (if the doctl fallback was used)
- [ ] CVE requested for each advisory the private disclosure policy says gets one (request from the draft; it stays private until publish)
- [ ] GHSA published *after* rollout (security releases only) — **and its row in `internal/security-advisory-queue.md` moved to Published.** If rollout finishes after this session ends, the queue row is what carries the debt forward; the next release's pre-flight gate will block on it.

## Notes & gotchas

- **Version format:** tag `v0.84.0`; everywhere else `0.84.0` (bare semver).
- **Don't touch `CHANGELOG.md`** — it's abandoned at 0.67.1. GitHub Releases are the changelog.
- **`gh` repo is `lanternops/breeze`** (canonical remote is LanternOps/breeze). Push and PR there.
- **Reference, don't reinvent:** `gh release view <prev-tag>` is the best style guide for the body. Match its section order and tone.
- **Operator language vs marketing language differ:** the GitHub body is for self-hosters/operators (precise about env vars, flags, migrations); the marketing notes (`/update-breeze-release-notes`) are for MSP buyers (benefit-led). Don't copy-paste between them.
- **A release is comms + rollout, not just a tag.** Cutting the release is meant to flow into rollout, but deploy + agent-promote are **confirm-with-Todd-first** and still manual (the tag only built images + registered binaries). Deploy the night region first; promote the fleet via the slot-aware DB row change once both regions are healthy.
- **Signing jobs and GitHub environments.** The Windows signing job (SSL.com eSigner; the Azure lane is retired and its secrets deleted) reads its `SSLCOM_*` secrets from the job's `environment:` (`signing-production` or `signing-prerelease`) and refuses to sign when `SSLCOM_ENVIRONMENT_LABEL` does not match that environment. Whenever a release job gains, loses or renames an environment, confirm the six `SSLCOM_*` secrets exist in it with the right label before the first tag after the change; a mismatch fails the signing job on the tag build, not before.
- **Release to-do carries per-release gates.** Put one-off pre-cut items for the next tag in `docs/release-notes/next-release-draft.md` → "Release to-do" (Step 0.2 reads it), and keep this file for rules that apply to every release.
- **No infra literals in this file.** Droplet IPs, firewall IDs, bastion names, bucket names, and dump-size baselines belong in `internal/ops/release-infra.md` (gitignored) — this skill is committed to a public repo. Keep it that way when editing.

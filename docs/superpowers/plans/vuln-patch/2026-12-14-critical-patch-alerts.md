---
issue: 14109
spec: docs/superpowers/specs/vuln-patch/2026-12-14-critical-patch-alerts-design.md
status: plan-drafted, awaiting owner approval
---

# Critical Patch Alerts and Fast Fleet Remediation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** When an exploited Microsoft vulnerability matches Windows devices, Breeze opens one
remediation case per partner, sends the MSP one timely alert, and prepares a read-only plan per
customer (release 1); release 2 lets a technician bring an existing ring job forward for exactly the
reviewed devices and fixes.

**Architecture:** The hosted service mirrors MSRC, CISA KEV, national CERT, NVD and EPSS into
immutable `advisory_revisions` and serves them as a signed, sequenced change stream; self-hosted
instances pull it every 5 minutes and apply it through the existing catalog upserts. A Windows OS
matcher (#2291) and two new agent inventory facts (IIS role, .NET Framework 4.x release) make Windows
devices assessable, and a targeted correlation job runs on each material change. A fixed rule table
decides whether a change opens a partner-axis `remediation_case`; per-organization plan revisions,
an append-only event stream and a transactional outbox drive one email and channel delivery per case.
Release 2 adds a per-device exact-target patch job and one agent-originated install card per
organization that the shipped cross-org batch decide approves.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, BullMQ, Zod in
`packages/shared`, Go agent (`golang.org/x/sys/windows/registry`), Astro + React islands, Vitest,
Go `testing`, Playwright.

**Spec:** `docs/superpowers/specs/vuln-patch/2026-12-14-critical-patch-alerts-design.md` (approved
2026-12-14, tracking issue #14109). Section names below refer to it.

**Written against:** this worktree at `3d22c07ddd` (main `acd3b77e15` plus spec commits),
2026-12-14. Re-check every `path:line` before editing; lines drift.

**Evidence labels.** **verified**: the plan author re-read the code at that revision. **reported**: a
read-only exploration pass cited `path:line` and the author did not re-read it. **not checked**: an
assumption the wave must confirm before relying on it.

**Read before any wave:** `CLAUDE.md`, `docs/agents/tenancy-rls.md`, `docs/agents/testing.md`,
`apps/api/migrations/README.md` (waves with a migration slot), `docs/agents/ui-coherence.md` and
`apps/web/DESIGN.md` (web waves), `docs/agents/settings.md` (W5a, W5f).

---

## Decisions for plan approval

The spec's three open questions, with the default this plan takes, then questions the spec and code
did not settle. Each says what changes if the owner overrules it.

| # | Question | Default taken | If overruled |
|---|---|---|---|
| D1 | Latency target and mirror staleness bound (spec open question 1) | **(b) measure.** O4 runs the W4 replay at 10,000 devices and records source lag and correlation time separately; the release-1 test pins the measured numbers. | (a): the owner gives both numbers now; W4 Task 6 asserts them and O4 becomes a check, not a measurement. |
| D2 | Self-hosted instances that do not use the mirror (open question 2) | **(a) keep today's daily direct sync** when `ADVISORY_MIRROR_URL` is empty. Cases show "Revision-aware intake off". | (b): W1d deletes the direct `msrc`, `nvd` and `kev_epss` sync paths; an instance with no mirror shows "Advisory feed stale" from first boot; O7's release note becomes a breaking-change notice. |
| D3 | Third-party Windows application findings (open question 3) | **(a) Microsoft advisories only** in both releases. | (b): add a wave after W5b that pages on KEV-listed third-party findings from `correlateOrg`, gated on #14133 (version holds) for the Held state and on a third-party package path in W6a. |
| D4 | Numeric values the spec leaves open: default and bounds of `inventoryFreshnessHours` and `remediationDeadlineDays`; the aggregation window; how long a closed case is kept | **None taken.** The plan names each constant; the owner supplies the values at approval. W5a cannot merge without them. | — |
| D5 | Provisional mirror staleness bound until O4 pins it (part of D1) | **None taken.** The owner gives a provisional value; W1d ships it as `ADVISORY_FEED_STALE_AFTER_MS`. | — |
| D6 | What an "advisory family" is (one case per partner per family) | **The MSRC release document** (`containerId`, e.g. `2026-Dec`) of the paging CVE. A same-month out-of-band revision joins the open case, which the acceptance replay requires (one case ID for three CVEs). | Per CVE: the replay would open three cases; the acceptance test changes. |
| D7 | What "Held" means for Microsoft updates in release 1 | Ring `app_rules` cover only `third_party`, `custom` and `linux` sources and version holds are winget-only (S3). **A ring approval with status `rejected` is shown as Held**, owner = `approvedBy`; `deferred` is shown under "Approval or scheduling needed" with `deferUntil`. | No Held state for Microsoft updates until D3(b). |
| D8 | How release 1 reaches partners | **Hidden preview key `remediation_cases`** (`packages/shared/src/featurePreviews.ts`, verified pattern of `device_list_v2`). Cases open and alerts send only for partners with the preview on. O6 turns it on for our own partner first. | On for everyone at release: W5b skips the preview check; O6 is dropped. |
| D9 | Spec says "patch view" and "patch execute" permission | **Settled from code:** no patch permission exists; patch routes use `devices:read` and `devices:execute` (`routes/patches/operations.ts:73,182`, verified). The plan uses those. | A new permission needs a roles migration and a wave of its own. |
| D10 | One install card per organization (spec "Across customers") | **One deterministic, agent-originated card per organization per chunk of ≤ 50 devices** (S1). | One card per device (today's patch-agent shape): a 300-device customer needs 300 decisions and the 50-card batch cap bites. |
| D11 | The generic signed-feed client and `signed_feed_cursors` are planned in #14129 W5a (#14137, Tasks 1–2) | **Whichever wave starts first builds them exactly as that plan's C8 and W5a Tasks 1–2 specify, plus the ETag extension in C3 here.** The other consumes. | W1d builds a private client; two verifiers to maintain. |

**Hosted advisory mirror.** Settled from repository patterns:

- **M1 Where it runs: inside the hosted API**, as jobs plus a public route group, both active only
  when `isHosted()` (`config/env.ts:678`, reported) and `ADVISORY_MIRROR_PUBLISH_ENABLED=true`.
  Precedent: `index.ts` mounts `mountInviteLandingRoutes(app)` only when `IS_HOSTED` is `'true'`
  (verified, around :656); `jobs/abuseSignalsSweep.ts` is a hosted-default job (reported). The repo
  has no separate-service precedent for API data jobs. If the owner wants a separate service, W1b and
  W1c move to a new app and O3 grows a deployment.
- **M2 Signing: Ed25519 over the manifest's exact bytes**, a key list for rotation, as
  `services/releaseArtifactManifest.ts` verifies release manifests (reported :617) and #14129 C8
  specifies. The verification keys ship as a code default `DEFAULT_ADVISORY_MIRROR_PUBLIC_KEYS`,
  overridable by `ADVISORY_MIRROR_PUBLIC_KEYS`; the private key exists only in the hosted
  environment as `ADVISORY_MIRROR_SIGNING_KEY`. Its own key, never the release or patch-advisory key.
- **M4 Rate limiting mechanism:** an `ISOLATED_BUCKETS` entry for `/api/v1/advisory-mirror/` in
  `middleware/globalRateLimit.ts` (reported :100) plus a per-IP `rateLimiter` in the route, as
  `routes/trustPagePublic.ts` does (verified). Pages are immutable and cacheable.

Listed for the owner:

- **M3 Public or credential.** Recommend public and anonymous (plain GET, no instance identifier),
  as #14129 W5a does for its feed. Needs an owner and licence check on redistributing CERT-EU and
  EPSS content. To keep that small, mirror claims carry structured fields, titles and source URLs,
  never full advisory text (C1). If a credential is required, W1c adds a token check and W1d sends it.
- **M4b The rate-limit number.** The plan uses the `trustpublic` bucket's value (120 per minute per
  IP, reported `globalRateLimit.ts:153`) unless the owner sets another.
- **M5 Shipped default URL.** `DEFAULT_ADVISORY_MIRROR_URL` is empty in code until the owner approves
  publishing the hosted mirror address (O3 is a one-line PR). Until then self-hosters set
  `ADVISORY_MIRROR_URL` themselves.
- **M6 Seeding a fresh instance and stream size.** The mirror's first entries are a backfill of the
  current catalog; a new instance downloads the whole stream once. O3 measures its size; compaction
  (`baseSeq` > 1) is out of scope until that number is known.
- **M7 Which hosted deployment publishes.** One deployment publishes; the operator picks it (O3).

## Spec deviations found while planning

Each is something the spec states that the code does not support as written, and what the plan does.

| # | Spec says | Code | Plan |
|---|---|---|---|
| S1 | Release 2 raises one install intent per organization through `launchPatchPlanRun`; the plan digest is in the intent arguments | `launchPatchPlanRun(auth, orgId, dedupeKey, opts)` only creates an agent run (`services/aiAgents/patchPlanLaunch.ts:49`, line verified, body reported); the run's finalizer mints one card **per device** (`patchPlan.ts` `mintInstallIntents`, reported :473-496); `manage_patches` `install` input is `{ deviceIds, patchIds }` with no plan field (reported `aiToolSchemasFleet.ts:205-262`). | W6b adds a deterministic finalizer path for runs triggered by a remediation plan: no model planning, one card per org chunk, input carries `exactTargets` and `remediationPlan.digest` (C12), so the shipped argument digest binds the revision. |
| S2 | Recipients hold "patch view permission"; approvers "patch execute permission" | No patch permission exists (D9). | `devices:read` / `devices:execute`. |
| S3 | A ring block or pin rule (`patch_policies.app_rules`) or a version hold excludes a pair | `app_rules` sources are `third_party`, `custom`, `linux` (reported `packages/shared/src/validators/index.ts:751`); version holds are winget-only and not on `main` (#14133). Neither covers a Microsoft update. | D7. The plan reads `app_rules` and, once #14133 merges, `loadHeldVersions` for third-party pairs only. |
| S4 | Check "approval expiry" before enqueue | `patch_approvals` has no expiry column; only `deferUntil` (reported `db/schema/patches.ts:192-212`). | Expiry means the approval card's (action intent) expiry; a `deferUntil` in the future refuses. |
| S5 | `remediation_plans` merge policy `repoint` | Two merged orgs can each hold a current plan in one case, which a per-(case, org) uniqueness rejects. | `custom`: supersede the loser's current plan, then repoint; the next evaluation writes a fresh revision for the survivor. |
| S6 | Events follow the org's audit retention; plans follow their case | A FK from events to cases or plans would delete events when a closed case is pruned. | `remediation_events` keeps `case_id` and `plan_id` as snapshot ids with no FK. |
| S7 | A sequenced change stream of revisions and catalog deltas, stored in `advisory_revisions` | A contiguous sequence (the client refuses gaps) cannot come from a serial column, and EPSS deltas are not document revisions. | A seventh table, `advisory_stream_entries`, global and mirror-only (C2). |
| S8 | "Resolve the December 8 .NET Framework update separately, using the .NET release evidence" | The .NET Framework `Release` value identifies the installed 4.x version, not its patch level (not checked against the fixture). | The release value decides which .NET product scope applies; the fix is verified by the KB in the device's patch inventory (`device_patches` installed, `patches.externalId`). |
| S9 | Routing rules route cases like device alerts | A case spans sites; `routingRuleMatches` fails closed on a site-scoped row with no site (verified `resolveDelivery.ts:54`). | A site-scoped routing row never catches a case. Said in the drawer's help text (W5f). |

---

## Global Constraints

- **No emergency authority.** Nothing in this feature reads or changes Outbreak Mode state, and no
  advisory, score, case, acknowledgement or email click changes a permission, policy or schedule.
- **Windows only, Microsoft advisories only** (spec scope, D3). macOS SOFA findings and third-party
  findings keep their current path and never open a case.
- **Deterministic paging.** The rule table (C5) is code. No model output decides the tier, the
  recipients or the plan contents. The AI may only summarize cited evidence in the case.
- **Advisory text is untrusted data.** Fetch only configured feeds; bounded parsing with size caps,
  timeouts, jitter and backoff; never let advisory text supply a URL to fetch, a command, a package
  URL, a target or a permission. Count parser drops and alert on them (`sendOpsAlert`,
  `services/opsAlerts.ts`, reported :121).
- **A stale or empty feed never closes a case, clears a finding or implies a clean fleet.**
- **Unknown is never clean.** Missing evidence, stale inventory, an agent too old to report, an
  offline device or an unproven package mapping is `unknown` and stays out of any job.
- **Tenancy.** `advisory_revisions`, `advisory_stream_entries`: global, forced RLS, system-only.
  `remediation_cases`, `remediation_case_deliveries`: shape 3. `remediation_plans`,
  `remediation_plan_targets`, `remediation_events`: shape 1. Every composite FK to an `org_id` is
  `DEFERRABLE INITIALLY IMMEDIATE`. Same-partner cross-org writes are tested as `breeze_app`.
- **Request path** under `withDbAccessContext`; workers under `withSystemDbAccessContext`; a caught
  query failure is isolated with `withDbTransaction`, catch outside it; no savepoint in a
  `Promise.all`.
- **Release 1 dispatches nothing** except `refresh_inventory` rescans (P2). Release 2 dispatches only
  exact-target jobs a person approved.
- **Web:** mutations through `runAction`; the selected customer in `window.location.hash`
  (`lib/useHashState.ts`); dates and numbers through `lib/dateTimeFormat.ts` and `lib/i18n/format.ts`;
  overlays are `Dialog`, `ConfirmDialog`, `Drawer`; device rows only through `DeviceListView`;
  `EntityLink` for every named object; every interactive element has a `data-testid`.
- **Locales:** 8 locale directories (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`, verified). Every
  new `en` key is added to all 8.
- **Copy:** "remediation case" (never "incident"), "Organization", "Device". Buttons exactly
  **Review plans**, **Review exposure**, **Track progress** (spec "What the technician sees").
- **Public repository:** no hosts, IPs, regions or customer names; `https://advisories.example.com`
  is the only mirror URL in code or docs. Fixtures are public advisories, recorded, never fetched in
  tests.
- After the last commit of an API wave, run the **whole** API unit suite (`cd apps/api && npx vitest
  run`); `orgMerge.test.ts` and other registry contracts fail only in the full run.

## Review Focus

Inputs the spec implies that a happy-path test does not reach. Each has a test in the task named.

1. **A device whose agent predates the evidence fields, or whose registry read failed.** An IIS CVE
   on that server is `unknown`: P2 (assessment), never P1, never counted protected, and a rescan is
   requested. (W3b Task 2, W4 Task 3, W5b Task 2)
2. **Revisions out of order or repeated**: CERT-EU v1.1 before v1.0, the same MSRC revision twice, a
   withdrawal that arrives before the addition. One case, one case ID, no second urgent message, and
   the newest revision wins by source revision, not arrival. (W1a Task 3, W5b Task 5)
3. **A site-limited org user, an org-scoped user, and a partner user with `selected` org access** in
   the same partner. Email, case, overview and device list count only what each may see; a user who
   sees zero affected devices gets no email. (W5c Task 3, W5d Task 2)
4. **A recipient who loses access between claim and send, or before opening the link.** No send for
   that user; the link answers 404 after sign-in; the delivery row records `skipped_access`. (W5c
   Task 4, W5d Task 2)
5. **A mirror batch that is signed but wrong**: an entry failing the schema, a sequence gap, a page
   hash mismatch, or a 304 against a cursor that is behind. Nothing applies, the cursor does not move,
   the source goes stale once, one partner-admin notification. (W1d Task 2)

---

## Waves

Every wave is based on `main`, targets `main` and leaves `main` releasable. None is stacked. Lettered
parts of one increment run in parallel against the contracts below. "Depends on" is merge order, not
a base branch.

| Wave | Title | Release | Depends on (merged) | Tier | Migration | Owner gate |
|---|---|---|---|---|---|---|
| W0 | Recorded advisory fixtures and replay harness | 1 | — | sonnet | no | no |
| W1a | Advisory revision store; MSRC claims (exploitation flag, vendor severity, every remediation type); KEV entries kept | 1 | W0; fix for #14110 | opus | yes | no |
| W1b | Hosted mirror intake: pollers and the change stream | 1 | W1a | opus | yes | no |
| W1c | Hosted mirror serving: signed manifest, pages, public route | 1 | W1b; `signedFeed/keys.ts` (D11) | opus | no | M3 before O3 |
| W1d | Self-hosted mirror consumer, direct-sync fallback, stale state (API) | 1 | W1a; signed-feed client (D11) | opus | yes, only if D11 builds `signed_feed_cursors` here | no |
| W1e | Feed status banner on the Vulnerabilities page (web) | 1 | W1d (builds on C3 mocks before) | sonnet | no | no |
| W2 | Windows OS applicability (#2291) | 1 | W1a | opus | yes | no |
| W3a | Agent: IIS role and .NET Framework 4.x release in Windows inventory | 1 | — | opus | no | O5 lab check and agent release |
| W3b | API: component evidence ingest and storage | 1 | — | opus | yes | no |
| W4 | Event-driven targeted correlation; KEV flips; 10,000-device replay script | 1 | W1a, W2, W3b | opus | only if O4 needs an index | O4 measurement before release 1 |
| W5a | Case foundations: five tables, registrations, rule table, Vulnerability feature fields, preview key | 1 | W1a | opus | yes | D4 values |
| W5b | Case engine and read-only plan builder | 1 | W5a, W4 | opus | no | no |
| W5c | Outbox, recipients, email and channel delivery, opt-out topic, routing subject | 1 | W5a | opus | yes | no |
| W5d | Case read routes and the `remediation` device-list projection | 1 | W5a | opus | no | no |
| W5e | Web: case record, MSP overview, plan device list | 1 | W5d (builds on C9 mocks before) | sonnet | no | no |
| W5f | Web: Vulnerability feature fields, routing subject, email opt-out toggle | 1 | W5a, W5c (C7, C8 mocks before) | sonnet | no | no |
| W5g | Docs and release-1 verification | 1 | W1a–W5f | sonnet | no | release-1 go (O6) |
| W6a | Exact-target patch job variant and per-device install lock | 2 | W5b | opus | no | no |
| W6b | Plan approval: deterministic agent-originated cards, revalidation, failure alerts | 2 | W6a | opus | no | D10; merges after a release carries release 1 |
| W6c | Web: bring forward, approval hand-off, revision diff | 2 | W6b (C12 mocks before) | sonnet | no | merges with W6b's gate |
| W6d | Docs and release-2 verification | 2 | W6a–W6c | sonnet | no | release-2 go |

**Release 1** = W0 through W5g. **Release 2** = W6a through W6d. Increment 7 is deferred (end of plan).

Branches: `feature/14109-critical-patch-alerts/wave-<sub-issue#>`, PR body `Closes #<sub-issue#>`,
once the feature is registered.

## Sequencing and gates

1. **Prerequisite, not a wave: #14110** (MSRC same-month re-read), in progress under slug `fix-14110`.
   W1a starts after it merges; W1a's direct-sync path relies on it.
2. **Queue rule.** New waves queue behind in-flight registered features (owner rule 2026-10-25).
   In-flight work this plan touches or waits on:
   - **#14129 Third-party patch outcomes** (0/10 waves): #14137 (W5a, signed-feed client, D11) and
     #14133 (W3a, version holds, needed only for D3(b)). W6a and #14129 W3a both edit the install
     payload path; whichever merges second rebases.
   - **#11586 Retention windows** (W01–W06 in progress): W5a adds retention targets with the same
     runner and report-first rule; both append to `scheduleRegistry.ts`, `workerRegistry.ts`,
     `retentionMetrics.ts`. Keep both sides on conflict.
   - **#13852 One device list** (W14, W16, W20 in progress): W5d adds a projection beside `patch`
     and `software`; W5e mounts `DeviceListView`.
   - **#14108 Outbreak Mode**, planned in parallel (`docs/superpowers/plans/ai-mcp/2026-12-14-outbreak-mode.md`):
     no shared code path by design; migration names may collide (see Migration slots).
   - **#13883 Agent hot path query cost** (merged, not released): W4's heartbeat hook adds no query.
3. **Parallel starts.** W0, W3a and W3b start at once. After W0: W1a. After W1a: W1b, W1d, W2 and
   W5a in parallel. They are file-disjoint except `jobs/vulnerabilityJobs.ts` (W1d: the direct-sync
   skip; W2: one call and the daily pass) and the shared registries (`workerRegistry.ts`,
   `scheduleRegistry.ts`, env files): the second to merge rebases and keeps both sides. W1c after W1b
   and the signed-feed keys (D11). W1e any time against C3 mocks.
4. **W4** after W1a, W2, W3b. **W5b** after W5a and W4. **W5c, W5d** after W5a, parallel with W5b.
   **W5e, W5f** build against mocks; each merges after its API wave.
5. **Agent evidence in the field.** Everything except the acceptance of IIS and .NET matching can
   merge before the agent release that carries W3a. Until the fleet is promoted, every Windows
   device is `unknown` for `iis` and `dotnet_fx` components (P2, digest only); OS-build matching
   works on today's agents (`devices.os_build` already carries `build.UBR`, reported
   `hardware_windows.go:66-73`). The release-1 replay (W5g) needs the promoted agent on the lab VMs
   only, not the fleet.
6. **O4 gates release 1.** The replay numbers are recorded before W5g closes.
7. **Release 2.** W6a may merge any time after W5b (no user-visible path). W6b and W6c merge only
   after a release carries release 1 (owner gate), so the two releases ship separately.
8. `pnpm test` runs neither RLS coverage nor integration suites. Waves with a migration or tenancy
   change run `pnpm test-stack up`, the named suites, then `pnpm test-stack down`.

## Operator steps (not fixer tasks)

| Id | When | What | Output |
|---|---|---|---|
| O1 | W0 PR open | Check the fixture manifest: every file's source URL, retrieval time and sha256; derived files say what they were derived from. | W0 PR comment |
| O2 | before W1c merges | Generate the mirror Ed25519 key pair. Private key into the publishing deployment's secret store as `ADVISORY_MIRROR_SIGNING_KEY`; public key into `DEFAULT_ADVISORY_MIRROR_PUBLIC_KEYS` (one-line PR). Record a rotation procedure: add the new public key, release, then switch the private key. | owner |
| O3 | W1c deployed | Pick the publishing deployment (M7). Set `NVD_API_KEY` and `ADVISORY_MIRROR_PUBLISH_ENABLED=true` there only; watch the backfill; record entry count, stream bytes and one full-pull time (M6). If M5 is approved, set `DEFAULT_ADVISORY_MIRROR_URL` (one-line PR). | #14109 comment, numbers only |
| O4 | W4 merged | `ADVISORY_REPLAY_CONFIRM=1 pnpm --filter @breeze/api advisory-replay:benchmark` on a production-class Postgres seeded with 10,000 devices. Record source lag and correlation time separately; the owner pins D1 and D5. | #14109 comment; gate for W5g |
| O5 | W3a merged | Lab check on Windows Server VMs: IIS installed, IIS removed, .NET 4.8 and 4.8.1, and a locked-down registry ACL. Then the agent release and fleet promote (`release` skill: canary, then `agent_versions.is_latest`). | release notes; #14109 comment |
| O6 | W5g merged and deployed | Turn on preview `remediation_cases` for our own partner (Administration → Preview features). Watch one Patch Tuesday. Then the owner decides on other partners. | #14109 comment, no partner names |
| O7 | the release carrying W1d | Release note: a new 5-minute outbound GET to the mirror, what it fetches, how to switch it off (`ADVISORY_MIRROR_URL` empty), and that direct sync remains the fallback (D2). | release notes |

## Migration slots

`ls apps/api/migrations | tail -5` at `3d22c07ddd` showed
`2027-02-19-100200-backup-seed-series-indexes.sql`, `2027-02-19-110000-ai-agents-tool-capabilities-chosen.sql`,
`2027-02-19-120000-policy-predicate-canary-tables-2.sql`, then the `optional`, `preflight` directories
and `README.md`. `origin/main` showed the same newest file (verified). Slots are reserved, not
promised. The Outbreak Mode plan is written in parallel and may reserve the same dates: whichever
merges second renames to sort after the newest file on `origin/main` before enqueue (README Rule 3).

| Wave | File | Contents |
|---|---|---|
| W1a | `2027-02-20-100000-advisory-revisions.sql` | `advisory_revisions`; columns on `vulnerabilities` (C1) |
| W1b | `2027-02-20-110000-advisory-stream-entries.sql` | `advisory_stream_entries` (C2) |
| W1d | `2027-02-20-120000-signed-feed-cursors.sql` | only if D11 builds it here; same DDL as #14129 W5a Task 2 |
| W2 | `2027-02-20-130000-os-vulnerabilities-windows-facts.sql` | columns and unique index on `os_vulnerabilities` (C6) |
| W3b | `2027-02-20-140000-device-hardware-component-evidence.sql` | four columns on `device_hardware` (C7) |
| W4 | `2027-02-20-150000-windows-build-candidate-index.sql` | only if O4 needs it; `-- @no-transaction`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` |
| W5a | `2027-02-20-160000-remediation-cases.sql` | the five case tables (C4) |
| W5c | `2027-02-20-170000-email-optout-remediation-topic.sql` | replace `user_email_optouts_topic_chk` |

Rules for every slot: idempotent (`IF NOT EXISTS`, guarded `DO $$` blocks, `DROP POLICY IF EXISTS`
before `CREATE POLICY`); no inner `BEGIN;`/`COMMIT;`; no file in this plan writes rows, and any that
comes to must start with `SELECT set_config('breeze.scope', 'system', true);`; RLS enabled, forced and
its policies in the creating file; `pnpm db:check-drift`; `cd apps/api && npx vitest run
src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`.

## Contracts between waves

A wave's implementer sees only their own wave. These names and shapes are shared; a wave that changes
one updates it here in the same PR.

### C1. `advisory_revisions` and claims (W1a)

```sql
CREATE TABLE IF NOT EXISTS advisory_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source varchar(16) NOT NULL CHECK (source IN ('msrc','kev','cert','nvd')),
  advisory_id text NOT NULL,          -- stable per source: MSRC vulnerability id (CVE-… or ADV…),
                                      -- 'CVE-…' for KEV and NVD, 'cert-eu:2026-024' for CERT
  revision text NOT NULL,             -- the source's own label: MSRC revision number, CERT 'v1.1',
                                      -- NVD lastModified, KEV dateAdded
  content_hash char(64) NOT NULL,     -- sha256 of canonical claims JSON (shared canonicalizeArguments)
  publisher text NOT NULL,
  source_url text NOT NULL,
  container_id text NULL,             -- MSRC release document id ('2026-Dec'); the family key (D6)
  published_at timestamptz NULL,
  source_revised_at timestamptz NULL,
  retrieved_at timestamptz NOT NULL,
  cve_ids text[] NOT NULL DEFAULT '{}',
  aliases text[] NOT NULL DEFAULT '{}',
  withdrawn boolean NOT NULL DEFAULT false,
  claims jsonb NOT NULL,
  stream_seq bigint NULL,             -- the mirror entry that carried it; NULL on direct sync
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT advisory_revisions_identity_uq UNIQUE (source, advisory_id, content_hash)
);
-- indexes: (source, advisory_id, source_revised_at DESC NULLS LAST); GIN (cve_ids)
-- RLS: ENABLE + FORCE; one FOR ALL policy USING/WITH CHECK breeze_current_scope() = 'system'
-- BEFORE UPDATE OR DELETE trigger raises (immutable, kept forever)
ALTER TABLE vulnerabilities ADD COLUMN IF NOT EXISTS vendor_severity varchar(16) NULL;  -- MSRC Threat type 3
ALTER TABLE vulnerabilities ADD COLUMN IF NOT EXISTS vendor_exploited boolean NULL;     -- newest MSRC revision
ALTER TABLE vulnerabilities ADD COLUMN IF NOT EXISTS vendor_exploited_revision_id uuid NULL
  REFERENCES advisory_revisions(id) ON DELETE SET NULL;
```

`vulnerabilities` has no `org_id`, so no export-policy entry (`INTENTIONAL_UNSCOPED` verified; forced
system-only policy reported, `migrations/2026-06-22-vulnerability-management.sql`).

Types in `packages/shared/src/types/advisoryClaims.ts` (W1a; shared so W1b's mirror type can import
them); the Zod schema and the functions in `apps/api/src/services/advisories/claims.ts` and `record.ts`:

```ts
export type AdvisorySource = 'msrc' | 'kev' | 'cert' | 'nvd';
export type VendorSeverity = 'critical' | 'important' | 'moderate' | 'low';
export interface MsrcClaims { kind: 'msrc'; title: string | null; tags: string[];
  vendorSeverity: VendorSeverity | null; exploited: boolean | null; publiclyDisclosed: boolean | null;
  cvss: { score: number; vector: string | null } | null;
  products: Array<{ productId: string; name: string; cpe: string | null }>;
  remediations: Array<{ type: 'vendor_fix' | 'workaround' | 'mitigation' | 'will_not_fix' | 'none_available' | 'other';
    productIds: string[]; kb: string | null; fixedBuild: string | null; supersedes: string | null;
    url: string | null; summary: string | null }> }
export interface KevClaims { kind: 'kev'; cveId: string; dateAdded: string; dueDate: string | null;
  knownRansomware: boolean | null; vendor: string; product: string }
export interface CertClaims { kind: 'cert'; title: string; version: string; relatedCveIds: string[];
  cvss: Array<{ cveId: string; score: number; citing: string | null }>;
  exploitation: Array<{ cveId: string; statement: 'reported' | 'poc' | 'none' }> }
export interface NvdClaims { kind: 'nvd'; cveId: string; cvss: { score: number; vector: string | null; version: string } | null;
  lastModified: string }
export type AdvisoryClaims = MsrcClaims | KevClaims | CertClaims | NvdClaims;
export const advisoryClaimsSchema: z.ZodType<AdvisoryClaims>;   // strict; every string capped (caps in this file)
export type MaterialChange = 'new' | 'applicability' | 'fixed_build' | 'severity' | 'exploitation' | 'withdrawn';
export interface RecordedRevision { id: string; source: AdvisorySource; advisoryId: string; cveIds: string[];
  material: MaterialChange[] }   // empty `material` = identical observation (timestamps only)
export async function recordAdvisoryRevisions(input: Array<Omit<AdvisoryRevisionRow, 'id' | 'createdAt'>>):
  Promise<RecordedRevision[]>;   // system context; dedupes on the identity key; diffs against the
                                 // newest earlier revision of the same advisory by source_revised_at
export function newestRevision<T extends { sourceRevisedAt: Date | null; retrievedAt: Date }>(rows: T[]): T | null;
```

"Newest" orders by `source_revised_at`, then `retrieved_at`; an older revision that arrives late is
stored but never becomes newest (Review Focus 2). Summaries and titles are short and capped; full
advisory text is never stored (M3).

### C2. `advisory_stream_entries` and the mirror wire format (W1b writes, W1c serves, W1d reads)

```sql
CREATE TABLE IF NOT EXISTS advisory_stream_entries (
  seq bigint PRIMARY KEY,                 -- contiguous from 1; allocated by the single writer
  kind varchar(16) NOT NULL CHECK (kind IN ('advisory_revision','epss_delta')),
  revision_id uuid NULL REFERENCES advisory_revisions(id),
  payload jsonb NOT NULL,
  payload_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT advisory_stream_entries_revision_uq UNIQUE (revision_id)
);
-- RLS: ENABLE + FORCE, system-only FOR ALL policy; INTENTIONAL_UNSCOPED. Written only where M1 holds.
```

Sequence allocation: `appendStreamEntries(entries, tx)` takes
`pg_advisory_xact_lock(hashtextextended('advisory-stream-writer', 0))`, reads `max(seq)` and inserts
`max+1…`; a rolled-back batch leaves no gap.

```ts
// packages/shared/src/types/advisoryMirror.ts (W1b creates; W1d imports)
export type MirrorEntry =
  | { seq: number; kind: 'advisory_revision'; revision: { source: AdvisorySource; advisoryId: string;
      revision: string; contentHash: string; publisher: string; sourceUrl: string; containerId: string | null;
      publishedAt: string | null; sourceRevisedAt: string | null; retrievedAt: string; cveIds: string[];
      aliases: string[]; withdrawn: boolean; claims: AdvisoryClaims } }
  | { seq: number; kind: 'epss_delta'; asOf: string; scores: Array<{ cveId: string; epss: number }> };
export const ADVISORY_MIRROR_FEED = 'breeze-advisories';
```

HTTP (W1c), base `{ADVISORY_MIRROR_URL}/api/v1/advisory-mirror/v1`:

| Request | Response |
|---|---|
| `GET /manifest.json` with `If-None-Match` | `304` unchanged; `200` with `ETag`, `Cache-Control: no-cache`; body (the #14129 C8 shape) `{ "schemaVersion": 1, "feed": "breeze-advisories", "baseSeq", "headSeq", "generatedAt", "pages": [{ "file", "firstSeq", "lastSeq", "sha256", "size" }] }` |
| `GET /manifest.json.ed25519` | base64 of the 64-byte signature over the manifest's exact bytes |
| `GET /pages/<file>` | JSON array of `MirrorEntry`, ascending `seq`; immutable (`max-age=31536000, immutable`); file name carries `firstSeq`, `lastSeq`, sha8 |
| over the limit | `429` with `Retry-After` |
| `ADVISORY_MIRROR_PUBLISH_ENABLED` off or not hosted | route not mounted (`404`) |

### C3. Mirror consumer and feed status (W1d)

- The generic client, as the #14129 plan (`docs/superpowers/plans/vuln-patch/2026-12-14-third-party-patch-outcome-intelligence.md`,
  C8 and W5a Tasks 1–2; not on `main` yet) defines it, plus the extension marked `+` owned here:

```ts
// apps/api/src/services/signedFeed/keys.ts — moved out of releaseArtifactManifest.ts, behaviour unchanged
export function parseEd25519PublicKeyList(raw: readonly string[]): KeyObject[];
export function verifyEd25519(bytes: Buffer, signatureBase64: string, keys: readonly KeyObject[]): boolean;
// apps/api/src/services/signedFeed/client.ts
export interface SignedFeedConfig<E> { namespace: string; baseUrl: string; publicKeys: readonly string[];
  entrySchema: z.ZodType<E & { seq: number }>; maxManifestBytes?: number; maxPageBytes?: number;
  conditional?: boolean /* + */ }
export type SignedFeedCursor = { lastSeq: number; lastManifestHash: string | null; etag: string | null /* + */ };
export type SignedFeedResult<E> = { status: 'up_to_date' }
  | { status: 'applied'; entries: Array<E & { seq: number }>; cursor: SignedFeedCursor }
  | { status: 'rejected'; reason: 'fetch_failed' | 'bad_signature' | 'schema' | 'seq_regression' | 'seq_gap' | 'hash_mismatch'; detail: string };
export async function fetchSignedFeed<E>(config: SignedFeedConfig<E>, cursor: SignedFeedCursor): Promise<SignedFeedResult<E>>;
// + a 304 on the manifest returns up_to_date without fetching the signature
```

  Namespace `advisory-mirror`; the cursor lives in `signed_feed_cursors` (one row per namespace).
- Config: `ADVISORY_MIRROR_URL` (empty = direct sync, D2), `ADVISORY_MIRROR_PUBLIC_KEYS`,
  `DEFAULT_ADVISORY_MIRROR_URL = ''`, `DEFAULT_ADVISORY_MIRROR_PUBLIC_KEYS: readonly string[] = []`,
  `ADVISORY_FEED_STALE_AFTER_MS` (D5).
- `vulnerability_sources` row `source = 'mirror'`: `cursor` = last applied seq, `last_successful_sync_at`,
  `last_sync_status` `'ok' | 'error' | 'rejected'`, `last_sync_error`.

```ts
// packages/shared/src/types/advisoryFeed.ts
export type AdvisoryFeedMode = 'mirror' | 'direct';
export interface AdvisoryFeedStatus { mode: AdvisoryFeedMode; revisionAware: boolean;   // false in 'direct'
  lastSuccessAt: string | null; stale: boolean; staleSince: string | null }
// GET /api/v1/vulnerabilities/feed-status → AdvisoryFeedStatus (devices:read, any scope)
export async function getAdvisoryFeedStatus(now?: Date): Promise<AdvisoryFeedStatus>;   // apps/api/src/services/advisories/feedStatus.ts
```

### C4. Case tables (W5a)

```sql
CREATE TABLE IF NOT EXISTS remediation_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  family_key text NOT NULL,                              -- 'msrc:<containerId>' (D6)
  state varchar(16) NOT NULL CHECK (state IN ('assessment','open','resolved')),
  rule varchar(4) NOT NULL CHECK (rule IN ('P1','P2','D1')),
  title_cve_id varchar(32) NOT NULL,
  cve_ids text[] NOT NULL DEFAULT '{}',
  opened_at timestamptz NOT NULL, resolved_at timestamptz NULL,
  last_evaluated_at timestamptz NOT NULL, urgent_sent_at timestamptz NULL,
  first_verified_at timestamptz NULL, summary text NULL, summary_generated_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT remediation_cases_id_partner_uq UNIQUE (id, partner_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS remediation_cases_open_family_uq
  ON remediation_cases (partner_id, family_key) WHERE resolved_at IS NULL;
-- RLS shape 3: SELECT USING (breeze_current_scope()='system' OR breeze_has_partner_access(partner_id));
-- writes system-only (partner_entitlements precedent, 2027-01-04-100000-partner-entitlements.sql)

CREATE TABLE IF NOT EXISTS remediation_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL, partner_id uuid NOT NULL, org_id uuid NOT NULL,
  revision integer NOT NULL, current boolean NOT NULL DEFAULT true,
  digest char(64) NOT NULL,                              -- C11 planDigest
  frozen jsonb NOT NULL,                                 -- C11 FrozenPlan; export excludedOpen
  deadline_at timestamptz NULL, earliest_window_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT remediation_plans_case_fk FOREIGN KEY (case_id, partner_id)
    REFERENCES remediation_cases(id, partner_id) ON DELETE CASCADE,
  CONSTRAINT remediation_plans_org_fk FOREIGN KEY (org_id, partner_id)
    REFERENCES organizations(id, partner_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT remediation_plans_id_org_uq UNIQUE (id, org_id),
  CONSTRAINT remediation_plans_revision_uq UNIQUE (case_id, org_id, revision) DEFERRABLE INITIALLY IMMEDIATE
);
CREATE UNIQUE INDEX IF NOT EXISTS remediation_plans_current_uq ON remediation_plans (case_id, org_id) WHERE current;
-- RLS shape 1: four breeze_has_org_access(org_id) policies; writes in system context by the engine

CREATE TABLE IF NOT EXISTS remediation_plan_targets (
  plan_id uuid NOT NULL, org_id uuid NOT NULL,
  target_device_uuid uuid NOT NULL,                      -- snapshot, no FK, never named device_id
  fix_key text NOT NULL,                                 -- 'msrc:KB5050000' or 'none:<cve>'
  hostname_snapshot text NULL, site_id_snapshot uuid NULL,
  cve_ids text[] NOT NULL,
  component varchar(16) NOT NULL CHECK (component IN ('os','iis','dotnet_fx')),
  state varchar(24) NOT NULL,                            -- C11 TargetState
  exclusion_reason varchar(48) NULL, next_owner text NULL,
  patch_job_id uuid NULL,                                -- snapshot, no FK
  operations jsonb NOT NULL DEFAULT '{}'::jsonb,         -- export excludedOpen
  PRIMARY KEY (plan_id, target_device_uuid, fix_key),
  CONSTRAINT remediation_plan_targets_plan_fk FOREIGN KEY (plan_id, org_id)
    REFERENCES remediation_plans(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);
-- RLS shape 1; org_id FK → organizations ON DELETE CASCADE

CREATE TABLE IF NOT EXISTS remediation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  org_seq bigint NOT NULL,
  case_id uuid NOT NULL, plan_id uuid NULL, plan_revision integer NULL,  -- snapshots, no FK (S6)
  kind varchar(40) NOT NULL,                             -- C11 RemediationEventKind
  actor_type varchar(16) NOT NULL CHECK (actor_type IN ('system','user','agent')),
  actor_id uuid NULL, reason text NULL, operation_id uuid NULL,
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,      -- export excludedOpen
  before jsonb NULL, after jsonb NULL,                   -- redacted; export excludedOpen
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT remediation_events_org_seq_uq UNIQUE (org_id, org_seq)
);
-- RLS shape 1; REVOKE UPDATE, DELETE FROM breeze_app; BEFORE UPDATE OR DELETE trigger raises 55000
-- unless breeze.allow_audit_retention = '1' or pg_trigger_depth() > 1 (ai_operator_task_events pattern,
-- migrations/2026-10-26-160000-ai-operator-task-graph.sql, reported)

CREATE TABLE IF NOT EXISTS remediation_case_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL, partner_id uuid NOT NULL,
  recipient_user_id uuid NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id uuid NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  step varchar(32) NOT NULL,                             -- C10 DeliveryStep
  status varchar(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','claimed','sent','failed','skipped_access','skipped_optout','skipped_empty')),
  not_before timestamptz NOT NULL, claimed_at timestamptz NULL, sent_at timestamptz NULL,
  attempts integer NOT NULL DEFAULT 0, error_class varchar(48) NULL,
  thread_ref text NULL, acknowledged_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT remediation_case_deliveries_case_fk FOREIGN KEY (case_id, partner_id)
    REFERENCES remediation_cases(id, partner_id) ON DELETE CASCADE,
  CONSTRAINT remediation_case_deliveries_one_target_chk CHECK ((recipient_user_id IS NULL) <> (channel_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS remediation_case_deliveries_dedupe_uq
  ON remediation_case_deliveries (case_id, recipient_user_id, channel_id, step) NULLS NOT DISTINCT;
-- RLS shape 3 as remediation_cases; writes system-only
```

Registrations, by name (W5a Task 2; grep, do not judge):

| Table | `CORE_ORG_CASCADE_DELETE_ORDER` | `orgMergeRegistry.ts` | `CORE_TENANT_EXPORT_POLICY` | `PARTNER_TENANT_TABLES` | `INTENTIONAL_UNSCOPED` | `AUDIT_ADMIN_REQUIRED_TABLES` | device / ticket lists |
|---|---|---|---|---|---|---|---|
| `advisory_revisions` | — | — | — | — | yes | — | — |
| `advisory_stream_entries` (W1b) | — | — | — | — | yes | — | — |
| `remediation_cases` | — | — | — | yes (`partner_id`) | — | — | — |
| `remediation_case_deliveries` | — | — | — | yes (`partner_id`) | — | — | — |
| `remediation_plans` | yes, before `organizations` | `custom` (S5) | `frozen` excludedOpen; rest included | — | — | — | none |
| `remediation_plan_targets` | yes, before `remediation_plans` | `REPOINT_TABLES` | `operations` excludedOpen | — | — | — | none (no `device_id` column) |
| `remediation_events` | yes | `leave-for-erasure` (as `audit_logs`) | `evidence_refs`, `before`, `after` excludedOpen | — | — | yes | none |

Plus: the append-only re-REVOKE in `db/ensureAppRole.ts` (`ensureAppRole.appendOnlyCoverage.test.ts`);
`device_hardware`'s four new columns in `CORE_TENANT_EXPORT_POLICY` as `included` (W3b). Contract
suites: `rls-coverage.integration.test.ts`, `tenantCascade.integration.test.ts`,
`orgMergeRegistry.integration.test.ts`, `tenant-export-policy.integration.test.ts`,
`tenantExportErasureRoundtrip.integration.test.ts`, `orgLifecycleFoundations.integration.test.ts`
(deferrable FKs) fail **only under Integration Tests**; `orgMerge.test.ts` fails only in the full
Test API run.

### C5. Paging rule (W5a, pure; `apps/api/src/services/remediationCases/pagingRule.ts`)

```ts
export type PagingRule = 'P1' | 'P2' | 'D1' | 'N';
export interface PagingRuleInput {
  kevListed: boolean;                       // CISA KEV revision exists for the CVE
  vendorExploited: boolean;                 // newest MSRC revision says exploitation detected
  vendorSeverity: VendorSeverity | null;
  cvss: { score: number; source: AdvisorySource } | null;   // a named source, never inferred
  matchedDevices: number;                   // partner-wide: applicable, fresh, no verified fix
  unknownDevices: number;                   // partner-wide: product matches, evidence missing or stale
}
export interface PagingRuleResult { rule: PagingRule; openCase: boolean;
  caseState: 'open' | 'assessment' | null; urgent: boolean; digest: boolean; requestRescans: boolean }
export function evaluatePagingRule(input: PagingRuleInput): PagingRuleResult;
// P1: (kev||vendorExploited) && matched ≥ 1 → open, urgent
// P2: (kev||vendorExploited) && matched = 0 && unknown ≥ 1 → assessment, digest, requestRescans
// D1: !(kev||vendorExploited) && (vendorSeverity='critical' || cvss.score ≥ 9.0) && matched ≥ 1 → open, digest
// N : matched = 0 && unknown = 0 → nothing (also: no exploitation and no D1 severity)

export type FollowUpTrigger = 'exploitation_arrived' | 'deadline_passed_unverified' | 'brought_forward_job_failed';
export function followUpIsUrgent(caseRule: 'P1' | 'P2' | 'D1', trigger: FollowUpTrigger): boolean;
// exploitation_arrived on P2/D1 → true; deadline_passed_unverified → true; brought_forward_job_failed → true (release 2)
```

### C6. Windows applicability (W2; `apps/api/src/services/windowsApplicability.ts`)

```sql
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS component varchar(16) NOT NULL DEFAULT 'os';
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS kb_article varchar(24) NULL;
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS supersedes_kb varchar(24) NULL;
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS product_name text NULL;
CREATE UNIQUE INDEX IF NOT EXISTS os_vuln_windows_fact_uq ON os_vulnerabilities
  (platform, os_line, component, vulnerability_id, fixed_version) WHERE platform = 'windows';
```

```ts
export type WindowsFamily = 'client' | 'server';
export type WindowsComponent = 'os' | 'iis' | 'dotnet_fx';
export interface WindowsProductKey { family: WindowsFamily; buildMajor: number; arch: 'x64' | 'arm64' | 'x86' }
export function windowsOsLine(key: WindowsProductKey): string;          // 'server-20348-x64' (os_line)
export function parseMsrcWindowsProduct(name: string): { key: WindowsProductKey; component: WindowsComponent;
  dotnetVersion?: '3.5' | '4.8' | '4.8.1' } | null;                      // null = not a Windows product we match
export interface DeviceWindowsFacts { deviceId: string; osType: string; osVersion: string | null;
  osBuild: string | null; architecture: string | null; lastSeenAt: Date | null;
  iisInstalled: boolean | null; dotnetFx4Release: number | null; componentEvidenceVersion: number;
  componentEvidenceAt: Date | null; installedKbs: ReadonlySet<string>; patchScanAt: Date | null }
export function deviceWindowsProductKey(d: DeviceWindowsFacts): WindowsProductKey | null;
export interface WindowsOsFact { vulnerabilityId: string; cveId: string; osLine: string; component: WindowsComponent;
  fixedVersion: string; kb: string | null; supersedesKb: string | null; dotnetVersion?: string }
export type ApplicabilityState = 'affected' | 'fixed' | 'not_applicable' | 'unknown';
export type UnknownReason = 'no_build' | 'unparsed_build' | 'no_component_evidence' | 'agent_too_old' | 'no_patch_scan';
export interface Applicability { state: ApplicabilityState; reason?: UnknownReason; fact: WindowsOsFact; evidenceAt: Date | null }
export function windowsApplicability(device: DeviceWindowsFacts, fact: WindowsOsFact): Applicability;
```

Rules: `os` compares `osBuild` (`build.UBR`) with `fixedVersion`'s last two parts using
`versionCompare.isVulnerable` (reported, #2291); `iis` is `os` plus `iisInstalled === true`
(`false` → `not_applicable`; `null` or `componentEvidenceVersion = 0` → `unknown`); `dotnet_fx`
picks the product by `dotnetFx4Release` (S8) and is `fixed` only when `installedKbs` holds `kb` or a
KB that supersedes it. Freshness is decided by the caller (C11), not here.

### C7. Agent component evidence (W3a sends, W3b stores)

Go, `agent/internal/collectors/hardware.go` `HardwareInfo`, additions:

```go
IISInstalled           *bool   `json:"iisInstalled,omitempty"`           // nil = could not determine
DotnetFrameworkRelease *uint32 `json:"dotnetFrameworkRelease,omitempty"` // non-nil 0 = no 4.x installed
ComponentEvidence      int     `json:"componentEvidenceVersion,omitempty"` // 1 when the collector ran
```

Sources: IIS from `HKLM\SOFTWARE\Microsoft\InetStp\Components`, value `W3SVC` (1 = installed; key
absent = `false`); .NET from `HKLM\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full`, value
`Release` (key absent = `0`). Both opened with `QUERY_VALUE|WOW64_64KEY`; an access error leaves the
field `nil`. Neither source is checked against a lab capture yet (O5). Non-Windows builds send none of
the three.

API: `updateHardwareSchema` (`routes/agents/schemas.ts:1141`, verified) gains, tolerant like
`tpmAvailable`: `iisInstalled` (boolean or drop), `dotnetFrameworkRelease` (integer 0..2^31-1 or drop),
`componentEvidenceVersion` (integer 0..100 or drop). `device_hardware` gains `iis_installed boolean
NULL`, `dotnet_fx4_release integer NULL`, `component_evidence_version smallint NOT NULL DEFAULT 0`,
`component_evidence_at timestamptz NULL` (set when the report carries `componentEvidenceVersion ≥ 1`).

### C8. Correlation triggers (W4)

```ts
// queue 'vuln-maintenance', job name 'vuln-correlate-targeted'
export interface TargetedCorrelationJob { v: 1; reason: 'advisory_revision' | 'kev_flip' | 'device_evidence';
  cveIds: string[]; deviceIds?: string[]; revisionIds?: string[]; enqueuedAt: string }
export function targetedCorrelationJobId(job: TargetedCorrelationJob): string;  // 'vct:<reason>:<sha256(sorted ids)[0..16]>'
export async function enqueueTargetedCorrelation(job: TargetedCorrelationJob): Promise<void>;
export async function runTargetedCorrelation(job: TargetedCorrelationJob): Promise<TargetedCorrelationResult>;
export interface TargetedCorrelationResult { cveIds: string[]; orgsTouched: number; affected: number; unknown: number;
  fixed: number; notAssessedFeatureOff: number; durationMs: number }

// enrichExploitSignals (services/exploitFeeds.ts:316, verified) return type gains:
//   kevFlipped: string[]   — CVE ids whose known_exploited went false → true in this run (UPDATE … RETURNING)
```

Trigger 1: `recordAdvisoryRevisions` results with any `material` other than `[]`. Trigger 2:
`kevFlipped`. Trigger 3: the heartbeat's `osBuild` change for a Windows device (`routes/agents/heartbeat.ts`,
reported :1657-1662) and a hardware report whose component evidence differs from the stored row; both
enqueue `{ reason: 'device_evidence', cveIds: [], deviceIds: [id] }`, a Redis add with no query on the
hot path. The job resolves `cveIds: []` to the CVEs of open cases in the device's partner.
Every correlation pass for an org (daily or targeted) holds
`pg_advisory_xact_lock(hashtextextended('vuln-correlate-org:' || orgId, 0))`.

### C9. Case routes (W5d) and the device-list projection

Mounted at `/api/v1/remediation-cases`, `authMiddleware`, `requireScope('organization','partner','system')`.

| Route | Permission | Returns |
|---|---|---|
| `GET /` | `devices:read` | `RemediationCaseSummary[]`: cases with ≥ 1 visible plan; counts from visible orgs and sites only |
| `GET /:id` | `devices:read` | `RemediationCaseDetail`: header, summary, feed status (C3), source lag, time to first verified protection, affected denominator, unknowns, delivery failures, `customers: CustomerPlanSummary[]` for visible orgs |
| `GET /:id/plans/:orgId` | `devices:read` | `PlanView`: current revision, exclusions with owner, deadline, earliest window, gap, targets of allowed sites |
| `GET /:id/plans/:orgId/revisions/:rev/diff` | `devices:read` | `PlanDiff` against the previous revision |
| `GET /:id/events?orgId=&cursor=` | `devices:read` | events of visible orgs, "load more" |
| `POST /:id/acknowledge` | `devices:read` | records `case_acknowledged`; authorizes nothing |
| `POST /:id/plans/:orgId/disposition` | `devices:write` | `{ targetKeys, disposition, owner, followUpAt, reason, revision }`; 409 `STALE_PLAN_REVISION` |

An org-scoped token reads the case header through `readWithPartnerAxisVisibility`
(`db/partnerAxisRead.ts:55`, verified) only after it has read one of its own plans. A case with no
visible plan is 404, never 403. GETs never write. POSTs carry CSRF as every web mutation does, recheck
scope and revision, and need the session's fresh assurance where `requireMfa()` is used for patch
actions (W5d confirms which).

Projection `remediation` in `services/deviceListQuery/projections/remediation.ts` (beside
`patch.ts`, verified): args `{ caseId: uuid; orgId: uuid }`; args check reads the current plan under
the caller's RLS (404 otherwise); fields `state`, `fixes`, `cveIds`, `exclusionReason`, `nextOwner`,
`patchJobId`; filter field `remediation.inPlan` (boolean, `deviceReported: false`).

```ts
// packages/shared/src/types/remediationCase.ts
export type CaseButton = 'review_plans' | 'review_exposure' | 'track_progress';
export interface RemediationCaseSummary { id: string; title: string; titleCveId: string; rule: 'P1'|'P2'|'D1';
  state: 'assessment'|'open'|'resolved'; openedAt: string; organizations: number; matchedDevices: number;
  unknownDevices: number; staleInventoryDevices: number; notAssessedFeatureOff: number; button: CaseButton }
export interface CustomerPlanSummary { orgId: string; orgName: string; revision: number;
  counts: Record<TargetState, number>; deadlineAt: string | null; earliestWindowAt: string | null; gapHours: number | null }
```

### C10. Deliveries and the routing subject (W5c)

```ts
export type DeliveryStep = 'urgent_open' | 'urgent_exploitation' | 'urgent_deadline' | 'urgent_job_failed'
  | 'digest' | `escalation_${number}`;
// services/remediationCases/outbox.ts
export async function enqueueCaseDeliveries(tx, input: { caseId: string; partnerId: string; step: DeliveryStep;
  notBefore: Date }): Promise<number>;     // same transaction as the case transition
export async function claimDueDeliveries(limit: number): Promise<ClaimedDelivery[]>;  // FOR UPDATE SKIP LOCKED
export async function sendClaimedDelivery(d: ClaimedDelivery): Promise<'sent' | 'failed' | 'skipped_access' | 'skipped_optout' | 'skipped_empty'>;
export const CASE_AGGREGATION_WINDOW_MS: number;   // D4
```

- Email recipients: `resolvePartnerUsersWithPermission(partnerId, PERMISSIONS.DEVICES_READ, { orgId })`
  per affected org (`services/usersWithPermission.ts:154`, verified), plus org users through
  `resolveUsersWithPermissionForOrg` (:107, verified); re-resolved at send; counts per recipient from
  their own scope including `organization_users.site_ids`. `isOptedOut(userId, 'remediation_case_alerts')`.
- Channels: `resolveDelivery({ orgId, severity: 'critical', subject: 'remediation_case', siteId: null })`
  per affected org; partner-owned channels deduplicate across orgs and get partner counts.
- `RoutingRuleConditions` (`db/schema/alerts.ts:353`, verified) and `routingConditionsSchema`
  (`services/delivery/railContracts.ts:15`, verified) gain `subjects?: Array<'alert' | 'remediation_case'>`.
  Absent or empty matches both. `ResolveDeliveryInput` gains `subject?: 'alert' | 'remediation_case'`
  (default `'alert'`); a row naming subjects that exclude the input's subject never matches.
  `services/delivery/inheritedRails.ts` carries the key.
- Opt-out: `EMAIL_OPTOUT_TOPICS = ['connection_health_digest', 'remediation_case_alerts']`;
  `GET/PATCH /users/me/email-preferences` body `{ connectionHealthDigest?: boolean;
  remediationCaseAlerts?: boolean }`, strict, at least one key.
- Mail purpose `staff.remediation_case_alert` in `services/emailDomains/mailPurposes.ts` (reported).
- Email contents: title, counts, fixes and restart summary, one button to `/vulnerabilities/cases/<id>`.
  No device names, no token, no signed action URL.

### C11. Plan revision (W5b)

`TargetState` and `ExclusionReason` live in `packages/shared/src/types/remediationCase.ts` (W5a creates
the file, so W5d and W5e import them); the rest is API-side in `services/remediationCases/`.

```ts
export type TargetState = 'verified' | 'scheduled' | 'scheduled_late' | 'approved_no_job' | 'needs_approval'
  | 'needs_window' | 'held' | 'no_fix' | 'unknown' | 'excluded';
export type ExclusionReason = 'offline' | 'stale_inventory' | 'missing_evidence' | 'conflicting_sources'
  | 'unproven_package' | 'ring_rejected' | 'ring_deferred' | 'site_restricted' | 'feature_off' | 'device_moved';
export interface FrozenPlan { v: 1; caseId: string; orgId: string; revision: number; permittedSiteIds: string[];
  advisoryRevisionIds: string[]; deadlineAt: string | null; verification: 'build_and_kb';
  targets: Array<{ deviceId: string; siteId: string | null; fixKey: string; component: WindowsComponent;
    cveIds: string[]; state: TargetState; exclusion?: { reason: ExclusionReason; nextOwner: string | null };
    patch?: { patchId: string; source: 'microsoft'; externalId: string; requiresReboot: boolean | null };
    jobRef?: { patchJobId: string; scheduledAt: string | null; ringId: string | null };
    window?: { startsAt: string | null; unplannable: string | null } }> }
export function planDigest(frozen: FrozenPlan): string;   // computeArgumentDigest(canonicalizeArguments(frozen))
export async function buildPlanRevision(input: { caseId: string; orgId: string; cveIds: string[]; now: Date }):
  Promise<{ frozen: FrozenPlan; changed: boolean }>;      // changed = digest differs from the current revision
export async function evaluateCase(caseId: string, trigger: CaseTrigger, now: Date): Promise<CaseEvaluation>;
export type RemediationEventKind = 'source_transition' | 'match' | 'exclusion' | 'plan_revision' | 'case_opened'
  | 'case_state' | 'case_acknowledged' | 'disposition' | 'delivery_failed' | 'rescan_requested'
  // release 2:
  | 'plan_approved' | 'approval_denied' | 'bring_forward_queued' | 'command_receipt' | 'verification' | 'stop';
export async function appendRemediationEvent(tx, e: NewRemediationEvent): Promise<{ orgSeq: number }>;
// org_seq = max+1 under pg_advisory_xact_lock(hashtextextended('remediation-events:' || orgId, 0))
```

Freshness: OS facts use `devices.last_seen_at`; component facts use `component_evidence_at`; KB facts
use the newest `device_patches.last_checked_at`. A fact older than the device's resolved
`inventoryFreshnessHours` makes the target `unknown` with `stale_inventory`. The earliest window uses
`resolveNextMaintenanceWindows(deviceIds, orgId)` (`services/maintenanceWindowProjection.ts:332`,
verified) and `rebootUnplannableReason` (`services/aiAgents/patchEvidence.ts:913`, verified).

### C12. Release 2: exact-target job and plan intent (W6a, W6b)

```ts
// patch_jobs.patches (jsonb) — the variant; ring and named-patch jobs are unchanged
export interface ExactTargetPatches { exactTargets: { v: 1; planId: string; planRevision: number; planDigest: string;
  devices: Array<{ deviceId: string; patchIds: string[] }> } }   // 1..50 devices and 1..50 patchIds each (the manage_patches caps, reported); no duplicates
export const exactTargetsSchema: z.ZodType<ExactTargetPatches['exactTargets']>;   // services/patchJobExactTargets.ts
// targets.deviceIds must equal devices[].deviceId as a set, or the job is refused at claim.
// Per device: the approved set resolved through resolveApprovedPatchesForDevice(…, { patchIds })
// must EQUAL the device's patchIds and each record's (source, externalId) must equal the plan target's;
// otherwise skip with 'exact_target_mismatch'. Never install a subset or a superset.

// manage_patches install input additions (services/aiToolSchemasFleet.ts)
exactTargets?: Array<{ deviceId: string; patchIds: string[] }>;
remediationPlan?: { caseId: string; planId: string; revision: number; digest: string };
export const PATCH_DEVICE_INSTALL_LOCK = (deviceId: string) => `patch-device-install:${deviceId}`;
```

---

## Acceptance fixtures

- **Where:** `apps/api/src/services/__fixtures__/advisories/2026-12/` (beside `msrc-sample.json`,
  verified), with `manifest.json` and a `NOTICE` (as `cpe-dictionary.NOTICE`, verified).
- **What:** the December 2026 MSRC release document trimmed to CVE-2026-142748, CVE-2026-145705 and
  CVE-2026-105519 and the product ids they reference, in two states: after Patch Tuesday (December 8)
  and after the out-of-band IIS update (December 10); the KEV catalog entries for those CVEs in a
  "not listed" and "listed" state; CERT-EU 2026-024 v1.0 and v1.1 as the structured fields C1 keeps;
  one synthetic device inventory set (Windows Server 2022 with and without IIS, .NET 4.8 and 4.8.1, an
  old agent, a stale device). No customer data.
- **Format:** `manifest.json` = `[{ file, source, sourceUrl, retrievedAt, sha256OfOriginal, kind:
  'recorded' | 'derived', derivedFrom?, transform? }]`. A "before" state that the source no longer
  serves (MSRC, KEV and CERT serve only the current version) is **derived** from the recorded current
  copy by a documented transform (remove the out-of-band entries; drop the KEV `dateAdded` row).
- **Who:** W0. Tests read files only; `advisoryFixtures.test.ts` fails if any test file imports
  `fetch` beside a fixture path.

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | every slot: naming, replay on Postgres 16 and 18, drift, non-superuser replay |
| Test API | unit and route tests; `orgMerge.test.ts` (full run only); `migrationRlsScope.test.ts`; `scheduleRegistry.contract.test.ts`; `ensureAppRole.appendOnlyCoverage.test.ts`; `envInventory.test.ts`, `envReadComposeCoverage.test.ts` (new env vars); `parkedFanout.contract.test.ts` (new services reading `devices`); `no-direct-sqlstate` lint |
| Integration Tests | `rls-coverage` (own config), `tenantCascade`, `orgMergeRegistry`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, `orgLifecycleFoundations`, `deliveryResolution`, and this plan's `*.integration.test.ts`. These never fail in Test API. |
| Test Shared | `featureMaturity.test.ts` (pins hidden key count), new type and validator tests |
| Test Web | component tests; `localeParity`, `translationCoverage`; `no-silent-mutations.test.ts`; `no-new-device-tables.test.ts`; ui-coherence guards |
| Test Agent / Test Agent (race) | untagged Go tests (`go test ./...`; race on macOS) |
| Test Agent (Windows) | only tests named in its `-run` steps with a PASS-count assertion (reported `ci.yml` around :3420); W3a adds a step |
| Lint Agent | `go vet`, `scripts/check-windows-vet.sh`, golangci-lint |

Traps: a plain sibling-based PR outside a native stack gets **no CI** (`ci.yml` triggers on
`pull_request: branches: [main]`); every wave here targets `main`. `pnpm test` does not run RLS
coverage or integration suites. Never `pnpm --filter <pkg> test -- --run <path>`; use
`cd apps/api && npx vitest run <path>`. Integration: `pnpm test-stack up`, then
`cd apps/api && npx vitest run --config vitest.integration.config.ts <file>`; RLS coverage:
`DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; then
`pnpm test-stack down`.

---

## W0 — Recorded advisory fixtures and replay harness

**Files:** create `apps/api/src/services/__fixtures__/advisories/2026-12/` (fixtures, `manifest.json`,
`NOTICE`), `apps/api/src/services/advisories/fixtureReplay.ts`, `fixtureReplay.test.ts`,
`apps/api/src/services/advisories/advisoryFixtures.test.ts`.

### Task 1: Record and derive

- [ ] Fetch once (outside tests) the MSRC CVRF document for `2026-Dec`, the KEV catalog, and CERT-EU
  2026-024; trim to the three CVEs; write derived "before" states with their transforms (see
  Acceptance fixtures). Record sha256 of each original.
- [ ] Red, `advisoryFixtures.test.ts`: `every manifest entry exists and its file hash is stable`;
  `every derived entry names derivedFrom and transform`; `no test file under src fetches a URL that
  appears in the manifest` (source scan).
- [ ] Green; commit `test(api): recorded December 2026 advisory fixtures (#14109 W0)`.

### Task 2: Replay harness

- [ ] Red, `fixtureReplay.test.ts`: `loadReplaySteps('in_order')` yields the MSRC, KEV and CERT steps
  by source time; `'reverse'` and `'shuffled(seed)'` are deterministic for a seed.
- [ ] Implement `loadReplaySteps(order: 'in_order' | 'reverse' | { shuffledSeed: number }):
  ReplayStep[]` where `ReplayStep = { source: AdvisorySource; file: string; at: string }`. No DB.
- [ ] Commit.

### Execution split and parallelism (W0)

One agent, **Sonnet**, Tasks in order.

## W1a — Advisory revision store and MSRC claims

**Files:** migration slot W1a; create `packages/shared/src/types/advisoryClaims.ts`,
`apps/api/src/db/schema/advisoryRevisions.ts` (export from the
schema index), `services/advisories/{claims,record,msrcClaims,kevClaims}.ts` (+ tests),
`src/__tests__/integration/advisoryRevisions.integration.test.ts`; modify `services/msrcClient.ts`,
`services/exploitFeeds.ts`, `jobs/vulnerabilityJobs.ts`, `db/schema/vulnerabilityManagement.ts`,
`src/__tests__/integration/rls-coverage.integration.test.ts` (`INTENTIONAL_UNSCOPED`).

### Task 1: Table and schema (C1)

- [ ] Red: `test:rls-coverage` fails on an unclassified `advisory_revisions`.
- [ ] Migration per C1; Drizzle schema; `INTENTIONAL_UNSCOPED` entry with the same comment style as
  `vulnerabilities` (verified :109).
- [ ] Red, integration `advisoryRevisions.integration.test.ts`: `breeze_app in an org context reads
  zero rows and cannot insert (42501)`; `UPDATE raises`; `DELETE raises`; `the identity key rejects a
  duplicate content hash`.
- [ ] Green; `pnpm db:check-drift`; commit.

### Task 2: MSRC claims

`parseCvrf` (`services/msrcClient.ts:143`, line verified) today keeps only Type 2 remediations with a
`FixedBuild` and the first CVSS set (reported); it reads no `Threats` or `Notes`.

- [ ] Red, `msrcClaims.test.ts` on the W0 fixture: `CVE-2026-105519 after December 10 has exploited
  true`; `vendor severity comes from the Threat type 3 entry`; `a CVE with only a workaround is kept
  with remediations[].type 'workaround'`; `an ADV id with no CVE keeps advisoryId and empty cveIds`;
  `tags include the IIS tag text` (assert the fixture's literal); `a 10 MB description is capped and
  counted as a drop`; `unknown remediation types become 'other'`.
- [ ] Implement `parseMsrcClaims(doc: unknown, containerId: string): { claims: Array<{ advisoryId: string;
  revision: string; sourceRevisedAt: Date | null; claims: MsrcClaims }>; drops: number }` in
  `msrcClaims.ts`. `parseCvrf` keeps its output unchanged (its tests pass unedited).
- [ ] Commit.

### Task 3: Record revisions (C1 `recordAdvisoryRevisions`)

- [ ] Red, `record.test.ts` + integration: `the same claims twice insert once and return material []`;
  `a fixed build change returns ['fixed_build']`; `no-CVE → CVE returns ['new'] for the CVE`;
  `no-fix → fixed returns ['fixed_build']`; `withdrawn returns ['withdrawn']`; `a revision with an
  older sourceRevisedAt arriving later is stored and newestRevision ignores it`; `an ADV advisory that
  later names a CVE keeps its advisoryId and lists the ADV id in the CVE revision's aliases`.
- [ ] Implement `record.ts`. Material diff compares the claim fields C1 lists.
- [ ] Commit.

### Task 4: Direct sync writes revisions and vendor fields

- [ ] Red, `vulnerabilityJobs.test.ts`: `syncMsrcMonth records one revision per vulnerability and sets
  vendor_severity and vendor_exploited from the newest revision`; `a CVE with no vendor fix is upserted
  into vulnerabilities with patch_available false` (it was skipped before); parity: `applyMsrcClaims
  over the fixture writes the same software_products and software_vulnerabilities rows as today's
  parseCvrf path`.
- [ ] Split `syncMsrcMonth` (`jobs/vulnerabilityJobs.ts:660`, verified) into a fetch, `parseMsrcClaims`,
  and `applyMsrcClaims(containerId: string, revisions: Array<{ advisoryId; revision; sourceRevisedAt;
  claims: MsrcClaims }>, opts: { retrievedAt: Date; streamSeq?: number }): Promise<RecordedRevision[]>`,
  which W1d calls with mirror entries. Same for `syncNvd` (`:743`): `applyNvdRecords(records, cursor)`.
- [ ] Commit.

### Task 5: KEV entries kept

- [ ] Red, `exploitFeeds.test.ts`: `a KEV CVE missing from the catalog is stored as a kev revision`;
  `when the catalog later gains it, the next run sets known_exploited`; existing tests unchanged.
- [ ] Implement in `exploitFeeds.ts`: record `kev` revisions for every listed CVE (`kevClaims.ts`);
  the UPDATE still targets catalog rows only.
- [ ] Commit.

**Exit:** whole API unit suite; `test:rls-coverage`; `advisoryRevisions.integration.test.ts`.

### Execution split and parallelism (W1a)

- Task 1 first. Then PARALLEL GROUP A: Task 2 (`msrcClient.ts`, `msrcClaims.ts`), Task 5
  (`exploitFeeds.ts`, `kevClaims.ts`). Then Task 3 (`record.ts`), then Task 4 (`vulnerabilityJobs.ts`).
- **Opus:** Tasks 1, 3, 4. **Sonnet:** Tasks 2, 5 (parsers against fixtures).

## W1b — Hosted mirror intake

**Files:** migration slot W1b; create `apps/api/src/db/schema/advisoryStreamEntries.ts`,
`packages/shared/src/types/advisoryMirror.ts`, `services/advisoryMirror/{stream,pollMsrc,pollKev,pollCert,pollNvdEpss,config}.ts`
(+ tests), `jobs/advisoryMirrorIntake.ts` (+ test); modify `services/workerRegistry.ts`,
`jobs/workerReadinessManifest.ts`, `system/connections/registry.ts` (new outbound connections),
`system/connections/internalEnvVars.ts`, `config/validate.ts`, `.env.example`, `deploy/.env.example`,
both compose files, `rls-coverage.integration.test.ts`.

### Task 1: Stream table and writer (C2)

- [ ] Red: rls-coverage; `stream.test.ts`: `appendStreamEntries allocates contiguous seq`; integration
  `two concurrent writers produce 1..2n with no gap`; `a rolled-back batch leaves max(seq) unchanged`.
- [ ] Implement migration, schema, `appendStreamEntries(entries: Array<Omit<MirrorEntry, 'seq'>>, tx):
  Promise<number[]>`. Commit.

### Task 2: Pollers

- [ ] Red, per poller with injected fetch and W0 fixtures: MSRC `re-reads the current and previous
  month every pass and records only changed revisions`; `jitter is within the configured bound`;
  `a 5xx backs off and records the error on vulnerability_sources`; KEV `a removed entry changes
  nothing`; CERT `only configured advisory list URLs are fetched; a URL inside advisory text is never
  fetched`; NVD `uses NVD_API_KEY and the modified-date window`; EPSS `emits one epss_delta of changed
  scores only`.
- [ ] Implement with `safeFetchFollowingRedirects` (`services/urlSafety.ts`, reported :1490) and an
  `allowHost` predicate per source; cadences: MSRC 5 minutes, KEV and CERT 15 minutes, NVD incremental
  and daily reconcile, EPSS daily. Each poller calls `recordAdvisoryRevisions` and
  `appendStreamEntries` in one system transaction; the network fetch runs outside any DB context.
- [ ] Commit.

### Task 3: Job wiring and flags

- [ ] Red: `advisoryMirrorIntake.test.ts`: `does nothing unless isHosted() and
  ADVISORY_MIRROR_PUBLISH_ENABLED`; `scheduleRegistry.contract.test.ts` (sub-hourly ticks use `every:`,
  daily reconcile gets a daily-lane slot); env parity tests.
- [ ] Register workers and schedules; env vars `ADVISORY_MIRROR_PUBLISH_ENABLED`,
  `ADVISORY_MIRROR_CERT_FEEDS` (configured list), `NVD_API_KEY` (existing).
- [ ] Commit.

### Execution split and parallelism (W1b)

- Task 1, then PARALLEL GROUP A: `pollMsrc`, `pollKev`, `pollCert`, `pollNvdEpss` (four files), then
  Task 3. **Opus:** Tasks 1, 3, MSRC poller. **Sonnet:** KEV, CERT, NVD/EPSS pollers.

## W1c — Hosted mirror serving

**Files:** create `apps/api/src/services/advisoryMirror/{manifest,signing}.ts` (+ tests),
`apps/api/src/routes/advisoryMirrorPublic.ts` (+ test); modify `apps/api/src/index.ts` (mount when M1
holds), `middleware/globalRateLimit.ts` (`ISOLATED_BUCKETS`), env files and registries for
`ADVISORY_MIRROR_SIGNING_KEY`.

### Task 1: Manifest, pages and signature

- [ ] Red, `manifest.test.ts`: `pages hold a fixed entry count and their file name carries first/last
  seq and sha8`; `a full page's bytes never change`; `manifest bytes are deterministic for the same
  head`; `signing.test.ts`: `the signature verifies with parseEd25519PublicKeyList + verifyEd25519
  (#14129 C8 keys.ts) and fails after one flipped byte`; `a missing or malformed signing key refuses to
  build and alerts once`.
- [ ] Implement `buildMirrorManifest(headSeq): Promise<{ bytes: Buffer; etag: string }>`,
  `renderPage(firstSeq, lastSeq): Promise<Buffer>`, `signManifest(bytes): string`. Rebuild after each
  intake commit; cache the bytes in Redis keyed by head seq.
- [ ] Commit.

### Task 2: Public route

- [ ] Red, `advisoryMirrorPublic.test.ts`: every C2 row; `If-None-Match` equal → 304 with no body;
  `the route sets no cookie and reads no session`; `a path outside /v1/ is 404`; `the 121st request in
  a minute from one IP is 429` (M4b value); `not mounted when not hosted`.
- [ ] Implement per `routes/trustPagePublic.ts` (verified): no auth middleware, system reads via
  `runOutsideDbContext(() => withSystemDbAccessContext(fn))`, mount before auth routers.
- [ ] Commit.

### Execution split and parallelism (W1c)

Task 1 then Task 2. **Opus** for both (signing, unauthenticated surface).

## W1d — Self-hosted mirror consumer

**Files:** create (or take from #14137, D11) `apps/api/src/services/signedFeed/{keys,client}.ts`,
`db/schema/signedFeedCursors.ts` and migration slot W1d; create `services/advisoryMirror/consume.ts`,
`services/advisories/feedStatus.ts`, `jobs/advisoryMirrorSync.ts`,
`src/__tests__/integration/advisoryMirrorConsume.integration.test.ts`; modify `jobs/vulnerabilityJobs.ts`
(skip direct `msrc`, `nvd`, `kev_epss` when the mirror is configured), `routes/vulnerabilities.ts`
(`GET /feed-status`), `services/userNotifications.ts` callers, env files, registries.

### Task 1: Client extension (C3)

- [ ] Red, `client.test.ts`: the #14129 W5a Task 1 cases if built here; plus `a 304 returns up_to_date
  without fetching the signature`; `a 200 with a new ETag fetches and verifies`.
- [ ] Implement. Commit.

### Task 2: Apply entries

- [ ] Red, integration: `a valid batch records revisions, applies MSRC claims through applyMsrcClaims,
  EPSS through the existing update, and advances the cursor in one transaction`; `a bad signature
  applies nothing and sets status rejected`; `a schema-invalid entry applies nothing`; `a seq gap
  applies nothing`; `a 304 with the cursor behind the manifest is impossible: the client refetches
  without If-None-Match`; `re-applying is idempotent`; `applied revisions with material changes
  enqueue targeted correlation (C8 trigger 1)`.
- [ ] Implement `consume.ts`: fetch outside DB context, then one system transaction for apply and cursor.
- [ ] Commit.

### Task 3: Fallback and stale state

- [ ] Red: `with ADVISORY_MIRROR_URL empty, direct sync runs and feed status is mode direct,
  revisionAware false`; `with it set, the direct msrc/nvd/kev_epss jobs return skipped and SOFA still
  runs`; `past ADVISORY_FEED_STALE_AFTER_MS status is stale with staleSince = last success`;
  `crossing into stale notifies partner admins once, not per run`; `GET /vulnerabilities/feed-status is
  readable with devices:read and reveals no URL or key`.
- [ ] Implement `feedStatus.ts`, the route, the notification via `createNotification`
  (`services/userNotifications.ts:64`, reported) with a dedupe key per stale episode.
- [ ] Commit.

### Execution split and parallelism (W1d)

Task 1, then Task 2, then Task 3. **Opus** for all.

## W1e — Feed status banner (web)

**Files:** create `apps/web/src/components/vulnerabilities/AdvisoryFeedBanner.tsx` (+ test),
`apps/web/src/lib/api/advisoryFeed.ts`; modify `VulnerabilityFleetPage.tsx`, `locales/*/vulnerabilities.json` (8).

- [ ] Red, `AdvisoryFeedBanner.test.tsx` (mocked `fetchWithAuth`, C3 shape): `stale shows "Advisory
  feed stale since <time>" through the shared date formatter`; `direct mode shows "Revision-aware
  intake off"`; `fresh mirror shows nothing`; `a failed status read shows nothing and logs`.
- [ ] Implement; keys `vulnerabilities.feed.stale`, `vulnerabilities.feed.revisionAwareOff` in 8 locales.
- [ ] Commit. **Sonnet**, one agent.

## W2 — Windows OS applicability (#2291)

**Files:** migration slot W2; create `services/windowsApplicability.ts` (+ test),
`services/windowsOsFacts.ts` (+ test), `src/__tests__/integration/windowsOsCorrelation.integration.test.ts`;
modify `db/schema/vulnerabilityManagement.ts`, `services/vulnerabilityCorrelation.ts` (add
`correlateWindowsOsVulns`), `jobs/vulnerabilityJobs.ts` (one call in `applyMsrcClaims`, and the daily
`correlateEnabledOrgs` calls the new function after `correlateOsVulns`).

### Task 1: Product keys (C6)

- [ ] Red, `windowsApplicability.test.ts`: table of MSRC product names from the W0 fixture →
  `WindowsProductKey`/component (Server 2022, Server 2022 Server Core, Windows 11 24H2 x64 and ARM64,
  .NET Framework 4.8.1 on Server 2022, an unknown product → null); `deviceWindowsProductKey` from
  `osVersion` + `osBuild` (`'20348.2849'`) + `architecture`; `client and server builds that share a
  build major stay distinct`.
- [ ] Implement `parseMsrcWindowsProduct`, `deviceWindowsProductKey`, `windowsOsLine`. Commit.

### Task 2: Applicability

- [ ] Red: `UBR below fixed → affected`; `equal → fixed`; `osBuild null → unknown no_build`;
  `'20348' without UBR → unknown unparsed_build`; `iis with iisInstalled false → not_applicable`;
  `iis with componentEvidenceVersion 0 → unknown agent_too_old`; `dotnet_fx fixed when a superseding
  KB is installed`; `dotnet_fx with no patch scan → unknown no_patch_scan`.
- [ ] Implement `windowsApplicability`. Commit.

### Task 3: Facts from MSRC

- [ ] Red, `windowsOsFacts.test.ts` + integration: `applyMsrcClaims writes one os_vulnerabilities row
  per (os_line, component, CVE, fixed build)`; `re-applying writes nothing`; `supersedes_kb comes from
  the remediation's Supercedence`.
- [ ] Migration, schema; implement `upsertWindowsOsFacts(claims: MsrcClaims[], tx)`. Commit.

### Task 4: Correlation

- [ ] Red, integration: `a Server 2022 device below the fixed build gets an open OS-level
  device_vulnerabilities row (software_inventory_id NULL)`; `raising the build marks it patched`;
  `a device in a vulnerability-disabled org is not touched`; `unknown writes no row`.
- [ ] Implement `correlateWindowsOsVulns(orgId, opts?: { deviceIds?: string[]; cveIds?: string[] }):
  Promise<{ created: number; resolved: number; unknown: number }>`, reusing `upsertDeviceVulnerability`'s
  path. Hold the C8 org lock.
- [ ] Commit.

### Execution split and parallelism (W2)

PARALLEL GROUP A: Task 1 + 2 (`windowsApplicability.ts`, pure) and Task 3 (`windowsOsFacts.ts`,
migration). Then Task 4. **Opus:** Tasks 3, 4. **Sonnet:** Tasks 1, 2 (pure, table-driven).

## W3a — Agent: component evidence

Ships to customer machines: full rigor, `go test -race ./...`.

**Files:** create `agent/internal/collectors/component_evidence.go` (untagged decision logic +
`_test.go`), `component_evidence_windows.go`, `component_evidence_other.go`,
`component_evidence_windows_test.go`; modify `agent/internal/collectors/hardware.go` (`HardwareInfo`,
C7), `hardware_windows.go` (call it from `collectPlatformHardware`), `.github/workflows/ci.yml`
(`test-agent-windows` step with a PASS count).

### Task 1: Decision logic (untagged)

- [ ] Red, `component_evidence_test.go`: table over a fake `regRead` (the `oemupdates` pattern,
  reported `dell_schedule.go:108,150`): `W3SVC=1 → true`; `key absent → false`; `access denied → nil`;
  `Release=533320 → 533320`; `NDP\v4\Full absent → 0`; `Release of wrong type → nil`;
  `ComponentEvidence is 1 in every case`.
- [ ] Implement `componentEvidence(read regReader) (iis *bool, release *uint32)`. Commit.

### Task 2: Windows reader and wiring

- [ ] Red, `component_evidence_windows_test.go` (`//go:build windows`): `real registry read returns
  without error on the runner`; `HardwareInfo JSON of a host with no IIS has "iisInstalled":false`.
- [ ] Implement the registry reader (`QUERY_VALUE|WOW64_64KEY`), set the three fields in
  `collectPlatformHardware`; non-Windows stub sets none.
- [ ] Add a `test-agent-windows` step `-run '^TestWindowsComponentEvidence'` asserting the PASS count.
- [ ] `cd agent && go test -race ./internal/collectors/...`; `GOOS=windows go vet ./internal/collectors`;
  commit.

### Execution split and parallelism (W3a)

Tasks in order. **Opus.** Evidence reaches the server only after O5.

## W3b — API: component evidence ingest

**Files:** migration slot W3b; modify `routes/agents/schemas.ts` (`updateHardwareSchema`),
`services/inventoryChildSync.ts` (`writeHardwareReport`, verified :378), `db/schema/devices.ts`
(`deviceHardware`, verified :525), `services/tenantExportPolicyRegistry.ts` (`device_hardware`, four
columns `included`); create `src/__tests__/integration/deviceHardwareComponentEvidence.integration.test.ts`.

### Task 1: Columns and schema

- [ ] Red: `tenant-export-policy.integration.test.ts` fails on four unclassified columns.
- [ ] Migration (no row writes), Drizzle columns, export classification. Commit.

### Task 2: Ingest

- [ ] Red, `inventory.test.ts` and integration: `a report without the fields leaves
  component_evidence_version 0 and the columns NULL` (old agent); `iisInstalled false and release 0
  store false and 0`; `"iisInstalled": "yes"` is dropped, not 400; `componentEvidenceVersion 1 sets
  component_evidence_at`; `a later report without the fields keeps the stored values and timestamp`
  (no downgrade to unknown by omission); `an org-A device report cannot write an org-B row`.
- [ ] Implement. Expose `componentEvidenceChanged(prev, next): boolean` for W4's trigger. Commit.

### Execution split and parallelism (W3b)

Tasks in order. **Opus** (column on an org-cascade table).

## W4 — Event-driven targeted correlation

**Files:** create `services/targetedCorrelation.ts` (+ test), `scripts/advisory-replay-benchmark{,.lib,.lib.test}.ts`,
`src/__tests__/integration/targetedCorrelation.integration.test.ts`; modify `services/exploitFeeds.ts`
(`kevFlipped`), `jobs/vulnerabilityJobs.ts` (job name, worker dispatch, org lock in
`correlateEnabledOrgs`), `jobs/queueSchemas.ts`, `routes/agents/heartbeat.ts`, `routes/agents/inventory.ts`,
`services/advisories/record.ts` (enqueue on material change), `apps/api/package.json`
(`advisory-replay:benchmark`).

### Task 1: KEV flips

- [ ] Red, `exploitFeeds.test.ts`: `kevFlipped lists only CVEs that were false`; `a second identical
  run returns []`. Implement with `RETURNING`. Commit.

### Task 2: Job and coalescing (C8)

- [ ] Red, `targetedCorrelation.test.ts`: `the same CVE set enqueued twice while waiting yields one
  job`; `different sets yield two`; `the schema rejects an unknown reason`.
- [ ] Implement enqueue, job id, queue schema entry, worker dispatch. Commit.

### Task 3: Candidate selection and run

- [ ] Red, integration: `selects only Windows devices whose os_line matches a fact of the named CVEs`
  (no full-org scan: assert the statement filters on `os_type` and the line set);
  `devices in feature-off orgs are counted in notAssessedFeatureOff, not assessed`;
  `an old-agent IIS server is counted unknown, never fixed`; `the daily pass and a targeted run for the
  same org serialize` (second waits on the lock); `a targeted run with deviceIds only touches those`.
- [ ] Implement `runTargetedCorrelation` calling `correlateWindowsOsVulns` per org under
  `resolveAllVulnerabilityEnabledDevices` (`services/featureConfigResolver.ts:2317`, verified) filtered
  to candidates. The daily `vulnerability-correlate` stays in `scheduleRegistry.ts` unchanged.
- [ ] Commit.

### Task 4: Triggers

- [ ] Red: `recordAdvisoryRevisions with material changes enqueues once per batch`; `material [] enqueues
  nothing`; heartbeat route test `a changed osBuild on a Windows device enqueues device_evidence; an
  unchanged one does not; no DB read is added` (assert query count unchanged); inventory route test
  `changed component evidence enqueues; same evidence does not`.
- [ ] Implement. Commit.

### Task 5: Replay benchmark (code only)

- [ ] Red, `advisory-replay-benchmark.lib.test.ts`: `fixture distribution sums to 10,000 devices over
  300 orgs with the fixture's build mix`; `reports sourceLagMs and correlationMs as separate fields`.
- [ ] Implement; refuses to run without `ADVISORY_REPLAY_CONFIRM=1`; not in CI. Commit.

### Task 6: Release test hook

- [ ] Add `targetedCorrelation.latency.integration.test.ts` reading the pinned numbers from a
  constant `ADVISORY_LATENCY_BUDGET` that is `null` until O4; the test skips with a message while null.
  Commit.

**Exit:** whole API unit suite; `targetedCorrelation.integration.test.ts`.

### Execution split and parallelism (W4)

PARALLEL GROUP A: Task 1 (`exploitFeeds.ts`), Task 2 (`targetedCorrelation.ts` enqueue part,
`queueSchemas.ts`), Task 5 (`scripts/`). Then Task 3, then Task 4 (touches the route files), then Task 6.
**Opus:** Tasks 2, 3, 4. **Sonnet:** Tasks 1, 5, 6.

## W5a — Case foundations

**Files:** migration slot W5a; create `apps/api/src/db/schema/remediationCases.ts`,
`services/remediationCases/{pagingRule,events}.ts` (+ tests), `packages/shared/src/types/remediationCase.ts`,
`packages/shared/src/featureOwnership/remediation_cases.ts`,
`src/__tests__/integration/remediationCasesRls.integration.test.ts`; modify `services/tenantCascade.ts`,
`services/orgMergeRegistry.ts`, `services/tenantExportPolicyRegistry.ts`, `db/ensureAppRole.ts`,
`rls-coverage.integration.test.ts`, `services/configurationPolicy.ts`
(`vulnerabilityInlineSettingsSchema`, verified :222), `services/featureConfigResolver.ts`,
`packages/shared/src/{featureMaturity,featurePreviews}.ts`, `featureOwnership/index.ts`,
`jobs/retentionTarget.ts` users (two targets), `services/retentionMetrics.ts`, `jobs/scheduleRegistry.ts`.

### Task 1: Tables (C4)

- [ ] Red: rls-coverage (two `PARTNER_TENANT_TABLES` entries); integration
  `remediationCasesRls.integration.test.ts` as `breeze_app`: `partner A cannot read partner B's case`;
  `an org-A token cannot read org B's plan in the same partner`; `a plan whose org belongs to another
  partner than its case is rejected (23503)`; `a target whose org differs from its plan's is rejected`;
  `a breeze_app UPDATE or DELETE on remediation_events fails`; `a breeze_app insert into
  remediation_cases fails (system-only writes)`; `remediation_case_deliveries rejects a row with both
  user and channel (23514)`.
- [ ] Migration per C4; Drizzle schema. Commit.

### Task 2: Registrations

- [ ] Red: `tenantCascade.integration.test.ts`, `orgMergeRegistry.integration.test.ts`,
  `tenant-export-policy.integration.test.ts`, `orgLifecycleFoundations.integration.test.ts`,
  `ensureAppRole.appendOnlyCoverage.test.ts`, `orgMerge.test.ts` (full run).
- [ ] Register every row of the C4 table. `remediation_plans` merge `custom` (S5): supersede the
  loser's current plan, then repoint; test `merging two orgs that both hold a current plan in one case
  leaves one current plan`. Commit.

### Task 3: Rule table (C5)

- [ ] Red, `pagingRule.test.ts`: one case per row P1, P2, D1, N; `CERT CVSS 9.8 with no exploitation
  and one matched device is D1 (digest), never urgent`; `KEV with matched 0 and unknown 0 is N`;
  `vendorSeverity 'important' and cvss 8.1 with no exploitation is N`; `followUpIsUrgent` for each
  trigger and rule.
- [ ] Implement. Commit.

### Task 4: Events

- [ ] Red, integration: `appendRemediationEvent gives 1,2,3 per org under concurrency`; `two orgs
  have independent sequences`; `before/after are passed through redactSecrets (no value matching the
  secret patterns survives)` (use the repo's existing redaction helper; W5a names it after reading).
- [ ] Implement `events.ts`. Commit.

### Task 5: Settings fields and resolver (C7 of the spec's Settings table)

Home: Configuration policy → Vulnerability feature. Level: partner → org → site → group → device.
Resolver: `featureConfigResolver.ts` beside `resolveVulnerabilityEnabledForDevice`. Count before → after:
freshness 0 → 1, deadline 0 → 1 (rule 9; the W5f PR states it too).

- [ ] Red, `configurationPolicy.test.ts`: `accepts { enabled, inventoryFreshnessHours,
  remediationDeadlineDays }`; `rejects values outside the D4 bounds`; `still rejects unknown keys`;
  `featureConfigResolver.test.ts`: `resolveVulnerabilityRemediationSettings returns the closest
  assignment's values and the D4 defaults when absent`; `a device-level enabled:false link still
  supplies nothing`.
- [ ] Implement `resolveVulnerabilityRemediationSettings(deviceIds: string[]): Promise<Map<string,
  { inventoryFreshnessHours: number; remediationDeadlineDays: number }>>` (system context, batched).
- [ ] Commit.

### Task 6: Preview key and retention targets

- [ ] Red: `featureMaturity.test.ts` (key count +1); `retentionTarget` tests: `closed cases older than
  the D4 window are eligible; open ones never`; `events older than the org's
  audit_retention_policies.retention_days are eligible; orgs without a policy are skipped`
  (`jobs/aiTranscriptRetention.ts` precedent, reported).
- [ ] Add hidden key `remediation_cases` (labels, ownership file). Add two report-first targets
  (`REMEDIATION_CASE_RETENTION_ENFORCE`, `REMEDIATION_EVENTS_RETENTION_ENFORCE`, default `false`),
  daily-lane slots, metric names. Event deletes set `breeze.allow_audit_retention`. Commit.

**Exit:** whole API unit suite; `pnpm test-stack up`; rls-coverage and the five contract suites;
`remediationCasesRls.integration.test.ts`; `pnpm test-stack down`.

### Execution split and parallelism (W5a)

- Task 1 first. Then PARALLEL GROUP A: Task 2 (registries), Task 3 (`pagingRule.ts`), Task 5
  (`configurationPolicy.ts`, `featureConfigResolver.ts`). Then Task 4, then Task 6.
- **Opus:** Tasks 1, 2, 4, 5. **Sonnet:** Tasks 3 (pure table), 6 (registry plumbing).

## W5b — Case engine and read-only plan builder

**Files:** create `services/remediationCases/{engine,planBuilder,evaluate,rescans}.ts` (+ tests),
`jobs/remediationCaseEvaluate.ts` (+ test), `src/__tests__/integration/remediationCaseEngine.integration.test.ts`,
`src/__tests__/integration/remediationAcceptanceReplay.integration.test.ts`; modify
`services/targetedCorrelation.ts` (hand results to the engine), `services/workerRegistry.ts`,
`jobs/workerReadinessManifest.ts`.

### Task 1: Inputs per partner

- [ ] Red: `matched counts distinct devices, not device × fix`; `a server needing two fixes counts once
  and stays affected until both verify`; `unknown includes stale inventory past the device's
  freshness limit`; `devices of a partner without the preview are not evaluated`.
- [ ] Implement `collectPartnerExposure(partnerId, cveIds, now)` from `device_vulnerabilities`, the
  patch tables and C6; no second copy of live state. Commit.

### Task 2: Open, update, resolve

- [ ] Red, integration: P1 `opens one case, state open, enqueues urgent_open after the aggregation
  window`; P2 `opens in assessment, requests refresh_inventory for unknown devices once per device per
  case`, `becomes open and urgent when a device matches`; D1 `opens, digest only`; N `no row`;
  `a duplicate trigger updates last_evaluated_at and sends nothing`; `an exploitation flag on a D1
  case sends urgent_exploitation in the same thread`; `the case resolves only when every matched
  device is verified fresh or carries a disposition`; `a regression reopens the device with old and new
  evidence and distinguishes stale inventory`; `a stale feed never resolves a case`.
- [ ] Implement `evaluateCase` and the job; every transition writes its `remediation_events` row and,
  where C5 says, its outbox rows in the same transaction. Commit.

### Task 3: Plan builder (C11)

- [ ] Red, `planBuilder.test.ts`: one test per `TargetState`; `a job scheduled after the deadline is
  scheduled_late`; `approved with no job shows the earliest window and the gap`; `a rejected ring
  approval is held with approvedBy as owner` (D7); `deferred shows deferUntil`; `offline, conflicting
  sources and unproven package mappings are excluded with a reason and next owner`; `a site-limited
  revision lists permittedSiteIds`; `the same inputs give the same digest`; `a device move or delete
  produces a new revision`; `a withdrawn or superseded update rebuilds the affected plans`;
  `an installed update with a pending restart shows the restart, never a reinstall`; per-CVE
  attribution: `with two pending Microsoft updates, the plan names the KB that fixes the CVE (or one
  that supersedes it), never an unrelated update`.
- [ ] Implement `buildPlanRevision` reusing `resolveNextMaintenanceWindows`, `rebootUnplannableReason`
  and `resolveApprovedPatchesForDevice` (`services/patchEligibility.ts:464`, verified); no second
  window projector, chaser or dedupe key. The fix per CVE comes from the C6 fact's `kb` matched to
  `patches.externalId` (source `microsoft`), not from the newest-cumulative choice of
  `windowsOsUpdateCandidates` (`services/vulnerabilityRemediation.ts:375`, reported). Commit.

### Task 4: Keep the case current

- [ ] Red: `deadline passing with matched devices unverified sends urgent_deadline once`;
  `the plan shows the earliest deadline among its devices`; `a patch inventory report, an install
  result, a ring approval change or a maintenance window change for a device in an open plan
  re-evaluates its case once (coalesced) and sends only a digest update`.
- [ ] Implement a sweep in `jobs/remediationCaseEvaluate.ts` (sub-hourly `every:`) and enqueue-only
  hooks (no added query on the agent path) in `routes/agents/patches.ts` (`PUT /:id/patches`, verified
  :852), the install result handler (W5b locates it under `routes/agents/`; not checked) and
  `routes/patches/approvals.ts`. Commit.

### Task 6: Evidence summary, model-independent

- [ ] Red: `with the model unavailable the case opens, the alert sends, and the summary reads
  "Summary unavailable"`; `the summary prompt receives only stored claims and their sources, never
  device or customer data`; `the summary never changes rule, recipients or plan`.
- [ ] Add nullable `summary text`, `summary_generated_at timestamptz` to `remediation_cases` in the
  W5a migration (W5a carries the columns); generate after commit through the repo's existing one-shot
  model helper (W5b names it after reading `services/aiAgents/`; not checked). Commit.

### Task 5: Acceptance replay

- [ ] Red, `remediationAcceptanceReplay.integration.test.ts` over W0 steps in order, reverse and three
  seeds: `exactly one case and one case id`; `CVE-2026-142748 pages only once the fixtures show KEV or
  MSRC exploitation`; `CVE-2026-145705 never pages alone and joins the plan when the same Windows
  update fixes it`; `CVE-2026-105519 is P1 on IIS servers only and re-evaluates on the December 10
  revision`; `the Windows update and the .NET update are separate fixes planned before one restart`;
  `an old-agent server is unknown`; `no plan operation rotates keys`.
- [ ] Green. Commit.

### Execution split and parallelism (W5b)

Task 1, then PARALLEL GROUP A: Task 2 (`engine.ts`, `evaluate.ts`, job) and Task 3 (`planBuilder.ts`).
Then Task 4, then PARALLEL GROUP B: Task 5 (replay file) and Task 6 (summary). **Opus:** Tasks 1–5.
**Sonnet:** Task 6.

## W5c — Outbox and delivery

**Files:** migration slot W5c; create `services/remediationCases/{outbox,recipients,caseEmail}.ts`
(+ tests), `jobs/remediationCaseDeliveries.ts` (+ test),
`src/__tests__/integration/remediationCaseDelivery.integration.test.ts`; modify
`services/emailOptouts.ts`, `routes/users.ts` (email preferences), `db/schema/alerts.ts`
(`RoutingRuleConditions`), `services/delivery/{railContracts,resolveDelivery,inheritedRails}.ts`,
`services/emailDomains/mailPurposes.ts`, `__tests__/integration/deliveryResolution.integration.test.ts`.

### Task 1: Routing subject (C10)

- [ ] Red, `resolveDelivery.test.ts`: `a row with subjects [remediation_case] matches a case and never
  an alert`; `a row with no subjects matches both`; `a site-scoped row never matches a case` (S9);
  `railContracts rejects subjects ['other']`; `inheritedRails keeps subjects`; integration
  `deliveryResolution` agrees across dispatcher, route and AI tool.
- [ ] Implement. Commit.

### Task 2: Opt-out topic

- [ ] Red: migration replaces the CHECK; `users.test.ts`: `PATCH with only remediationCaseAlerts
  false opts out of that topic and leaves the digest`; `an empty body is 400`; `GET returns both`.
- [ ] Implement. Commit.

### Task 3: Recipients and counts

- [ ] Red, `recipients.test.ts` + integration: `partner users with devices:read on ≥ 1 affected org`;
  `a partner user with selected org access counts only those orgs`; `an org user with site_ids counts
  only those sites`; `a user who sees zero affected devices gets skipped_empty`; `an opted-out user gets
  skipped_optout`; `a partner channel gets partner counts once; an org channel gets that org's counts`.
- [ ] Implement. Commit.

### Task 4: Claim and send

- [ ] Red, integration: `two senders never send one row twice` (SKIP LOCKED); `a row whose recipient
  lost access at send is skipped_access`; `a provider failure records failed and error_class, shows on
  the case, and follows the winning routing row's escalation policy`; `an unacknowledged urgent
  message escalates per the policy's steps`; `rows wait for not_before (aggregation window) and never
  delay a patch job`; `the email body has no hostname, token or signed URL` (snapshot test on
  `caseEmail.ts`); `the digest groups D1 and P2 cases per recipient per day`.
- [ ] Implement; the send runs outside any transaction (`connectionHealth/digest.ts` pattern,
  reported). Commit.

### Execution split and parallelism (W5c)

PARALLEL GROUP A: Task 1 (`delivery/*`), Task 2 (`emailOptouts.ts`, `users.ts`, migration). Then
Task 3, then Task 4. **Opus:** Tasks 1, 3, 4. **Sonnet:** Task 2.

## W5d — Case read routes and the projection

**Files:** create `apps/api/src/routes/remediationCases.ts` (+ test),
`services/deviceListQuery/projections/remediation.ts` (+ test),
`src/__tests__/integration/remediationCaseRoutes.integration.test.ts`; modify `apps/api/src/index.ts`
(mount), `services/deviceListQuery/projections/index.ts`, `packages/shared/src/constants/errorCodes.ts`,
`apps/web/src/locales/*/errors.json` (8), `__tests__/parkedFanout.contract.test.ts` (classify).

### Task 1: Routes (C9)

- [ ] Red, `remediationCases.test.ts`: every C9 row; 401 without session; 403 without `devices:read`;
  `POST disposition with a stale revision is 409 STALE_PLAN_REVISION`; `a duplicate disposition POST
  is idempotent on operation id`; `a GET writes nothing` (link scanners: assert no insert/update
  through a spy on the DB layer); `the button is review_plans with a verified fix, review_exposure with
  none, track_progress when every eligible plan has a job`.
- [ ] Implement. Commit.

### Task 2: Scope

- [ ] Red, integration as `breeze_app`: `a partner user with selected org access sees only those
  customers and counts`; `an org user sees its plan and the case header, not other orgs'`;
  `a site-restricted user's plan view lists only allowed sites and its counts exclude others`;
  `a user with no visible plan gets 404`; `a recipient removed after the email gets 404 on open`;
  `same-partner cross-org write of a disposition is refused`.
- [ ] Implement. Commit.

### Task 3: Projection

- [ ] Red, `remediation.test.ts`: `args for a plan the caller cannot read are 404`;
  `remediation.inPlan narrows to the plan's devices`; `rows carry state and exclusion`.
- [ ] Implement; register. Commit.

### Execution split and parallelism (W5d)

Task 1, then PARALLEL GROUP A: Task 2 (route scope, integration file) and Task 3 (projection files).
**Opus** for all.

## W5e — Web: case record and MSP overview

Page type: **Record** for a case, **List** for the cases list (ui-coherence §1 rule 13).

**Files:** create `apps/web/src/pages/vulnerabilities/cases/index.astro`,
`pages/vulnerabilities/cases/[id].astro`, `components/remediationCases/{CasesList,CaseRecord,CustomerPlans,PlanDevices,CaseEvents,DispositionDialog}.tsx`
(+ tests), `lib/api/remediationCases.ts`, `locales/*/remediationCases.json` (8); modify
`components/layout/Sidebar.tsx` (entry under Vulnerabilities), `VulnerabilityFleetPage.tsx` (link).

- [ ] Red, component tests (mocked `fetchWithAuth`, C9 shapes): `the header button reads Review
  plans / Review exposure / Track progress per C9`; `expanding a customer writes #org=<id> and a reload
  restores it`; `PlanDevices mounts DeviceListView with include remediation and a locked
  remediation.inPlan preset` (no hand-drawn device rows; `no-new-device-tables.test.ts` stays green);
  `exclusions show reason and next owner`; `a late job is flagged`; `feed stale shows the W1e banner`;
  `five states: loading, empty (EmptyState), error with retry, no permission, organization required`;
  `the disposition dialog posts through runAction and a 409 shows the revision diff`;
  `acknowledge posts through runAction`.
- [ ] Implement with `PageHeader`, `OverflowTabs` (Overview, Customers, Events), `EntityLink` for
  organizations and devices, shared formatters.
- [ ] Locale keys in 8 locales; `localeParity`, `translationCoverage` green.
- [ ] PR carries the ui-coherence §6 statement. Commit.

### Execution split and parallelism (W5e)

PARALLEL GROUP A: `CasesList` + `index.astro`; `CaseRecord` + `CustomerPlans` + `CaseEvents`;
`PlanDevices`; `DispositionDialog`. Then locales. **Sonnet** for all, Opus reviewer.

## W5f — Web: settings surfaces

Settings rule 9 for the PR: home (Configuration policy → Vulnerability), level (policy assignment
chain), resolver (`resolveVulnerabilityRemediationSettings`), places configured 0 → 1 for each of the
two values; routing and opt-out are 1 → 1.

**Files:** modify `components/configurationPolicies/featureTabs/VulnerabilityTab.tsx`,
`components/alerts/delivery/RoutingRuleDrawer.tsx`, `components/settings/EmailNotificationSettings.tsx`
(+ their tests), `locales/*/{configurationPolicies,notificationChannels,settings}.json` (8; W5f
confirms the namespaces by reading the files).

- [ ] Red: `VulnerabilityTab saves inventoryFreshnessHours and remediationDeadlineDays and shows the
  inherited value and its source when blank` (settings rule 4); `RoutingRuleDrawer offers Subjects
  (Device alerts, Remediation cases) and explains that a site-scoped rule never catches a case`;
  `EmailNotificationSettings has a second toggle that PATCHes only remediationCaseAlerts`; all through
  `runAction`.
- [ ] Implement; locales ×8. Commit. **Sonnet**, one agent; the three files are disjoint and may run
  as a PARALLEL GROUP.

## W5g — Docs and release-1 verification

**Files:** modify `apps/docs/src/content/docs/features/vulnerability-management.mdx`,
`apps/docs/src/content/docs/features/patch-management.mdx`,
`apps/docs/src/content/docs/deploy/environment.mdx` (mirror env vars, D2 fallback, M5 placeholder
`https://advisories.example.com`).

- [ ] Docs per the `update-breeze-docs` skill: what pages someone (rule table), the case, the read-only
  plan, settings homes, the feed status, self-hosted mirror setup and switching it off.
- [ ] Verification beyond unit tests, recorded in the PR: (1) the Integration Tests run of every suite
  named in this plan; (2) a worktree stack walk (`worktree-stack` skill) with the W0 fixtures replayed
  into a seeded partner: case opens, email captured, Review plans opens the case, customer hash state,
  plan device list, disposition, acknowledge; (3) O4 numbers pinned into `ADVISORY_LATENCY_BUDGET`
  (W4 Task 6 now runs); (4) the lab VMs from O5 reporting evidence. Then `pnpm test-stack down` and the
  stack torn down.
- [ ] Commit. **Sonnet** for docs; the orchestrator runs the walk.

---

## W6a — Exact-target patch job variant (release 2)

**Files:** create `services/patchJobExactTargets.ts` (+ test),
`src/__tests__/integration/patchJobExactTargets.integration.test.ts`; modify `jobs/patchJobExecutor.ts`,
`services/installPatchesRevalidation.ts`.

`patchJobExecutor.ts` today narrows a job to `patches.patchIds` and skips the device when the list is
malformed (reported :1299-1310); a job is patch ids × device ids.

### Task 1: Variant and refusal

- [ ] Red, `patchJobExactTargets.test.ts`: `schema rejects empty devices, empty patchIds, duplicates,
  a device listed twice, more than 50 devices`; integration: `a device gets exactly its own patchIds`;
  `a second eligible, unrelated pending patch on the device never reaches the install_patches payload`
  (assert the dispatched payload); `a patch the ring no longer approves skips the device with
  exact_target_mismatch and installs nothing`; `a substituted externalId skips the device`;
  `targets.deviceIds not equal to exactTargets devices refuses the job at claim`; `ring jobs and
  named-patch jobs behave exactly as before` (existing executor tests pass unedited).
- [ ] Implement in `prepareDeviceExecution` (reported :1203); enqueue directly with `enqueuePatchJob`
  (reported :405) rather than waiting for the stale sweep. Commit.

### Task 2: Per-device install lock

- [ ] Red, integration: `a ring job and an exact-target job for one device dispatch one at a time; the
  second requeues with a delay while the first install_patches command is unfinished`; `two devices
  proceed in parallel`.
- [ ] Implement `PATCH_DEVICE_INSTALL_LOCK` in both job kinds (the `oem_update_run:` lock in
  `services/oemUpdates/dispatch.ts:219` is the pattern, verified). Commit.

### Task 3: Delivery recheck

- [ ] Red: `installPatchesRevalidation cancels an exact-target command whose plan revision is no longer
  current, whose device left the plan's sites, or whose card expired`.
- [ ] Implement. Commit.

### Execution split and parallelism (W6a)

Task 1, then PARALLEL GROUP A: Task 2 (lock), Task 3 (`installPatchesRevalidation.ts`). **Opus** for all.

## W6b — Plan approval and supervised dispatch (release 2)

**Files:** create `services/remediationCases/{approval,bringForward}.ts` (+ tests),
`src/__tests__/integration/remediationBringForward.integration.test.ts`; modify
`services/aiToolSchemasFleet.ts`, `services/aiToolsFleet.ts` (`install` handler), `services/aiAgents/`
finalizer path for `triggerKind: 'remediation_plan'`, `services/actionIntents/effectDigest.ts`
(`manage_patches:install` resolver covers `exactTargets`), `routes/remediationCases.ts`
(`POST /:id/plans/:orgId/bring-forward`), `services/remediationCases/engine.ts` (`urgent_job_failed`).

### Task 1: Authority (spec "Approval authority")

- [ ] Red, `approval.test.ts`: `a partner user with devices:execute may request any plan, including one
  needing a ring approval`; `an org-scoped user may request only when every patch already has a ring
  approval`; `a site-limited user may request only when every target is in their sites, else the
  response names the approver needed`; `a deferUntil in the future refuses` (S4).
- [ ] Implement `canBringForward(auth, plan): { ok: true } | { ok: false; reason; approverNeeded }`. Commit.

### Task 2: Cards (C12, S1, D10)

- [ ] Red, integration: `bring-forward on two customers creates one agent-originated card per org
  chunk of ≤ 50 devices whose argument digest covers remediationPlan.digest`; `the cards batch-decide
  across both customers in one ceremony` (`decideApprovalBatch`, verified :360); `a critical-tier card
  is refused from the batch`; `a four-eyes card is refused from the batch`; `a new plan revision
  invalidates outstanding cards`; `a lost race on one customer fails that customer alone`.
- [ ] Implement the deterministic finalizer path (no model call) and the route. Commit.

### Task 3: Before enqueue and before start

- [ ] Red: `live membership, permissions, approval card expiry and plan digest are checked at enqueue
  and again at delivery`; `a device moved to another org drops out and the plan rebuilds`; `partial
  package success records per-fix results and the device stays affected until both fixes verify`;
  `a restart deferral shows the pending restart`; `a failed job on a matched device sends
  urgent_job_failed in the case thread`; `authorization, event and outbox commit together before
  dispatch; if the event insert fails nothing dispatches`; `a stale advisory feed or expired evidence
  refuses bring-forward until the feed recovers`; `Stop works with the model and the event
  bus down`.
- [ ] Implement. Commit.

### Execution split and parallelism (W6b)

Task 1, then Task 2, then Task 3. **Opus** for all.

## W6c — Web: bring forward (release 2)

**Files:** modify `components/remediationCases/{CustomerPlans,CaseRecord}.tsx`; create
`components/remediationCases/{BringForwardDialog,RevisionDiff}.tsx` (+ tests); locales ×8.

- [ ] Red: `Bring forward shows only when canBringForward is ok, else names the approver`; `the dialog
  lists devices, fixes and restart impact and posts through runAction`; `the result links to the
  approvals inbox`; `a stale revision shows RevisionDiff before reapproval`.
- [ ] Implement; locales. Commit. **Sonnet**, one agent.

## W6d — Docs and release-2 verification

- [ ] Docs: bringing a fix forward, approval rules, cross-customer batch approval, what is never
  dispatched.
- [ ] Verification: Integration Tests; a worktree stack walk with two customers and the W0 fixtures,
  approving both cards in one batch; a lab VM receives exactly the reviewed fixes (assert the agent's
  received payload). **Sonnet** for docs.

---

## Deferred: increment 7 (canary, waves, post-install verification)

Not planned as waves. Blockers, all open on 2026-12-14 (verified with `gh`):

- **#4173** AI agents fleet fan-out, canary → widen (open, `status:idea`, needs its own advisor quorum).
- **#14012** Patch jobs do not stagger devices in an update window (open).
- **#5235** Ordering and dependency between maintenance windows (open, `track:spec`).

Build on Operator P4-1 and P4-3 (`docs/superpowers/plans/ai-mcp/2026-09-07-ai-operator-completion.md`)
and the patch agent. Service health checks after install belong here. Revisit when all three close.

## Dependency state found (2026-12-14, `gh`)

| Issue | State | Bearing on this plan |
|---|---|---|
| #2291 Windows OS-level CVE correlation | open (`track:plan`) | becomes W2 |
| #14110 MSRC never re-reads a passed month | open; a fixer is on it (slug `fix-14110`) | prerequisite of W1a |
| #4173, #14012, #5235 | open | increment 7 deferred |
| #11586 Retention windows | open, W01–W06 in progress, W00 runner closed | W5a uses `runRetentionTarget` report-first |
| #2484 Degraded sync reads as `ok` | open (`track:plan`) | W1d's `rejected` status is separate; not fixed here |
| #14129 Third-party patch outcomes | open feature, 0/10 waves; its plan is not on `main` yet | D11 (#14137), D3 (#14133) |

## Not verified by this plan

- MSRC `Threats` and `Notes` shapes, the IIS tag text, and the `Supercedence` field in the December
  document: confirm against the W0 fixture before W1a Task 2.
- Whether MSRC `FixedBuild` for .NET Framework entries is comparable to anything on the device (S8).
- The registry sources for IIS and .NET (C7) on Server Core and on hardened ACLs (O5).
- The `vuln-maintenance` worker's concurrency and whether the C8 org lock is enough under it (W4 Task 3
  proves it).
- The secret-redaction helper W5a Task 4 reuses, and which patch actions use `requireMfa()` (W5d).
- Stream size after backfill and a fresh instance's first pull (M6, O3).

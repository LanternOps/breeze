---
tracking_issue: LanternOps/breeze#14129
---

# Third-Party Patch Outcome Intelligence — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** For every winget update Breeze sends, record what the machine shows afterwards, put the
previous version back when the update removed the app, alert the tech, hold a version that is doing
damage, and share "this version is bad" across partners on an instance and across instances through a
signed feed.

**Architecture:** The agent reads a package's state before and after each install, classifies the
result into a fixed vocabulary and restores once when the app is gone. The API binds each reported
result to the command it sent, stores it in an org-scoped append-only table, keeps a current
"broken install" record per device and package, and raises one alert. A partner-axis hold table, read
through one SQL resolver, gates every path that can start an install. A system job turns outcomes
from several partners into instance advisories (in shadow first), and a generic signed-feed client
pulls advisories published from hosted data.

**Tech stack:** Go agent (`agent/`), Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS,
BullMQ, Zod validators in `packages/shared`, Astro + React islands, Vitest, Go `testing`, Playwright,
GitHub Actions (publisher).

**Spec:** `docs/superpowers/specs/vuln-patch/2026-12-14-third-party-patch-outcome-intelligence-design.md`
(approved 2026-12-14; owner decisions in its §18). § numbers below refer to it.

**Written against:** `origin/main` at `490a0807d0` (2026-12-14). Re-check every `path:line` before
editing; lines drift.

**Evidence labels.** **verified**: the plan author read the code at that revision. **reported**: a
read-only exploration pass cited `path:line` and the author did not re-read it. **not checked**: an
assumption the wave must confirm before relying on it. Every claim about existing code carries one.

**Steps written as "Red, implement, green"** mean three steps: run the task's new tests and see them
fail for the stated reason, implement, run them again and see them pass. Unless the task names a
command, use the CI map's command for that package on the task's own test files.

**Read before any wave:** `CLAUDE.md`, `docs/agents/testing.md`. Before a wave with a migration:
`docs/agents/tenancy-rls.md` and `apps/api/migrations/README.md`. Before a web wave:
`docs/agents/ui-coherence.md`, `apps/web/DESIGN.md`, `docs/agents/settings.md` (W3b).

## Where the code differs from what the spec assumed

Planning found these. Each is decided here; none changes what the spec promises a user.

| # | Spec says | Code says | Decision |
|---|---|---|---|
| P1 | Platform endpoints under `/platform/…` (§10) | Platform-admin routes are mounted at `/admin` behind `platformAdminMiddleware` (`routes/admin/index.ts:31`, reported). No `/platform` mount exists. | Use `/admin/patch-advisories/…`. |
| P2 | "Ed25519 signature over the canonical manifest" (§10.3) | The release-manifest verifier signs and verifies the **exact file bytes**; there is no canonical-JSON step (`services/releaseArtifactManifest.ts:617-638`, reported). | The feed signs raw `manifest.json` bytes, the same way. |
| P3 | Export by "platform admin with MFA, or a service token" (§10.1) | No admin route accepts a service token. The only token-gated router is `/internal/synthetic` (reported). | Two doors to one serializer: `GET /admin/patch-advisories/export` (admin + MFA) and `GET /internal/patch-advisories/export` (bearer `PATCH_ADVISORY_EXPORT_TOKEN`, absent when the env var is unset), copying the `/internal/synthetic` pattern. |
| P4 | Delivery "refreshes `heldVersions`" on a queued command (§8.4.4) | A delivery revalidation "must never write"; it can deliver, hold or cancel (`services/commandClaimEligibility.ts:311-326`, verified). The agent's context cannot see partner rows there. | A hold that names a version not already in the command's `heldVersions` **cancels** the command at delivery (`held_versions_changed`), read through a `SECURITY DEFINER` resolver. The list a device receives is therefore never stale. |
| P5 | The agent "settles the saved snapshot on its next start and reports the outcome then" (§6.2) | A restart makes the journal report the interrupted command failed before the first connect, and a command accepts one result (`agent/internal/heartbeat/command_journal.go:237`, verified). | The synthetic result carries `outcome: "unverified", interrupted: true` built from the snapshot. The server answers with `verify_packages`, and the agent settles the snapshot inside that command (classify, restore, report). |
| P6 | One handler ingests results from every transport (§7.2) | `install_patches` is missing from the HTTP result route's dispatch set (`routes/agents/commands.ts`, 0 matches, verified), and `handleInstallPatchesResult` returns at once when there is no `patchJobId` (`services/patchJobFinalizer.ts:876-881`, verified). | W2a adds the three command types to the HTTP dispatch set and ingests outcomes before the `patchJobId` check. |
| P7 | Hold enforcement in the evaluator covers installs (§8.4.1-2) | The device-tab install and CVE remediation check only manual approvals; neither runs the ring evaluator (`routes/devices/patches.ts:719-729`, `services/vulnerabilityRemediation.ts:426`, reported). | The hold check lives in the shared payload helper, which all three creators call. |
| P8 | `source` keys a hold (§8.1) | `patches.source` is `third_party` for winget; the provider is only visible as the `winget:` prefix of `external_id` (`services/thirdPartyEnrichment.ts:25`, verified). | New tables store the **provider** (`winget`) in `source`, never `third_party`. One helper derives it (contract C4). |
| P9 | A singleton `patch_advisory_feed_cursor` (§10.3) | §10.4 asks for one generic feed client. | One table `signed_feed_cursors`, one row per feed namespace. |
| P10 | `missing` is corroborated against the registry (§6.2) | `uninstallEntry` records no key name, and HKCU is not read (`agent/internal/patching/install_dates.go:66-70`, reported). | The before-read records matching uninstall keys. A package with **no** recorded key can end `unverified` but never `missing`. The lab gate measures how often that happens. |
| P11 | Outcome rows "aged out … default 180 days" (§7.1) | Every history-retention target ships report-only until its enforce flag is set (`jobs/historyRetention/patchAndPosture.ts:42-45`, reported). | Same convention: 180 days, `PATCH_INSTALL_OUTCOME_RETENTION_ENFORCE` default `false`. |
| P12 | New agent commands are an agent wave (§15) | `services/partnerTrust.test.ts:627` parses the Go handler files and fails when a command type is unclassified (reported). | W1 registers the two command types on the API side in the same PR as the Go constants. |

## Global Constraints

- **No AI in the detection, hold or advisory path** (§12). `manage_patches` actions and patch-agent
  evidence are not in this plan.
- **Only `missing` is damage** (§6.1). No hold, advisory or broken-install record is ever created from
  `unverified`, `other` or `unchanged`.
- **An old server changes nothing** (§15). Every new agent behaviour is behind
  `payload.outcomeVerification >= 1`. Without it the agent's install path is byte-for-byte today's.
- **winget, machine scope, only** (§6.7). Other providers keep the legacy path.
- **No device text in the new tables** (§7.1). Package id and version strings are validated
  (contract C4) before storage; raw winget output stays in `patch_job_results.output` and
  `device_commands.result`.
- **Counts are computed from outcome rows on demand.** No table stores a per-partner or instance-wide
  total (§7.2).
- **Counting uses only rows with `kind = 'install'` and `bound = true`.**
- **Tenancy.** `patch_install_outcomes`, `device_broken_installs`: shape 1. `patch_version_holds`:
  shape 3. `patch_advisories`, `signed_feed_cursors`: global, forced RLS, system-only writes, flagged
  here as `INTENTIONAL_UNSCOPED` additions per `docs/agents/tenancy-rls.md:33`. RLS ships in the
  migration that creates each table.
- **A tenant never sees a count, a bucket or another tenant's identity for an advisory** (§9, §11).
- **A hold only delays.** No code path installs or removes software because of a hold.
- **Thresholds, exactly** (§8.3, §9): own fleet 1 `missing` → 7 days; `missing` on ≥ 2 devices → 30
  days; version's-fault failures on ≥ 5 devices and ≥ 50% of that version's attempts in 7 days → 7
  days. Instance `removes_app`: ≥ 3 eligible partners in 14 days. Instance `fails_to_install`: ≥ 5
  eligible partners and ≥ 50 devices, with ≥ 30% of attempts failing in each of 3 partners. Advisories
  expire after 30 days.
- **Re-read timings** (§6.2): after a negative read, read again at +15 s and +60 s.
- **Web:** every mutation goes through `runAction`; device rows only through `DeviceListView`; a new
  `en` locale key is added to all 8 locales; Playwright selectors are `data-testid` only.
- **No internal hostnames, addresses or region names** in code, workflow files or docs. The publisher
  reads them from environment secrets.
- **Commit after each task.** Run tests through `scripts/dev/heavy -- <command>`.

## Review Focus

Inputs the spec implies but does not spell out. Each has a test in the task named.

1. **winget prints localized column headers.** The detector must return `unknown`, never `absent`
   (W1 Task 1, `TestReadPackageLocalizedHeadersIsUnknown`).
2. **The package is installed but winget cannot see it** (not correlated with the source). The
   before-read is not `present`; the install runs and the outcome is `unverified`, never `missing`
   (W1 Task 4, `TestInstallVerifiedNotPresentBeforeNeverMissing`).
3. **Two installs of one package on one device at once** (a ring job and a tech). Snapshots are keyed
   by command, the second does not overwrite the first, and one open broken-install record results
   (W1 Task 3 `TestSnapshotStoreKeysByCommand`; W2a Task 5 `opens one record for two missing rows`).
4. **A result that names a package the command did not, repeats one, or carries a 4 KB version
   string.** Those entries are dropped and the command still finalizes (W2a Task 3).
5. **A hold exists for version V but the server's last scan still shows V-1 as the offer.** The agent
   reads V and skips; an agent too old to check gets a visible skip for the whole package
   (W1 Task 4 `TestInstallVerifiedHeldVersionSkips`; W3a Task 5 `old agent is not sent a held package`).

## Waves

| Wave | What ships | Surface | Depends on |
|---|---|---|---|
| W1 | Agent: detector, snapshot, verified install, restore, `verify_packages`, `repair_package`; command types registered in the API | `agent/`, API lists | — |
| W2a | Record and alert, API: shared contract, two tables, ingestion, status rule, broken installs, alert, events, payload helper, repair routes, sweep | `packages/shared`, `apps/api` | W1 merged |
| W2b | Record and alert, web: device banner and actions, "Missing apps" list | `apps/web` | W2a |
| W3a | Holds, API: table, resolver, own-fleet auto-hold, enforcement at every point, ring switches, routes | `apps/api`, `packages/shared` | W2a |
| W3b | Holds, web: held-versions list, hold and release, ring switches, held state on the device | `apps/web` | W3a, W2b |
| W4a | Instance advisories in shadow, API: table, aggregator, eligibility, resolver, admin and tenant reads | `apps/api` | W3a |
| W4b | Instance advisories, web: platform review page, advisory rows for tenants | `apps/web` | W4a, W3b |
| W5a | Feed consumer: generic signed-feed client, cursor, sync job, status | `apps/api` | W4a |
| W5b | Feed publisher: export, serializer, publisher script and workflow, docs, release note | `apps/api`, `scripts/`, `.github/`, `apps/docs` | W5a, O5 |
| W6 | Chocolatey and Homebrew | `agent/` | W1 lab data; planned separately |

## Sequencing and gates

- **G1 (before W1 Task 1 is finished):** O1, the lab capture. The detector's parsers are written
  against captured output, not against memory of winget's format.
- **G2 (before any agent release that carries W1 is promoted to customers):** O2, the lab gate (§14).
- **G3 (after the first agent release carrying W1):** O3 sets `PATCH_OUTCOME_MIN_AGENT_VERSION`. Until
  then the server sends no `outcomeVerification` and nothing changes for any device.
- **G4 (before `PATCH_ADVISORY_AUTO_ACTIVATE=true` on any instance):** O4, threshold calibration.
- **G5 (before W5b's workflow can run):** O5, the feed signing key.
- W2a's migration must sort after the newest migration on `main` at merge time; W3a, W4a and W5a the
  same. See Migration slots.

## Operator steps (not fixer tasks)

| # | Step | Who | When |
|---|---|---|---|
| O1 | On a Windows lab VM, as SYSTEM, capture stdout, stderr and exit code of the read commands in W1 Task 1 for: a package with an upgrade offered, a current package, a package with an unknown installed version, a package that is not installed, an unreachable source, and a non-English display language. Commit them under `agent/internal/patching/testdata/winget_verify/`. | Orchestrator | G1 |
| O2 | Lab gate: reproduce a real uninstall-then-fail, see `missing`, a restore and the alert end to end; run the detector over at least ten common packages and record the `missing` and `unverified` rates, including how many had no uninstall key (P10). | Orchestrator | G2 |
| O3 | Set `PATCH_OUTCOME_MIN_AGENT_VERSION` to the first released agent version that contains W1 (one line, and the two placeholder checks in `patchOutcomes.test.ts`). This also lists the **Missing apps** tab of the Patches page again; add its paragraph back to `patch-management.mdx` (removed with the tab) in the same PR. | Orchestrator | G3 |
| O4 | Review real `candidate` advisories against the §9 thresholds, adjust `PATCH_ADVISORY_THRESHOLDS` if needed, then enable automatic activation per instance. | Todd | G4 |
| O5 | Generate the feed's Ed25519 key pair; add the private key and the export secrets to the signing environment; put the public key in `DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS`. | Todd | G5 |
| O6 | Release note for the release that carries W5a: a new hourly outbound GET, what it fetches, and how to switch it off. | Orchestrator | W5a release |

## Migration slots

Hand-written SQL, idempotent, no inner `BEGIN`/`COMMIT`. The newest migration on `main` at the
written-against revision is `2027-02-18-120000-device-group-review-settled-revision.sql` (reported).
**Each wave names its file at implementation time so it sorts after the newest file then on `main`**,
and renames before merge if another migration lands first.

| Wave | Slug | Contents |
|---|---|---|
| W2a | `patch-install-outcomes` | Both org tables, RLS, FKs, indexes; `alert_rules_builtin_anchor_uidx` recreated with the new source |
| W3a | `patch-version-holds` | Table, partner policies, own-partner SELECT branch, `breeze_patch_held_versions()`, two ring columns |
| W4a | `patch-advisories` | Table, policies, `CREATE OR REPLACE` of the resolver to include advisories |
| W5a | `signed-feed-cursors` | Table, system-only policy |

## Contracts between waves

### C1. Command payloads (server → agent)

`install_patches`, additions only:

```jsonc
{
  "outcomeVerification": 1,              // W2a: only when agentSupportsPatchOutcomes(device.agentVersion)
  "patches": [{
    "id": "<patch uuid>", "source": "third_party", "externalId": "winget:Zoom.Zoom", "title": "…",
    "packageId": "winget:Zoom.Zoom",     // unchanged: the caller's value, see below
    "expectedVersion": "6.4.1.1234",     // W2a: THIS device's reported version; omitted when it reported none
    "restoreOnMissing": true,            // W2a
    "heldVersions": ["6.4.1.1234"]       // W3a: omitted when empty
  }]
}
```

**Per-device identity (corrected 2026-12-19, PR #14576).** `packageId` is not a W2a addition. It is
whatever the creator already computed: the package id THIS device reported
(`device_patches.reported_package_id`, so `winget:Zoom.Zoom`, or null), or no key at all (the patch job
executor has never sent one). The payload helper never creates, rewrites or normalises `id`, `source`,
`externalId` or `packageId`. It must never send a value derived from the shared `patches` row, which
other tenants' devices write (`patchReportedIdentityPerTenant.integration.test.ts`). The agent resolves
the package from the install id it already builds from `externalId`; it needs no new `packageId`.
`expectedVersion` follows the same rule: only `device_patches.available_version` for this device,
never `patches.version` and never `EFFECTIVE_PATCH_VERSION_SQL` (which falls back to the shared row).

`repair_package`: `{ "outcomeVerification": 1, "provider": "winget", "packageId": "Zoom.Zoom",
"version": "6.3.9.1100" /* omitted = latest */, "heldVersions": [] }`.

`verify_packages`: `{ "outcomeVerification": 1, "packages": [{ "provider": "winget", "packageId": "Zoom.Zoom" }] }`,
1 to 50 packages.

### C2. Results (agent → server)

The top-level result object gains `"outcomeVerification": 1`. A per-patch entry of `install_patches`
keeps every key it has today and, for a verified ref, adds:

```jsonc
{ "provider": "winget",
  "outcome": "updated",                  // updated | unchanged | missing | other | unverified
  "fromVersion": "6.3.9.1100",           // installed version in the before-read, "" if unread
  "expectedVersion": "6.4.1.1234",       // echoed from the payload
  "actedVersion": "6.4.1.1234",          // the version pinned; "" when nothing was pinned or run
  "toVersion": "6.4.1.1234",             // installed version in the after-read
  "wingetCode": "0x00000000",            // last install or upgrade invocation, "0x%08X"; omitted if none ran
  "installerExitCode": 1603,             // omitted unless winget printed one
  "timedOut": false,
  "interrupted": true,                   // only in the synthetic result after a restart (P5)
  "restore": { "attempted": true, "version": "6.3.9.1100", "result": "restored",   // restored | failed
               "wingetCode": "0x00000000", "installerExitCode": 0 } }
```

New `skipReason` values: `version_held`, `version_unreadable`.

`verify_packages` entry: `{ provider, packageId, state: "present" | "absent" | "unknown",
installedVersion, availableVersion, settled?: { commandId, …the install fields above } }`.

`repair_package` entry: `{ provider, packageId, status, outcome: "updated" | "missing" | "unverified",
actedVersion, toVersion, wingetCode, installerExitCode, timedOut, skipReason? }`.

### C3. Outcome meaning by row kind

`outcome` uses one vocabulary. For `kind = 'install'` it means what §6.1 says. For the other kinds it
describes the state after the action:

| kind | `updated` | `unchanged` | `missing` | `unverified` |
|---|---|---|---|---|
| `restore` | the previous version is back | — | still absent | could not tell |
| `repair` | present after the repair | — | still absent | could not tell |
| `verify` | — | present | absent by every check | could not tell |

### C4. Provider key and validation (W2a, `packages/shared` + `apps/api`)

```ts
// packages/shared/src/types/patchOutcome.ts
export const PATCH_PROVIDERS = ['winget'] as const;
export type PatchProvider = (typeof PATCH_PROVIDERS)[number];
export const PATCH_OUTCOMES = ['updated', 'unchanged', 'missing', 'other', 'unverified'] as const;
export const PATCH_OUTCOME_KINDS = ['install', 'restore', 'repair', 'verify'] as const;
export const HOLD_REASON_CODES = ['removes_app', 'fails_to_install', 'manual'] as const;
export type PatchOutcome = (typeof PATCH_OUTCOMES)[number];
export type PatchOutcomeKind = (typeof PATCH_OUTCOME_KINDS)[number];
export type HoldReasonCode = (typeof HOLD_REASON_CODES)[number];
export type OutcomeFailureClass = (typeof OUTCOME_FAILURE_CLASSES)[number];   // declared below
export const OUTCOME_FAILURE_CLASSES = ['installer_failed', 'hash_mismatch', 'download_failed',
  'no_applicable_installer', 'disk_full', 'network', 'app_in_use', 'pending_reboot',
  'blocked_by_policy', 'timed_out', 'unknown'] as const;
export const VERSION_FAULT_FAILURE_CLASSES = ['installer_failed', 'hash_mismatch', 'download_failed',
  'no_applicable_installer'] as const;
export const PATCH_OUTCOME_MIN_AGENT_VERSION = '999.0.0';   // O3 sets the real release
export function agentSupportsPatchOutcomes(agentVersion: string | null | undefined): boolean;

// packages/shared/src/validators/patchOutcome.ts
export const providerPackageIdSchema: z.ZodString;  // /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/
export const providerVersionSchema: z.ZodString;    // /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
export const installOutcomeEntrySchema, verifyResultEntrySchema, repairResultEntrySchema;

// apps/api/src/services/patchOutcomes/providerKey.ts
export type ProviderKey = { provider: PatchProvider; packageId: string };
export function patchProviderKey(row: { source: string; externalId: string | null }): ProviderKey | null;
export function providerKeyString(key: ProviderKey): string;   // `${provider}:${packageId.toLowerCase()}`
```

`patchProviderKey` returns a key only when `externalId` starts with `winget:` and the remainder passes
`providerPackageIdSchema`. In the install payload it only classifies a ref as a verifiable winget
package; nothing derived from it is written into the payload (see C1, per-device identity). The
outcome, broken-install and hold tables do store the derived key. `agentSupportsPatchOutcomes` copies `agentSupportsOemUpdates`
(`packages/shared/src/utils/oemUpdates.ts:19`, verified): fail closed on empty, `dev` or unparseable.

### C5. Tables (W2a)

`patch_install_outcomes` (append-only): `id uuid pk`, `org_id uuid not null → organizations on delete
cascade`, `device_id uuid not null`, `kind text`, `command_id uuid not null`,
`reported_by_command_id uuid not null`, `patch_job_id uuid null`, `patch_id uuid null`, `source text`,
`package_id text`, `from_version text null`, `expected_version text null`, `acted_version text null`,
`to_version text null`, `outcome text`, `bound boolean not null`, `failure_class text null`,
`winget_code text null`, `installer_exit_code integer null`, `timed_out boolean not null default
false`, `interrupted boolean not null default false`, `reboot_pending boolean not null default false`
(the entry's `rebootRequired`), `agent_version text null`, `os_build text null`,
`arch text null`, `created_at timestamptz not null default now()`.

- CHECKs: `kind`, `outcome`, `source` and `failure_class` each in its C4 list.
- `UNIQUE (id, org_id)`; `UNIQUE (reported_by_command_id, source, package_id, kind)`.
- Indexes: `(org_id, source, package_id, acted_version, created_at)`; `(device_id, source, package_id, created_at desc)`.
- `command_id` is the install the row describes; `reported_by_command_id` is the command whose result
  carried it. They differ only for a row settled by `verify_packages` (P5).
- **Device move:** history stays with the source org. Add to `INTENTIONALLY_NO_ORG_ID` in
  `routes/devices/moveOrg.coverage.test.ts` and to the comment block in `routes/devices/core.ts`,
  the way `fix_outcomes` is (`moveOrg.coverage.test.ts:68-72`, verified). Mirror `fix_outcomes`'
  `device_id` foreign key (not checked: read its migration first).

`device_broken_installs`: `id uuid pk`, `org_id`, `device_id`, `source`, `package_id`, `status text`
(`open | restored | recovered | dismissed`), `from_version text null`, `failed_version text null`,
`opened_outcome_id uuid not null`, `restore_result text null` (`restored | failed | not_attempted`),
`alert_id uuid null`, `alert_deferred_until timestamptz null`, `last_verified_at timestamptz null`,
`next_verify_at timestamptz null`, `opened_at timestamptz not null default now()`, `closed_at`,
`closed_by uuid null`.

- Partial unique index on `(device_id, source, package_id) WHERE status = 'open'`.
- Composite FK `(opened_outcome_id, org_id) → patch_install_outcomes (id, org_id)`,
  `DEFERRABLE INITIALLY IMMEDIATE`. This is what justifies deleting the row on a device move
  (`moveOrg.coverage.test.ts:406-413`, verified): add to `CORE_DEVICE_ORG_MOVE_DELETE_TABLES`.
- Composite FK `(device_id, org_id) → devices (id, org_id) ON DELETE CASCADE`, deferrability per the
  move-delete rule in `docs/agents/tenancy-rls.md`.

### C6. Server functions later waves call

```ts
// W2a  apps/api/src/services/patchOutcomes/installPayload.ts
export type InstallPatchRefInput = { patchId: string; source: string; externalId: string | null;
  title: string | null; category?: string | null;
  packageId?: string | null;        // THIS device's reported id, passed through untouched (null included)
  expectedVersion: string | null }; // THIS device's reported version only; never the shared row's
export type InstallPayloadDecision =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; refused: Array<{ patchId: string; reason: 'held_version' | 'agent_too_old_for_held_package';
        packageId: string; version: string | null; expiresAt: string | null }> };
export async function buildInstallPatchesPayload(input: {
  orgId: string; agentVersion: string | null; refs: InstallPatchRefInput[];
  base: Record<string, unknown>;                 // patchJobId, restorePoint, evaluationRingId …
  restoreOnMissing?: boolean;                    // default true
  followAutomaticHolds?: boolean;                // default true (W3a reads it)
  confirmedHeld?: Array<{ patchId: string; version: string }>;   // W3a
}): Promise<InstallPayloadDecision>;

// W3a  apps/api/src/services/patchHolds/resolver.ts
export type HeldVersion = { provider: PatchProvider; packageId: string; version: string;
  origin: 'partner_auto' | 'partner_manual' | 'advisory'; reasonCode: HoldReasonCode;
  expiresAt: Date | null };
export async function loadHeldVersions(orgId: string, keys: readonly ProviderKey[],
  opts?: { includeAutomatic?: boolean }): Promise<Map<string, HeldVersion[]>>;   // key = providerKeyString
export function findHeld(index: Map<string, HeldVersion[]>, key: ProviderKey, version: string | null): HeldVersion | null;
```

`loadHeldVersions` is a thin call to the SQL function (C7). Version match is exact after trimming,
case-insensitive.

### C7. `breeze_patch_held_versions` (W3a creates, W4a replaces)

```sql
public.breeze_patch_held_versions(p_org_id uuid, p_source text, p_package_ids text[], p_include_automatic boolean)
  RETURNS TABLE (package_id text, version text, origin text, reason_code text, expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
```

Returns nothing unless `public.breeze_has_org_access(p_org_id)` or the scope is system. A version is
returned when the org's partner has a row with `state = 'held'` and `expires_at IS NULL OR expires_at >
now()` (origin `auto` only when `p_include_automatic`), or (W4a) an `active`, unexpired advisory names
it and `p_include_automatic`; and in both cases the partner has **no** row for it with
`state = 'released'`. It is `SECURITY DEFINER` because the delivery revalidation runs in the agent's
org context, which cannot read partner rows (P4).

### C8. Feed (W5a consumes, W5b produces)

- `GET {base}/manifest.json` and `GET {base}/manifest.json.ed25519` (base64 of a 64-byte signature
  over the manifest's exact bytes).
- Manifest: `{ "schemaVersion": 1, "feed": "patch-advisories", "baseSeq": 1, "headSeq": 412,
  "generatedAt": "…", "pages": [{ "file": "entries-000001-<sha8>.json", "firstSeq": 1, "lastSeq": 200,
  "sha256": "…", "size": 12345 }] }`.
- A page is a JSON array of entries (§10.2), each with a unique `seq`, ascending.
- `baseSeq` is the lowest sequence still served. A consumer whose cursor is below `baseSeq - 1` starts
  at `baseSeq`.
- Default location (author's call, §17): assets of the release tagged `patch-advisory-feed` in the
  public repository, so no new host is involved.

## CI map

| Change | Job that catches it | Local command |
|---|---|---|
| Go agent (untagged) | `test-agent`, `test-agent-race` | `cd agent && go test ./internal/patching ./internal/heartbeat ./internal/privilege -count=1` |
| Windows-tagged registry code | `test-agent-windows`, only for names matching its `-run` pattern (`.github/workflows/ci.yml:2910`, reported) | `cd agent && GOOS=windows go vet ./internal/patching ./internal/heartbeat` |
| API unit | `test-api` | `pnpm --filter @breeze/api test --run <path>` |
| RLS coverage | `integration-test` | `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage` |
| Org cascade, export policy, install boundary | `integration-test` only | `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>` |
| Command-type completeness | `test-api` (`commandOfflinePolicy.test.ts`, `partnerTrust.test.ts`) | as API unit |
| Web unit | `test-web` | `pnpm --filter @breeze/web test --run <path>` |
| Playwright | e2e job (not checked whether it blocks PRs) | per `docs/agents/testing.md` |

Never `pnpm --filter <pkg> test -- --run <path>`. `pnpm test` does not run the integration suites.

---

## W1 — Agent: verified outcomes

All new Go files are untagged unless stated, so they test on Linux CI with a scripted runner
(`scriptedWingetRunner`, `agent/internal/patching/winget_system_test.go:263`, reported).

### Task 1: Read one package's state

**Files:** Create `agent/internal/patching/winget_verify.go`, `winget_verify_test.go`,
`testdata/winget_verify/*` (from O1).

**Interfaces — produces:**

```go
type PackageState string
const ( PackagePresent PackageState = "present"; PackageAbsent PackageState = "absent"; PackageUnknown PackageState = "unknown" )
type PackageRead struct {
	State            PackageState
	Name             string // winget's Name cell
	InstalledVersion string // "" when unread
	AvailableVersion string // "" when winget offers no upgrade
	WingetCode       string // "0x%08X" of the read
}
func systemReadPackageArgs(id string) []string
func (p *SystemWingetProvider) ReadPackage(id string) PackageRead
```

Arguments, confirmed by O1 (winget v1.29.380 as SYSTEM, 2026-12-19): `list --exact --id <id>
--source winget --accept-source-agreements --disable-interactivity`. No `--scope`: with and without
`--scope machine` stdout and exit code were byte-identical for every captured state (all test packages
were machine scope, so this says nothing about user-scope installs). Timeout `systemWingetScanTimeout`.

What the capture showed (fixtures under `agent/internal/patching/testdata/winget_verify/`):
- "No installed package found" exits `0x8A150014`. An id the source does not know gives the same exit
  code and the same bytes on `list`. Both are `absent`.
- With an upgrade offered the header is `Name Id Version Available`. For a current package the
  Available column is **absent**, not empty (`Name Id Version`). Output is UTF-8 without BOM, CRLF, no
  spinner bytes; stderr was empty in every capture.
- A warning line can precede the header (`Failed in attempting to update the source: winget`).
- With the source unreachable winget answers from its cached index with exit 0. Only with the index
  removed does it exit `0x8A15000F`.
- With only Firefox ESR installed, `list --exact --id Mozilla.Firefox` exits 0 with one row whose Id
  cell is exactly `Mozilla.Firefox` (Name `Mozilla Firefox ESR (x64 en-US)`): winget itself correlated
  the installed app with the queried package, and the Id cell cannot reveal it.
- The same release reads `24.09` from the EXE installer and `24.09.00.0` from the MSI one.
- Localized output was not obtainable: with SYSTEM's UI language set to German, winget's output stayed
  English byte for byte. No package with an `Unknown` / `< x` installed version was available.

Rules:
- `absent` only when the exit code is `0x8A150014` (named constant, copied from the capture).
- Exit 0 and exactly one row whose Id cell equals `id` case-insensitively → `present`. The reader
  reports what winget correlates and does not try to out-guess it (the ESR case above is `present`).
  This cannot produce a false `missing`: the before-read records the Name cell, registry corroboration
  matches Uninstall keys on that same Name, and `missing` still needs that key gone plus three negative
  reads. Outcomes therefore describe the app winget associates with the id, the same association the
  install path already acts on.
- Anything else → `unknown`: runner error, any other exit code (`0x8A15000F` included), no table, a
  header that does not parse (localized), no row, more than one row, a row whose Id cell is a
  different, longer or truncated id.
- Skip leading non-table lines: the header is the line directly above the dash separator.
- Version strings are kept exactly as winget printed them (`Unknown` and `< x` included); nothing is
  normalised.
- Reuse `findColumnBoundaries`. The Id is located in the row itself and the Version/Available offsets
  shifted by the same amount, so a non-ASCII Name cell does not break the read. Do not change
  `IsInstalled`.

- [x] **Step 1:** `TestReadPackage*` from the O1 fixtures: `…UpgradeOffered`, `…UpgradeOfferedMSIVersionStringKept`,
  `…Current` (no Available column), `…NotInstalled`, `…NotInstalledUnsignedExitCode`,
  `…UnknownIDIsAbsent`, `…LeadingWarningLineSkipped`, `…NotInstalledFromCacheIsAbsent`, `…SourceError`
  (`0x8A15000F`), `…RunnerError`, `TestReadPackageMiscorrelatedRowIsPresent` (the ESR capture, with a
  comment saying why), and `TestSystemReadPackageArgsMatchCapture`. From hand-written fixtures labelled
  synthetic: `…DifferentIDRowIsUnknown`, `…LocalizedHeadersIsUnknown`
  (`synthetic-localized-headers.stdout.txt`), `…UnknownVersionIsPresent`, `…LessThanVersionIsPresent`.
- [x] **Step 2:** Run `go test ./internal/patching -run TestReadPackage -count=1`; expect FAIL (undefined).
- [x] **Step 3:** Implement.
- [x] **Step 4:** Re-run; expect PASS.
- [x] **Step 5:** Commit.

### Task 2: Registry corroboration

**Files:** Modify `agent/internal/patching/install_dates.go` (`uninstallEntry`),
`uninstall_entries_windows.go`. Create `agent/internal/patching/registry_refs.go`,
`registry_refs_test.go`, `uninstall_entries_windows_test.go` (`//go:build windows`). Modify
`.github/workflows/ci.yml` (the `-run` pattern of the Windows patching step).

**Interfaces — produces:**

```go
// uninstallEntry gains: KeyName string; View string  ("64" | "32")
type RegistryRef struct { View, KeyName, DisplayName string }
func matchUninstallEntries(displayName string) ([]RegistryRef, error) // DisplayName equal, case-insensitive, trimmed
func registryRefsGone(refs []RegistryRef) (bool, error)              // true only if no recorded key and no same-name entry remains
```

Both go through the existing `readUninstallEntries` seam (`install_dates.go:74`, reported). A read
error is returned, never treated as "gone".

- [ ] **Step 1:** Tests with the seam swapped: match by name in both views; `registryRefsGone` false
  when the key is still there; false when the key is gone but an entry with the same DisplayName
  exists under a new key; true when neither; error propagates. Windows test
  `TestUninstallEntriesRecordKeyName`: every entry from the real registry has a non-empty `KeyName`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement; add `TestUninstallEntriesRecordKeyName` to the Windows job's pattern.
- [ ] **Step 4:** `go test ./internal/patching -run 'RegistryRef|UninstallInstallDate' -count=1` and
  `GOOS=windows go vet ./internal/patching`; expect PASS and no vet errors.
- [ ] **Step 5:** Commit.

### Task 3: Saved snapshot

**Files:** Create `agent/internal/patching/outcome_snapshot.go`, `outcome_snapshot_test.go`.

**Interfaces — produces:**

```go
type OutcomeSnapshot struct {
	CommandID, Provider, PackageID string
	PatchRef         map[string]string // id, source, externalId, title
	Before           PackageRead
	Registry         []RegistryRef
	ExpectedVersion  string
	ActedVersion     string
	RestoreOnMissing bool
	Phase            string // "before" | "installing"
	SavedAt          time.Time
}
type SnapshotStore interface {
	Save(OutcomeSnapshot) error
	ListByCommand(commandID string) ([]OutcomeSnapshot, error)
	ListByPackage(provider, packageID string) ([]OutcomeSnapshot, error) // newest first
	Delete(commandID, provider, packageID string) error
	Prune(olderThan time.Duration) error
}
func NewFileSnapshotStore(dir string) *FileSnapshotStore
```

One file per command and package under `dir`, written atomically, directory `0700`, file `0600`.
The heartbeat passes `filepath.Join(config.GetDataDir(), "patch-outcomes")` (`config.go:1368`,
reported). `Prune(30 * 24 * time.Hour)` runs at agent start. A corrupt file is skipped and removed.

- [ ] **Step 1:** Tests: round trip; `TestSnapshotStoreKeysByCommand` (two commands, same package, both
  kept); delete removes one; prune removes only old; a corrupt file does not fail a list.
- [ ] **Step 2-4:** Red, implement, green (`go test ./internal/patching -run Snapshot -count=1`).
- [ ] **Step 5:** Commit.

### Task 4: Verified install

**Files:** Create `agent/internal/patching/winget_outcome.go`, `winget_outcome_test.go`. Modify
`types.go` (interface, skip reasons), `winget_system.go` (pinned argument builders, `sleep` and
`snapshots` fields), `manager.go:131-133`.

**Interfaces — consumes:** Tasks 1-3. **Produces:**

```go
const ( OutcomeUpdated = "updated"; OutcomeUnchanged = "unchanged"; OutcomeMissing = "missing"
        OutcomeOther = "other"; OutcomeUnverified = "unverified" )
const ( SkipReasonVersionHeld = "version_held"; SkipReasonVersionUnreadable = "version_unreadable" )
type VerifiedInstallRequest struct {
	CommandID, PackageID, ExpectedVersion string
	HeldVersions     []string
	RestoreOnMissing bool
	PatchRef         map[string]string
	BeforeInstall    func() // restore-point hook; called once, only if an install is about to run
}
type RestoreReport struct { Attempted bool; Version, Result, WingetCode string; InstallerExitCode *int }
type VerifiedInstallResult struct {
	InstallResult     // Skipped, SkipReason, RebootRequired, Message
	Err               error
	Outcome, FromVersion, ExpectedVersion, ActedVersion, ToVersion, WingetCode string
	InstallerExitCode *int
	TimedOut          bool
	Restore           *RestoreReport
}
type VerifiedInstaller interface { InstallVerified(VerifiedInstallRequest) VerifiedInstallResult }
func classifyOutcome(before, after PackageRead, registryRecorded, registryGone bool) string
func (p *SystemWingetProvider) SetSnapshotStore(s SnapshotStore) // nil = keep nothing on disk
func (p *SystemWingetProvider) InstallVerified(req VerifiedInstallRequest) VerifiedInstallResult
```

`InstallVerified` never returns a bare error: the structured fields survive every path (§6.3).

Sequence:
1. `before := ReadPackage(id)`; if present, `refs := matchUninstallEntries(before.Name)`. Save the
   snapshot (`Phase: "before"`). A save error is logged and the install continues.
2. Offered version is `before.AvailableVersion`. If it is in `HeldVersions` (trimmed, case-insensitive)
   → skip `version_held`. If it is empty and `HeldVersions` is non-empty → skip `version_unreadable`.
   Both skips: no hook, no install, outcome `unverified`, snapshot deleted.
3. Call `BeforeInstall`. Save `Phase: "installing"` with `ActedVersion`.
4. If the offered version is known, install pinned: today's `systemInstallArgs` plus `--version <v>`,
   and on `0x8A15002B` the unscoped `upgrade` plus `--version <v>`. If it is empty (and nothing is
   held), run today's unpinned sequence with `ActedVersion = ""`.
5. Whatever happened, including a runner error or a timeout, read after. If the read is `absent`, read
   again after 15 s and again after 60 s (through `p.sleep`, so tests do not wait).
6. Classify (below). Record `WingetCode`, `InstallerExitCode` (parsed from winget's "exit code" line
   when present), `TimedOut` (not checked: read `winget_runner.go:20-45` for how a timeout surfaces).
7. Restore (Task 5), then delete the snapshot. **Exception:** when winget reported a reboot is needed
   and the outcome is `unverified` or `unchanged`, keep the snapshot. The installer may finish, or
   fail, only after the reboot; the server's sweep sends `verify_packages` once the reboot has
   happened and the snapshot is settled then (§6.2 last rule).

`classifyOutcome`, in order:

| Condition | Outcome |
|---|---|
| `before.State != present` | `unverified` |
| `after.State == unknown` | `unverified` |
| `after.State == absent` and `registryRecorded` and `registryGone` | `missing` |
| `after.State == absent` otherwise | `unverified` |
| present after, `before.AvailableVersion != ""` and `after.AvailableVersion != before.AvailableVersion` | `updated` |
| present after, `before.InstalledVersion != ""`, equal to `after.InstalledVersion`, and `after.AvailableVersion == before.AvailableVersion != ""` | `unchanged` |
| present after, anything else | `other` |

`registryRecorded` is `len(refs) > 0`. A registry read error counts as not gone. No version string from
the registry is ever compared with one from winget (§6.1).

`manager.go`: on a provider error, return the provider's `InstallResult` with ids normalised instead
of an empty one.

- [ ] **Step 1:** Table test `TestClassifyOutcome` with one row per line of the table above, plus
  scripted-runner tests: `TestInstallVerifiedUpdated`; `…Unchanged` (install exits non-zero, same
  state after); `…MissingAfterThreeNegativesAndRegistryGone`; `…EarlyReturnIsNotMissing` (first
  after-read absent, second present → not `missing`, and `sleep` called with 15 s);
  `…DetectorErrorIsUnverified`; `…TimeoutStillReadsAfter`; `…NoRegistryKeyNeverMissing` (P10);
  `…NotPresentBeforeNeverMissing`; `…HeldVersionSkips` (argv log shows no `install`, hook not
  called); `…UnreadableOfferWithHoldSkips`; `…PinsVersionOnInstallAndRetry` (both argvs contain
  `--version 6.4.1.1234`); `…NoOfferNoHoldRunsLegacyArgs` (argv equals today's exactly);
  `…KeepsSnapshotWhenRebootPendingAndUnchanged`; `…DeletesSnapshotWhenUpdated`;
  `TestManagerKeepsProviderResultOnError`.
- [ ] **Step 2:** `go test ./internal/patching -run 'ClassifyOutcome|InstallVerified|ManagerKeeps' -count=1`; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run, then `go test ./internal/patching -count=1`; expect PASS with no existing test changed.
- [ ] **Step 5:** Commit.

### Task 5: Restore, repair and settle

**Files:** Modify `winget_outcome.go`, `winget_outcome_test.go`.

**Interfaces — produces:**

```go
func (p *SystemWingetProvider) SettleSnapshot(snap OutcomeSnapshot) VerifiedInstallResult
func (p *SystemWingetProvider) RepairPackage(id, version string, held []string) VerifiedInstallResult
func (p *SystemWingetProvider) Snapshots() SnapshotStore
// types.go — what the heartbeat asserts the winget provider to for Task 7
type PackageVerifier interface {
	ReadPackage(id string) PackageRead
	SettleSnapshot(OutcomeSnapshot) VerifiedInstallResult
	RepairPackage(id, version string, held []string) VerifiedInstallResult
	Snapshots() SnapshotStore
}
```

- **Restore:** when the outcome is `missing`, `RestoreOnMissing` is true and `before.InstalledVersion`
  is non-empty, run `InstallExact(id, before.InstalledVersion)` (`winget_system.go:363`, reported)
  exactly once, then `ReadPackage`. `Result` is `restored` only when that read is `present`. The
  outcome stays `missing`. The version that just failed is never retried.
- **`SettleSnapshot`:** steps 5-7 of Task 4 against a saved snapshot, with `snap.Before` and
  `snap.Registry` as the before-read. Used after a restart.
- **`RepairPackage`:** hold check as in Task 4 step 2 (for "latest", against a fresh read's offered
  version), then `InstallExact` of the named version, or a pinned install of the offered version, then
  one read. Outcome per C3.

- [ ] **Step 1:** Tests: `TestRestoreRunsOnceAndReportsRestored`; `TestRestoreFailureKeepsMissing`
  (restore install exits 1603 → `Result: "failed"`, `InstallerExitCode: 1603`, exactly one restore
  argv); `TestRestoreNotAttemptedWithoutFlag`; `TestRestoreNotAttemptedWithoutBeforeVersion`;
  `TestSettleSnapshotClassifiesFromSavedBefore`; `TestRepairPackageNamedVersion`;
  `TestRepairPackageLatestHeldSkips`.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 6: Wire into the install command

**Files:** Modify `agent/internal/heartbeat/heartbeat.go` (`patchCommandRef` `:8505`,
`patchRefsFromPayload` `:8701`, `executePatchInstall` `:8528`, all reported),
`agent/internal/heartbeat/handlers_patch.go` (`init`), `agent/internal/heartbeat/winget_register_windows.go`
(pass the snapshot store), `heartbeat_patch_test.go`.

- `patchCommandRef` gains `ExpectedVersion string`, `HeldVersions []string`, `RestoreOnMissing bool`,
  read from the C1 keys.
- In `executePatchInstall`, a ref takes the verified path only when `rollback` is false,
  `payload["outcomeVerification"]` is a number ≥ 1, the resolved install id has the `winget:` prefix,
  and the provider implements `VerifiedInstaller`. Otherwise the code path is untouched.
- The verified path passes the existing per-ref `before` hook as `BeforeInstall`, so a held skip takes
  no restore point.
- Result entry: existing keys with `status` from winget's word (`failed` when `Err != nil`, `skipped`
  when `Skipped`, else `installed`) plus the C2 fields. The top-level summary gains
  `outcomeVerification: 1` when the payload had it. Counters keep their meaning.
- `interruptedResultBodies[tools.CmdInstallPatches] = patchInterruptedResultBody`
  (`command_journal.go:28`, verified): for a command id with saved snapshots it returns a C2 summary
  with one entry per snapshot (`status: "failed"`, `outcome: "unverified"`, `interrupted: true`,
  `fromVersion`, `actedVersion`); with none it returns `("", false)`. It runs no winget command and
  deletes nothing. The body function has no `*Heartbeat`, so the store it reads is a package-level
  variable set once where the winget provider is registered.

- [ ] **Step 1:** Tests in `heartbeat_patch_test.go` with a fake `VerifiedInstaller`:
  `TestExecutePatchInstallLegacyPathWithoutFlag` (provider's `InstallVerified` call count is 0 and the
  result JSON equals a golden of today's output); `…VerifiedPathAddsOutcomeFields`;
  `…HeldSkipIsNotAFailure` (`skippedCount == 1`, `failedCount == 0`);
  `…VerifiedHeldSkipTakesNoCheckpoint`; `…RollbackNeverVerifies`;
  `TestPatchInterruptedResultBodyFromSnapshots`; `…WithoutSnapshotsIsLegacy`.
- [ ] **Step 2:** `go test ./internal/heartbeat -run 'TestExecutePatch|TestPatchInterrupted' -count=1`; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run plus `go test ./internal/heartbeat -run 'TestInstallPatches|TestRollbackPatches' -count=1`; expect PASS.
- [ ] **Step 5:** Commit.

### Task 7: `verify_packages` and `repair_package`, registered on both sides (P12)

**Files (agent):** Modify `agent/internal/remote/tools/types.go` (constants
`CmdVerifyPackages = "verify_packages"`, `CmdRepairPackage = "repair_package"`),
`agent/internal/heartbeat/handlers_patch.go`, `handlers_test.go` (`allCommandTypes` `:15`),
`agent/internal/privilege/check.go:7` and `check_test.go`. Create `handlers_patch_verify_test.go`.

**Files (API, registration only):** Modify `apps/api/src/services/commandTypes.ts` (`VERIFY_PACKAGES`,
`REPAIR_PACKAGE`), `services/commandOfflinePolicy.ts`, `services/partnerTrust.ts`,
`services/commandQueue.ts` (`AUDITED_COMMANDS` `:483`: both),
`services/commandTimeouts.ts`.

Placement: classify each command by what its handler can do, not by its name. `repair_package`
goes wherever `install_patches` is in each list. `verify_packages` can settle a saved snapshot, and
settling can run a restore install as SYSTEM, so it is **not** a read-only lifecycle command: in
`partnerTrust.ts` it goes with `install_patches` (trust-gated, never on the lifecycle list), in
`AUDITED_COMMANDS` it is listed too, and it takes the timeout tier of `install_patches`. Only in the
offline policy does it follow `patch_scan`. The test adds a case: a partner whose trust state denies
`install_patches` is also denied `verify_packages` and `repair_package`. A verify the sweep sends
for such a partner is refused like any other; the install's outcome then stays `unverified`.

**Interfaces — produces:**

```go
func handleVerifyPackages(h *Heartbeat, cmd Command) tools.CommandResult
func handleRepairPackage(h *Heartbeat, cmd Command) tools.CommandResult
```

`handleVerifyPackages`: for each package (reject more than 50, or an id failing `validWingetPkgID`),
if the store has a snapshot for it, call `SettleSnapshot` on the newest, delete it, and report it under
`settled` with its `commandId`; older snapshots for the same package are deleted. Always also report
the current `ReadPackage` as `state` / `installedVersion` / `availableVersion`.

- [ ] **Step 1:** Tests: `TestVerifyPackagesPlainRead`; `TestVerifyPackagesSettlesSnapshotAndDeletesIt`;
  `TestVerifyPackagesRejectsTooMany`; `TestRepairPackageHandlerReportsOutcome`; the existing
  `TestHandlerRegistryCompleteness` and privilege tests with the new constants listed.
- [ ] **Step 2:** `go test ./internal/heartbeat ./internal/privilege -run 'Verify|Repair|HandlerRegistry|RequiresElevation' -count=1`; expect FAIL.
- [ ] **Step 3:** Implement agent and API registration.
- [ ] **Step 4:** Re-run the Go tests; then `pnpm --filter @breeze/api test --run src/services/commandOfflinePolicy.test.ts`
  and `… --run src/services/partnerTrust.test.ts`; expect PASS (check the reported file count is 1 each).
- [ ] **Step 5:** Commit.

### Execution split (W1)

Tasks 1 → 2 → 3 → 4 → 5 → 6 → 7 in order; each consumes the one before. One PR.

---

## W2a — Record and alert (API)

### Task 1: Shared contract (C4)

**Files:** Create `packages/shared/src/types/patchOutcome.ts`, `validators/patchOutcome.ts`,
`utils/patchOutcomes.ts` and their tests; export from the package indexes. Create
`apps/api/src/services/patchOutcomes/providerKey.ts`, `providerKey.test.ts`.

- [ ] **Step 1:** Tests: `providerPackageIdSchema` accepts `Zoom.Zoom`, `7zip.7zip`,
  `Microsoft.VisualStudioCode`; rejects `""`, a 129-character id, `a b`, `../x`, `Zoom.Zoom;rm`.
  `providerVersionSchema` accepts `6.4.1.1234`, `24.09`, `1.2.3-beta+4`; rejects 65 characters and
  whitespace. `agentSupportsPatchOutcomes`: `null`, `''`, `'dev'`, `'0.132.1'` → false while the
  constant is `999.0.0`. `patchProviderKey({source:'third_party', externalId:'winget:Zoom.Zoom'})` →
  `{provider:'winget', packageId:'Zoom.Zoom'}`; `externalId: 'KB5031234'`, `null`, `'winget:'`,
  `'winget:bad id'` → `null`. `installOutcomeEntrySchema` rejects an unknown `outcome`.
- [ ] **Step 2-4:** Red, implement, green (`pnpm --filter @breeze/shared test --run src/validators/patchOutcome.test.ts`).
- [ ] **Step 5:** Commit.

### Task 2: Tables and registrations (C5)

**Files:** Create the `patch-install-outcomes` migration and
`apps/api/src/db/schema/patchOutcomes.ts` (export from `db/schema/index.ts`). Modify
`services/tenantCascade.ts` (`CORE_ORG_CASCADE_DELETE_ORDER` `:263`), `services/orgMergeRegistry.ts`
(`REPOINT_TABLES` `:867`), `services/tenantExportPolicyRegistry.ts` (`:51`),
`services/deviceCascadeTables.ts` (`:138`, child `device_broken_installs` before
`patch_install_outcomes`), `services/deviceInstallBoundary/classification.ts` (`:106`),
`routes/devices/core.ts` and `routes/devices/moveOrg.coverage.test.ts` (per C5). All reported.

Decisions:
- RLS: copy the four `breeze_org_isolation_*` policies and grants from
  `migrations/2027-02-03-110000-device-volume-history.sql` (reported).
- Install boundary: outcomes are `history(...)`; broken installs are `handled('install_state', 'a
  reinstalled OS starts with no broken-install records')`.
- Export: every column of both tables is `included` (no jsonb, no free text).
- The same migration recreates `alert_rules_builtin_anchor_uidx` adding source `'patch-outcome'`,
  copying `migrations/2027-01-22-210100-builtin-alert-rule-management-posture.sql` (reported).

- [ ] **Step 1:** Create `apps/api/src/__tests__/integration/patchOutcomesRls.integration.test.ts`:
  org A cannot select, insert, update or delete org B's rows in either table; an insert with a
  `device_id` from another org is rejected; a second `open` row for the same device and package
  violates the partial unique index; two rows with the same `(reported_by_command_id, source,
  package_id, kind)` conflict.
- [ ] **Step 2:** `pnpm test-stack up`, run that file with the integration config; expect FAIL (relation missing).
- [ ] **Step 3:** Write the migration, schema and registrations. `pnpm db:migrate && pnpm db:check-drift`.
- [ ] **Step 4:** Run, each expecting PASS: the new file; `test:rls-coverage`;
  `tenantCascade.integration.test.ts`; `tenant-export-policy.integration.test.ts`;
  `installBoundaryContract.integration.test.ts`; `orgMergeRegistry.integration.test.ts`; and unit
  `src/routes/devices/cascadeDelete.test.ts`, `src/routes/devices/moveOrg.coverage.test.ts`,
  `src/services/orgMerge.test.ts`, `builtInAlertRuleUniqueness.integration.test.ts`.
- [ ] **Step 5:** `pnpm test-stack down`. Commit.

### Task 3: Ingestion and binding

**Files:** Create `apps/api/src/services/patchOutcomes/binding.ts`, `ingest.ts`, their tests, and
`apps/api/src/__tests__/integration/patchOutcomeIngest.integration.test.ts`. Modify
`services/patchFailureClass.ts` (add `classifyOutcomeFailure`).

**Interfaces — produces:**

```ts
export async function boundPackagesForCommand(command: { type: string; payload: unknown },
  executor: PatchFinalizerExecutor): Promise<Set<string>>;          // providerKeyString values
export type StoredOutcome = { id: string; kind: PatchOutcomeKind; key: ProviderKey; outcome: PatchOutcome;
  bound: boolean; actedVersion: string | null; fromVersion: string | null; failureClass: OutcomeFailureClass | null;
  commandId: string; patchId: string | null; interrupted: boolean; restore: 'restored' | 'failed' | null };
export async function ingestPatchOutcomes(params: { command: typeof deviceCommands.$inferSelect;
  orgId: string; deviceId: string; stdout: string | undefined; executor: PatchFinalizerExecutor;
}): Promise<StoredOutcome[]>;
export function classifyOutcomeFailure(input: { wingetCode: string | null; installerExitCode: number | null;
  timedOut: boolean }): OutcomeFailureClass | null;                  // null when nothing failed
```

Rules:
- The bound set comes from the server's own rows: `payload.patches[]` through `patchProviderKey`, plus
  `payload.patchIds` looked up in `patches`; for `repair_package` and `verify_packages`, the packages
  the payload names.
- An entry is stored only if it parses with the C4 schema and its key is in the bound set. Otherwise
  it is dropped and counted in one warning log line per command. Duplicate keys in one result: first wins.
- A result with no `outcomeVerification` (old agent): for each bound winget package write one
  `kind: 'install'`, `outcome: 'unverified'`, `bound: true` row with versions null.
- An install entry with `restore.attempted` writes a second row, `kind: 'restore'` (C3).
- A `verify_packages` entry writes a `verify` row; a `settled` block whose `commandId` is an
  `install_patches` command of the same device that named the package also writes an `install` row
  with `command_id = settled.commandId` and `reported_by_command_id` the verify command; if that check
  fails the `settled` block is dropped.
- Inserts use `ON CONFLICT DO NOTHING` on the unique key, so a redelivered result is a no-op.
- `agent_version`, `os_build`, `arch` come from the `devices` row, never from the result.
- `reboot_pending` is the entry's `rebootRequired`.
- `classifyOutcomeFailure`: build the winget code table from winget's published return-code list
  (`doc/windows/package-manager/winget/returnCodes.md` in `microsoft/winget-cli`); cite it in a
  comment and copy codes from it, not from memory. `timedOut` → `timed_out`; an installer exit code
  with a generic winget "installer failed" code → `installer_failed`; unmapped → `unknown`.

- [ ] **Step 1:** Unit tests for `classifyOutcomeFailure` (one case per class, using named constants)
  and for entry parsing. Integration tests: a job command stores one `install` row; a jobless command
  stores one too (P6); an entry for a package the command did not name stores nothing; a 4 KB version
  stores nothing and the others are stored; a duplicate key stores one row; an old-agent result stores
  `unverified`; the same result ingested twice stores one row; `restore` writes a second row; a forged
  `settled.commandId` from another device is dropped.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 4: One handler for every transport, and the status rule (§7.3)

**Files:** Create `apps/api/src/services/patchOutcomes/statusRule.ts`, `resultHandlers.ts`, tests.
Modify `services/patchJobFinalizer.ts` (`ParsedAgentSummary` `:164-186`, `buildRowWrites` `:482`),
`services/commandResultHandlers.ts` (`:1479`), `routes/agents/commands.ts`
(`REGISTRY_DISPATCHED_COMMAND_TYPES` `:97`). All reported.

**Interfaces — produces:**

```ts
export function applyOutcomeToPatchStatus(status: 'installed' | 'skipped' | 'failed',
  outcome: PatchOutcome | undefined): 'installed' | 'skipped' | 'failed';
export const handleInstallPatchesWithOutcomes: CommandResultHandler;
export const handleVerifyPackagesResult: CommandResultHandler;
export const handleRepairPackageResult: CommandResultHandler;
```

- `applyOutcomeToPatchStatus`: `missing` → `failed`; `updated` → `installed`; anything else, or
  `undefined`, → `status` unchanged. `buildRowWrites` calls it per entry; the finalizer stays the only
  writer of `patch_job_results`.
- `handleInstallPatchesWithOutcomes` calls `ingestPatchOutcomes` first, inside the finalize
  transaction, then `handleInstallPatchesResult`, and returns one `afterCommit` that runs the
  finalizer's own after-commit work (if any) and then `afterOutcomesStored`. This task creates
  `services/patchOutcomes/afterStored.ts` with `afterOutcomesStored` as a no-op that has Task 7's
  signature; Tasks 5-7 fill it in. The verify and repair handlers ingest and call it the same way. It is the
  `install_patches` entry of `commandResultHandlers`.
- Add `install_patches`, `verify_packages` and `repair_package` to
  `REGISTRY_DISPATCHED_COMMAND_TYPES`. Add a contract test in the style of
  `services/endpointMessaging/registrations.contract.test.ts:12` that pins all three in that set and
  in `commandResultHandlers`.

- [ ] **Step 1:** Tests: the nine status combinations; `winget said installed + missing → patch_job_results.status = 'failed'`;
  `winget said failed + updated → 'completed'`; an HTTP-delivered result finalizes the job device and
  stores outcomes; the contract test.
- [ ] **Step 2-4:** Red, implement, green. Also run the existing `patchJobFinalizer` tests; expect PASS unchanged.
- [ ] **Step 5:** Commit.

### Task 5: Broken installs (§7.4)

**Files:** Create `apps/api/src/services/patchOutcomes/brokenInstalls.ts`,
`apps/api/src/__tests__/integration/brokenInstalls.integration.test.ts`.

**Interfaces — produces:**

```ts
export type BrokenInstallChange = { recordId: string; orgId: string; deviceId: string; key: ProviderKey;
  change: 'opened' | 'opened_restored' | 'recovered'; fromVersion: string | null; failedVersion: string | null };
export async function applyOutcomesToBrokenInstalls(outcomes: readonly StoredOutcome[],
  ctx: { orgId: string; deviceId: string }, executor: PatchFinalizerExecutor): Promise<BrokenInstallChange[]>;
export async function dismissBrokenInstall(recordId: string, userId: string): Promise<boolean>;
```

- `install` + `missing` + restore not `restored` → open a record (`restore_result` `failed` or
  `not_attempted`), `next_verify_at = now + 1 hour`. If one is already open for the device and
  package, keep it and add nothing.
- `install` + `missing` + restore `restored` → insert a record already closed as `restored`.
- `verify` `unchanged`, or `repair` / `restore` `updated`, with an open record → close as `recovered`.
- Runs inside the same transaction as ingestion: all three result handlers call it straight after
  `ingestPatchOutcomes` and pass its return value to `afterOutcomesStored`.

- [ ] **Step 1:** Tests: each rule above; `opens one record for two missing rows` (two commands, same
  package); a `verify` `missing` does not open a record; `unverified` never opens one; dismiss sets
  `closed_by`; a dismissed record is not reopened by a later `verify` `missing`.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 6: Alert "App missing after update" (§7.5)

**Files:** Create `apps/api/src/services/patchOutcomes/alerts.ts`, `alerts.test.ts`. Modify
`services/builtInAlertRules.ts` (`BUILT_IN_ALERT_RULE_SOURCES` `:23`, add `'patch-outcome'`),
`services/patchAlerts.ts` (export `ensureGlobalTemplate` / `ensurePatchAlertRule` if private).

**Interfaces — produces:**

```ts
export const APP_MISSING_TEMPLATE_NAME = 'App missing after update';
export async function emitAppMissingAlert(input: { recordId: string }): Promise<'raised' | 'deferred' | 'skipped'>;
export async function resolveAppMissingAlert(input: { recordId: string; note: string }): Promise<void>;
export async function raiseDeferredAppMissingAlerts(now?: Date): Promise<number>;
```

- Template: severity `high`, category `patching`, `cooldownMinutes: 0`, source `'patch-outcome'`.
- `createAlert` is called with `subjectKey = providerKeyString(key)` so dedupe is per device and
  package (`alertService.ts:212-228`, reported). The title names the app, the failed version, the
  previous version and the restore result; all four are validated strings, not device text.
- When `checkDeviceMaintenanceWindow(deviceId)` is active with `suppressAlerts`
  (`featureConfigResolver.ts:3580`, reported): set `alert_deferred_until` to `windowEndsAt`, or
  `now + 1 hour` when that is null, and return `deferred`. Never drop.
- `raiseDeferredAppMissingAlerts`: for open records with `alert_id IS NULL` and
  `alert_deferred_until <= now`, try again. Called by the sweep (Task 9).
- A record closing as `recovered`, `restored` or `dismissed` resolves its alert with
  `resolveAlert(alertId, note, undefined, false, 'condition_cleared')`.
- A record opened already `restored` raises no alert.

- [ ] **Step 1:** Tests: raised once for two calls; deferred inside a suppressing window and
  `alert_deferred_until` set; raised by `raiseDeferredAppMissingAlerts` after the window; not raised
  if the record closed meanwhile; resolved on recovery; none for `opened_restored`.
- [ ] **Step 2-4:** Red, implement, green; also `builtInAlertRuleUniqueness.integration.test.ts`.
- [ ] **Step 5:** Commit.

### Task 7: Events

**Files:** Modify `apps/api/src/services/eventBus.ts` (`EventType` `:12`, `EVENT_TYPES` `:686`) and
`apps/api/src/services/patchOutcomes/afterStored.ts` (from Task 4). Create `afterStored.test.ts`.

**Interfaces — produces:** `export async function afterOutcomesStored(input: { orgId: string;
siteId: string | null; deviceId: string; outcomes: StoredOutcome[]; changes: BrokenInstallChange[] }): Promise<void>`.

- New types `patch.install_broken`, `patch.version_held`, `patch.version_released`. Grep for
  `PATCH_FAILED` and `'patch.failed'` to find every list that enumerates event types (not checked)
  and add the three.
- After commit, per `install` row: `patch.installed` when the mapped status is installed,
  `patch.failed` when failed; payload `{ deviceId, patchId, provider, packageId, fromVersion,
  toVersion, actedVersion, outcome, commandId }`, source `'patchOutcomes'`. Per `opened` change:
  `patch.install_broken`, priority `high`, then `emitAppMissingAlert`. Per closing change:
  `resolveAppMissingAlert`.
- A publish failure is logged and never fails the result.

- [ ] **Step 1:** Tests with `publishEvent` mocked: one event per install row with the payload above;
  none for `verify` rows; a throwing publish does not reject.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 8: One payload helper for all three creators (C6)

**Files:** Create `apps/api/src/services/patchOutcomes/installPayload.ts`, `installPayload.test.ts`.
Modify `jobs/patchJobExecutor.ts` (`:1619-1678`), `routes/devices/patches.ts` (`:650-765`),
`services/vulnerabilityRemediation.ts` (`:762-767`). All reported.

In this wave the helper never refuses: on a winget ref it adds `expectedVersion` and
`restoreOnMissing`, and at the top level `outcomeVerification: 1` when
`agentSupportsPatchOutcomes(agentVersion)`. Everything in `base` and every existing ref key, `packageId`
included, passes through unchanged (C1, per-device identity). Refs with no provider key get nothing added.

- Both creators select `device_patches.available_version` for this device as `expectedVersion` (the
  executor through a left join pinned to the device). Not `EFFECTIVE_PATCH_VERSION_SQL`: it falls
  back to the shared `patches.version`. *(Corrected 2026-12-19; the first draft said
  `EFFECTIVE_PATCH_VERSION_SQL` and an added `packageId`.)*
- The remediation payload today has `patchIds` and no `patches` (reported). It now sends `patches`
  too, built from the same columns the device route selects. Not checked: whether the agent can
  resolve a bare `patchIds` entry for winget today (`heartbeat.go:8731-8792`); the test below pins the
  new shape either way.

- [ ] **Step 1:** Tests: with the constant at `999.0.0` the payload of each creator deep-equals today's
  plus `expectedVersion` / `restoreOnMissing` on winget refs (and `packageId` exactly as the caller sent
  it), with **no** `outcomeVerification`; a version left on the shared row is never sent; with
  the constant mocked to `0.1.0` it has `outcomeVerification: 1`; a Microsoft ref is unchanged;
  `base.patchJobId` and `base.restorePoint` survive; the remediation payload has a `patches` array.
- [ ] **Step 2-4:** Red, implement, green; run the existing executor, device-patch-route and
  remediation tests, expect PASS.
- [ ] **Step 5:** Commit.

### Task 9: Repair, re-check, dismiss, and the sweep

**Files:** Create `apps/api/src/routes/devices/brokenInstalls.ts` (mount in
`routes/devices/index.ts`), its test, `apps/api/src/jobs/brokenInstallSweep.ts`, its test. Modify
`services/workerRegistry.ts`, `jobs/workerReadinessManifest.ts`, the worker name lists in
`services/workerEntrypointClosure.contract.test.ts:125` and `workerRegistry.test.ts:86` (reported).

Routes (all under `authMiddleware`, device checked with `getDeviceWithOrgAndSiteCheck`):

Every `:recordId` route loads the record with `WHERE id = :recordId AND device_id = :id` after the
device check, and returns 404 when no row matches. The device a command is queued for is always the
authorized `:id` device, never one read from the record. Without this, a caller limited to some
sites could act on another site's record by id.

| Route | Gate | Does |
|---|---|---|
| `GET /devices/:id/broken-installs` | `DEVICES_READ` | Open records, plus ones closed in the last 7 days |
| `POST /devices/:id/broken-installs/:recordId/repair` body `{ target: 'previous' \| 'latest' }` | `DEVICES_EXECUTE`, `requireMfa()` | Queues `repair_package` (`version = from_version` for `previous`; 409 when `from_version` is null); `writeRouteAudit` action `device.patch.repair.queue` |
| `POST /devices/:id/broken-installs/:recordId/recheck` | `DEVICES_EXECUTE`, `requireMfa()` | Queues `verify_packages` for that package (it can settle a snapshot and run a restore install, so it takes the same step-up as repair); `writeRouteAudit` action `device.patch.recheck.queue` |
| `POST /devices/:id/broken-installs/:recordId/dismiss` | `DEVICES_EXECUTE` | `dismissBrokenInstall`; audit `device.patch.broken_install.dismiss` |

Repair and re-check return 409 `agent_too_old` when `!agentSupportsPatchOutcomes(device.agentVersion)`.
`repair_package` is re-checked at delivery the way `software_update` is (the requester still holds
`devices:execute`; `services/deviceActionCommandRevalidation.ts:30-46`, reported). `verify_packages`
gets the same delivery re-check when a person queued it (the Re-check route); one queued by the
sweep has no requester and relies on the partner-trust gate.

Sweep `broken-install-sweep`, `repeat: { every: 15 * 60_000 }`, system scope, never holding a DB
context across a queue call:
1. `raiseDeferredAppMissingAlerts()`.
2. For open records with `next_verify_at <= now` on an online, capable device: queue
   `verify_packages` (batched per device), then set `next_verify_at` to `+1 hour` while the record is
   under 24 hours old, `+24 hours` until 30 days, then null (§6.6).
3. For `install` rows from the last 7 days that have no later row for the same device and package,
   and are either `interrupted`, or `reboot_pending` with outcome `unverified` or `unchanged` on a
   device whose `pending_reboot` is now false: queue one `verify_packages` (§6.2, P5). The agent
   still holds that install's snapshot, so the verify can report a real outcome.

`handleInstallPatchesWithOutcomes` also queues `verify_packages` straight away, after commit, for any
`interrupted` entry.

- [ ] **Step 1:** Route tests: each gate (repair and re-check both refuse without MFA); repair `previous` sends `version`; `latest` omits it; a
  record from another org is 404; a record that belongs to a different device than `:id` is 404 on
  repair, re-check and dismiss, and nothing is queued or closed; too-old agent is 409. Sweep tests: cadence steps (1 h, then 24 h,
  then stops at 30 days); an offline device is skipped and not rescheduled; an interrupted row gets
  exactly one verify across two sweep runs; a `reboot_pending` `unchanged` row is verified only after
  the device's `pending_reboot` clears.
- [ ] **Step 2-4:** Red, implement, green; run the worker registry and readiness tests.
- [ ] **Step 5:** Commit.

### Task 10: Retention and list filter

**Files:** Modify `apps/api/src/jobs/historyRetention/patchAndPosture.ts` and its test (`:18` asserts
the exact list), `services/retentionMetrics.ts:72` (add `patch_install_outcome_retention` and
`device_broken_install_retention`),
`apps/api/src/config/validate.ts`, `.env.example`, `deploy/.env.example`, `docker-compose.yml`,
`deploy/docker-compose.prod.yml`, `apps/api/src/system/connections/internalEnvVars.ts`,
`apps/docs/src/content/docs/deploy/environment.mdx`, `services/filterEngine.ts`.

- Target `patch_install_outcomes`: `PATCH_INSTALL_OUTCOME_RETENTION_DAYS` default 180, max 1095,
  `PATCH_INSTALL_OUTCOME_RETENTION_ENFORCE` default `false` (P11). The `where` excludes rows named by
  a `device_broken_installs.opened_outcome_id`. A second target deletes `device_broken_installs` rows
  closed more than 180 days ago, under the same two variables.
- Device filter field `hasBrokenInstall` (boolean): `EXISTS (select 1 from device_broken_installs b
  where b.device_id = devices.id and b.status = 'open')`. Follow how `pendingReboot` is registered
  (`filterEngine.ts:374`, verified) and add the field wherever that one is listed for the shared
  validator and the web field catalogue (not checked: grep `pendingReboot` across `packages/shared`
  and `apps/web/src/lib`).

- [ ] **Step 1:** Tests: the retention list assertion updated; a referenced outcome row is kept; the
  filter returns only devices with an open record; `envComposeParity.test.ts` and
  `envReadComposeCoverage.test.ts` pass.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Execution split (W2a)

Task 1 → 2 → 3 → 4 → 5 → (6, 7) → 8 → 9 → 10. Task 8 touches only the three creators and can run
beside 5-7. Two PRs are acceptable: Tasks 1-7, then 8-10.

---

## W2b — Record and alert (web)

**Read first:** `docs/agents/ui-coherence.md`. Placement below is the default; where that document
disagrees, it wins and the PR says so.

### Task 1: Device banner and actions (§7.6)

**Files:** Create `apps/web/src/components/devices/BrokenInstallBanner.tsx`, its test,
`apps/web/src/lib/api/brokenInstalls.ts`. Modify `components/devices/DevicePatchStatusTab.tsx`
(mount at the top of the `space-y-6` container, `:1465`, reported), `locales/*/patches.json` (8 locales).

- One banner per open record, `data-testid="broken-install-banner-<recordId>"`. Copy:
  `"{name} is missing after an update to {failedVersion} (was {fromVersion})."` Second line by
  `restore_result`: `failed` → `"Breeze tried to put {fromVersion} back and could not."`;
  `not_attempted` → nothing.
- Buttons, each through `runAction`, `data-testid` `broken-install-{reinstall|latest|recheck|dismiss}-<recordId>`:
  **Reinstall {fromVersion}** (hidden when `fromVersion` is null), **Install latest**, **Re-check**,
  **Dismiss** (confirm dialog: "The app was meant to be removed"). After a success, refetch.
- A 409 `agent_too_old` shows "Update the Breeze agent on this device to repair from here."

- [ ] **Step 1:** Component tests: renders one banner per open record and none for closed ones;
  Reinstall posts `{ target: 'previous' }`; Reinstall hidden without `fromVersion`; Dismiss asks first;
  the 409 message.
- [ ] **Step 2-4:** Red, implement, green (`pnpm --filter @breeze/web test --run src/components/devices/BrokenInstallBanner.test.tsx`).
- [ ] **Step 5:** Commit.

### Task 2: "Missing apps" list

**Files:** Modify `apps/web/src/components/patches/patchesHash.ts` (`PATCHES_TABS` `:15`),
`PatchesPage.tsx` (`tabs` `:281-290`, bodies `:969-1075`), `patchesHash.test.ts`,
`PatchesPage.hash.test.tsx`, locales. Create `components/patches/MissingAppsTab.tsx`, test.

- New tab key `missing-apps`, label "Missing apps", after `jobs`.
- Body mounts `DeviceListView` with `preset: { filter: { operator: 'AND', conditions: [{ field:
  'hasBrokenInstall', operator: 'equals', value: true }] }, label: 'App missing after update' }`
  (`DeviceListView.tsx:118`, reported; this is its first production preset). Context, handlers and
  `messagingEnabled` as `DevicesPage.tsx:2942` passes them.

- [ ] **Step 1:** Tests: the hash `#missing-apps` selects the tab; the tab mounts `DeviceListView`
  with that preset; `no-new-device-tables.test.ts` still passes.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 3: Playwright

**Files:** Create `e2e-tests/tests/patch-broken-install.spec.ts`, `e2e-tests/seed-broken-install.sql`.

- [ ] **Step 1:** Seed one device with an open record (`from_version` `6.3.9.1100`, `failed_version`
  `6.4.1.1234`, `restore_result` `failed`). Spec: the banner shows on the device's Patches tab;
  Re-check shows a success toast; Dismiss removes the banner; the device appears under
  Patches → Missing apps.
- [ ] **Step 2:** Run against a worktree stack (`worktree-stack` skill); expect PASS. Tear the stack down.
- [ ] **Step 3:** Commit.

---

## W3a — Holds (API)

### Task 1: Table, resolver, ring columns

**Files:** Create the `patch-version-holds` migration; add `patchVersionHolds` to
`apps/api/src/db/schema/patches.ts` and the two columns to `patchPolicies` (`:157-190`). Modify
`src/__tests__/integration/rls-coverage.integration.test.ts` (`PARTNER_TENANT_TABLES` `:266`),
`apps/api/src/db/partnerAxisRead.ts` (the comment at `:81-100` listing tables with the own-partner
branch). Create `src/__tests__/integration/patchVersionHoldsRls.integration.test.ts`.

`patch_version_holds`: `id uuid pk`, `partner_id uuid not null → partners on delete cascade`,
`source text`, `package_id text`, `version text`, `state text` (`held | released`), `origin text`
(`auto | manual`), `reason_code text` (C4), `damaged_devices integer not null default 0`,
`failed_devices integer not null default 0`, `note text null` (manual holds only, ≤ 200 characters,
written by a user, never by a device), `created_by uuid null`, `released_by uuid null`,
`released_at`, `expires_at timestamptz null`, `created_at`, `updated_at`.
`UNIQUE (partner_id, source, package_id, version)`.

- Policies: the four `breeze_partner_isolation_*` from
  `migrations/2026-06-27-b-patch-approvals-partner-scope.sql:77-91` plus the SELECT-only
  `breeze_own_partner_select` from `migrations/2026-11-13-140000-patch-partner-axis-own-partner-select.sql`
  (both reported). Never append the own-partner branch to a `FOR ALL` policy.
- `breeze_patch_held_versions` per C7, partner holds only. `GRANT EXECUTE … TO breeze_app`.
- `ALTER TABLE patch_policies ADD COLUMN IF NOT EXISTS hold_failing_versions boolean NOT NULL DEFAULT
  true, ADD COLUMN IF NOT EXISTS restore_previous_on_missing boolean NOT NULL DEFAULT true`. DDL only.

- [ ] **Step 1:** Integration tests: partner A cannot read or write partner B's rows; an org-scoped
  context reads its own partner's rows and cannot insert, update or delete; the function returns
  nothing for an org the caller cannot access; it returns a `held` row; not an expired one; not one
  with a `released` row; `origin = 'auto'` rows only when `p_include_automatic`.
- [ ] **Step 2-4:** Red, migration and schema, `db:check-drift`, green; `test:rls-coverage`; `patchOwnPartnerSelectRls.integration.test.ts`.
- [ ] **Step 5:** Commit.

### Task 2: Own-fleet automatic hold (§8.3)

**Files:** Create `apps/api/src/services/patchHolds/ownFleet.ts`, `resolver.ts` (C6), and
`src/__tests__/integration/patchOwnFleetHold.integration.test.ts`. Modify
`services/patchOutcomes/afterStored.ts`.

**Interfaces — produces:**

```ts
export const OWN_FLEET_HOLD = { missingLookbackDays: 30, oneDeviceDays: 7, manyDevicesDays: 30,
  failureWindowDays: 7, failureMinDevices: 5, failureMinRate: 0.5, failureHoldDays: 7 } as const;
export async function evaluateOwnFleetHold(input: { partnerId: string; key: ProviderKey; version: string;
  trigger: StoredOutcome; now?: Date }): Promise<null | { reasonCode: 'removes_app' | 'fails_to_install';
  expiresAt: Date; damagedDevices: number; failedDevices: number }>;
export async function applyOwnFleetHold(input: { partnerId: string; key: ProviderKey; version: string;
  trigger: StoredOutcome; now?: Date }): Promise<'held' | 'extended' | 'none'>;   // evaluates, then upserts
```

- Called after commit, in system scope, for each stored `install` row that is `bound`, has an
  `actedVersion`, and is either `missing` or has a version's-fault `failure_class`. No other row
  triggers an evaluation, so an expired hold is re-raised only by new damage (the canary rule).
- `removes_app`: distinct devices under the partner with a `missing` install row for the key and
  version in 30 days. 1 → 7 days; ≥ 2 → 30 days.
- `fails_to_install`: in 7 days, distinct devices with a version's-fault failure ≥ 5 **and** those
  devices ≥ 50% of distinct devices that attempted the version. → 7 days.
- When both apply, `removes_app` wins.
- Upsert on the unique key: never touch a `released` row; `expires_at = GREATEST(existing, new)`;
  `origin = 'auto'`.
- On `held` (not `extended`): publish `patch.version_held` and notify with `createNotification` to
  `resolvePartnerUsersWithPermission(partnerId, PERMISSIONS.DEVICES_WRITE)`, `priority: 'high'`,
  `dedupeKey` the hold's key, following `services/policyNotAssessedNotice.ts:245-290` (reported).

- [ ] **Step 1:** Tests: one `missing` → held 7 days; a second device → 30 days; 4 failing devices of
  4 → none; 5 of 12 → none (42%); 5 of 10 → held 7 days; a machine's-fault class never counts; an
  unbound row never counts; a `released` row is left alone; after expiry an `updated` row does not
  re-hold and a new `missing` does; another partner's outcomes do not count.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 3: Ring switches reach the evaluator

**Files:** Modify `apps/api/src/routes/updateRings.ts` (`createRingSchema` `:153`, `updateRingSchema`
`:175`, list select `:239-260`, field copy `:428-446`), `services/aiToolsPolicyPrereqs.ts` (`:252`),
`services/patchApprovalEvaluator.ts` (`ApprovalEvaluationConfig` `:54`),
`services/configPolicyPatching.ts` (`:268-308`), `services/patchEligibility.ts` (`:588-602`),
`services/patchJobSnapshot.ts` (`:21-60`), `jobs/patchJobExecutor.ts` (`:1275-1290`). All reported.

- `ApprovalEvaluationConfig` gains `holdFailingVersions: boolean` and
  `restorePreviousOnMissing: boolean`; every reader above sets them from the ring, default `true`
  when the ring or a job snapshot predates the columns.
- Both are optional booleans on create and update. The write gate is unchanged.
- Settings rule 9 for the PR body: home is the update ring editor; level is partner (the ring);
  resolver is the ring already resolved for the device; configured in 0 places before, 1 after.

- [ ] **Step 1:** Tests: create and update round-trip both; an old snapshot without the keys resolves
  to `true`; `GET /update-rings` returns both.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 4: Eligibility gate (§8.4.1-2)

**Files:** Modify `packages/shared/src/types/aiPatchPlan.ts` (`PATCH_INELIGIBLE_REASONS` `:225`, add
`held_version`), `services/patchApprovalEvaluator.ts` (`PatchApprovalDecision` exclude list `:529`;
add the pure helper), `services/patchEligibility.ts` (after the app-rule gate, `:342-365`),
`services/devicePatchApprovalView.ts`, `apps/web/src/components/patches/PatchJobDetail.tsx:20-29` and
locale `patchJobDetail.skipReasons` (label only, so a ring job's skip reads correctly).

**Interfaces — produces:** `export function heldVersionVerdict(patch: { source: string; externalId:
string | null; version: string | null }, held: Map<string, HeldVersion[]>): { verdict: AppRuleVerdict;
hold: HeldVersion | null }` — `'held'` or `'allowed'`, pure.

- `evaluatePatchInstallEligibility` loads held versions once for all rows
  (`loadHeldVersions(orgId, keys, { includeAutomatic: config.holdFailingVersions })`) and denies a row
  with `{ reason: 'held_version', holdUntil: hold.expiresAt }`. It judges the row's own effective
  version (`EFFECTIVE_PATCH_VERSION_SQL`), so two devices offered different versions are judged apart.
- The rows select must also carry `externalId` to the gate.

- [ ] **Step 1:** Tests: a held version is ineligible with `held_version` and `holdUntil`; a device
  offered a different version of the same package is eligible; `holdFailingVersions: false` ignores an
  `auto` hold and still obeys a `manual` one; a `released` row makes it eligible; the device approval
  view reports the patch as held.
- [ ] **Step 2-4:** Red, implement, green; existing eligibility tests unchanged.
- [ ] **Step 5:** Commit.

### Task 5: Every creator, and `software_update` (§8.4.3)

**Files:** Modify `services/patchOutcomes/installPayload.ts` and test, `jobs/patchJobExecutor.ts`,
`routes/devices/patches.ts` (`installPatchesSchema` `:41`), `services/vulnerabilityRemediation.ts`,
`packages/shared/src/types/vulnerability.ts` (`VULN_SKIP_REASONS` `:62`, labels `:78`),
`routes/devices/softwareActions.ts` (`:18-93`), `services/aiToolsDeviceSoftware.ts` (`:100-168`).

The helper now, per ref with a provider key:
1. `held = loadHeldVersions(orgId, keys, { includeAutomatic: followAutomaticHolds })`.
2. If the ref's `expectedVersion` is held and not in `confirmedHeld` → refused `held_version`.
3. If the package has **any** held version and the agent is too old → refused
   `agent_too_old_for_held_package` (§6.4).
4. Otherwise attach `heldVersions` (all held versions of the package, minus a confirmed one).
5. Any refusal makes the decision `ok: false`; the caller decides what to do.

Callers:
- **Executor:** passes `restoreOnMissing: config.restorePreviousOnMissing` and
  `followAutomaticHolds: config.holdFailingVersions`. Refused patches are written as `skipped`
  `patch_job_results` rows with `errorMessage` the reason, and the helper is called again without
  them; if none remain the device is skipped (`markDeviceSkipped`).
- **Device route:** body gains `confirmHeld?: { patchId: guid, version: string }[]`. A refusal returns
  409 `{ code: 'held_version' | 'agent_too_old_for_held_package', held: [{ patchId, packageId,
  version, reasonCode, expiresAt }] }`. A confirmed install is audited as
  `device.patch.install.held_override` with the package and version. Uses the defaults for both
  switches (§8.5).
- **Remediation:** a refusal becomes a skipped item with new reason `held_version`, label
  `'version held'` (§18 item 2). No confirm path here.
- **`software_update`** (route and AI tool): when the payload has a `packageId`, resolve holds for
  `{ provider: 'winget', packageId }`. If `version` is set and held → 409 `held_version`. If `version`
  is not set and the package has any held version → 409 `held_version` (the command cannot be pinned
  by the server). The route accepts the same `confirmHeld` override; the AI tool does not.

- [ ] **Step 1:** Tests: helper cases 2-4; `old agent is not sent a held package`; a confirmed version
  is omitted from `heldVersions` and audited; executor writes a `skipped` row and still installs the
  other patches; remediation returns `held_version` in `skipped`; `software_update` with a held
  version is 409 and with `confirmHeld` is queued.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 6: Delivery (§8.4.4, P4)

**Files:** Modify `apps/api/src/services/commandClaimEligibility.ts` (`ClaimCancelReason` `:39-81`, add
`'held_versions_changed'`), `services/installPatchesRevalidation.ts` (`:158`), its test.

- For every `install_patches` command, with or without a `patchJobId`, after the existing checks: for
  each `payload.patches[]` entry with a provider key, call `breeze_patch_held_versions` through
  `reader.execute` (on the claim's own connection, no second pooled connection) with
  `p_include_automatic = true`. If it returns a version that is not in that entry's `heldVersions`,
  return `{ cancel: 'held_versions_changed', recordReasonOnOwner: true, detail: { packages: [{
  packageId, version }] } }` (at most 20 listed, `truncated: true` beyond).
- A hold that was removed since queueing changes nothing: the agent just skips less.
- A resolver error throws, which holds the row, as the existing checks do.
- Web label for the new reason next to the other claim-cancel reasons (grep
  `requested_patches_no_longer_eligible` in `apps/web/src`, not checked).

- [ ] **Step 1:** Tests: unchanged holds → delivered; a new hold on a named package → cancelled with
  the detail; a new hold on a package the command does not name → delivered; a jobless command is
  checked too; a released hold → delivered.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 7: Routes for holds

**Files:** Create `apps/api/src/routes/patches/holds.ts` (mount beside `routes/patches/approvals.ts`),
`holds.test.ts`.

| Route | Gate | Does |
|---|---|---|
| `GET /patches/held-versions` | `requireScope('organization','partner','system')`, `DEVICES_READ` | The caller's partner's `held` rows, read with `readOwnPartnerAxisRows` (`db/partnerAxisRead.ts:101`, reported); each with `name` (from `winget_package_index`), `reasonCode`, `origin`, `expiresAt`, `fixesCves`, and, **only for a caller with partner-wide access**, `damagedDevices`, `failedDevices`, `note` and `heldBy` (`fixesCves` from the matching `patches` row's CVE column; not checked: confirm the column name) |
| `POST /patches/held-versions` body `{ provider, packageId, version, state: 'held' \| 'released', note? }` | `requireScope('partner','system')`, `DEVICES_EXECUTE`, `requireMfa()`, `canManagePartnerWidePolicies` (as `routes/patches/approvals.ts:32-37`) | Upsert. `held` sets `origin: 'manual'`, `reason_code: 'manual'`, `expires_at: null`. `released` sets `released_by`, `released_at`. Publishes `patch.version_held` / `patch.version_released`; `writeRouteAudit` actions `patch.version.hold` / `patch.version.release` |

`damagedDevices` and `failedDevices` cover every organization under the partner, and `note` and
`heldBy` are a technician's words and name. A caller limited to some of the partner's organizations
(an organization-scoped user, or a partner user without all-organization access) must not receive
them: for that caller the route omits all four keys, not zeroes them. "Partner-wide access" is the
same predicate the POST gate uses (`canManagePartnerWidePolicies`). Such a caller still sees that a
version is held, the reason code and the expiry.

- [ ] **Step 1:** Tests: an org-scoped user lists and cannot post (403); the org-scoped list row's
  keys do not include `damagedDevices`, `failedDevices`, `note` or `heldBy`, and the same holds for a
  partner user limited to one organization; a partner-wide user's row has all four; a partner user without
  all-org access cannot post; hold then release; releasing a version with no row creates a `released`
  row; invalid `packageId` or `version` is 400.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Execution split (W3a)

Task 1 → (2, 3) → 4 → 5 → 6 → 7. Tasks 2 and 3 are independent of each other.

---

## W3b — Holds (web)

**Read first:** `docs/agents/ui-coherence.md`, `docs/agents/settings.md`.

### Task 1: Held versions list (§8.6)

**Files:** Create `apps/web/src/components/patches/HeldVersionsTab.tsx`, `HoldVersionDialog.tsx`,
tests, `lib/api/heldVersions.ts`. Modify `patchesHash.ts`, `PatchesPage.tsx`, their tests, locales.

- Tab key `held-versions`, label "Held versions", after `patches`.
- Columns: Package, Version, Why, Until, action. "Why" by reason: `removes_app` + `partner_auto` →
  "Removed the app on {n} of your devices"; `fails_to_install` → "Failed to install on {n} of your
  devices"; `manual` → "Held by {user}" and the note. When the row carries no counts (the viewer is
  limited to some organizations): "Removed the app after an update", "Failed to install", "Held
  manually". A row with `fixesCves` shows "Fixes {cve}".
  "Until" shows the date, or "Until released".
- **Release** per row and **Hold a version** (package id, version, optional note) are shown only when
  the user can manage partner-wide policies; both use `runAction` and a confirm step.
- Empty state: "No versions are held."

- [ ] **Step 1:** Tests: rows render each "Why" variant; Release posts `state: 'released'`; buttons
  hidden for an org-scoped user; the dialog validates the version field.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 2: Ring switches (§8.5)

**Files:** Modify `apps/web/src/components/patches/UpdateRingForm.tsx` (`makeRingSchema` `:40-124`,
defaults `:329-371`, "Install enforcement" zone `:468-545`), `PatchesPage.tsx` (`handleRingSubmit`
body `:793-804`, defaults `:1201-1212`), `UpdateRingList.tsx` (`UpdateRingItem` `:52-70`), tests, locales.

- Two switches in the "Install enforcement" zone: "Hold versions that are failing" and "Put the
  previous version back when an update removes the app", both default on. `ApproveToggle`'s label is
  fixed to Auto-approve / Manual (`:224`, reported), so add a plain labelled switch rather than reuse it.

- [ ] **Step 1:** Tests: both default on for a new ring; an existing ring's values load; submit sends both.
- [ ] **Step 2-4:** Red, implement, green (`UpdateRingForm.test.tsx`, `PatchesPage.ringEditor.test.tsx`).
- [ ] **Step 5:** Commit.

### Task 3: Held state on the device, one-off install

**Files:** Modify `apps/web/src/components/devices/DevicePatchStatusTab.tsx` (install calls
`:1342-1410`), its test, `lib/api/vulnerabilities.ts` (skip-reason summary), locales.

- A patch whose approval state is held by a version hold shows "Held: {why}" where the ring line renders.
- A 409 `held_version` from install opens a confirm dialog: "{name} {version} is held: {why}. Install
  it on this device anyway?" Confirm repeats the request with `confirmHeld`. A 409
  `agent_too_old_for_held_package` shows a notice with no override.

- [ ] **Step 1:** Tests: the held label; the dialog on 409; confirm sends `confirmHeld`; the too-old notice.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 4: Playwright

- [ ] **Step 1:** `e2e-tests/tests/patch-held-versions.spec.ts` with a seed: the list shows a seeded
  hold; Release removes it; the ring editor saves both switches off and shows them off after reload.
- [ ] **Step 2:** Run on a worktree stack; expect PASS; tear down.
- [ ] **Step 3:** Commit.

---

## W4a — Instance advisories, in shadow (API)

### Task 1: Table and resolver

**Files:** Create the `patch-advisories` migration, `apps/api/src/db/schema/patchAdvisories.ts`,
`src/__tests__/integration/patchAdvisoriesRls.integration.test.ts`. Modify
`rls-coverage.integration.test.ts` (`INTENTIONAL_UNSCOPED` `:94`, with a comment naming the spec).

`patch_advisories`: `id uuid pk`, `origin text` (`instance | feed`), `source`, `package_id`,
`version`, `severity text` (`removes_app | fails_to_install`), `failure_class text null`,
`state text` (`candidate | active | withdrawn | expired`), `first_flagged_at`, `activated_at`,
`expires_at timestamptz not null`, `withdrawn_at`, `withdrawal_reason text null`,
`publish_state text not null default 'none'` (`none | approved`), `reviewed_by uuid null`,
`feed_id text null`, `feed_revision integer null`, `content_hash text null`, `created_at`,
`updated_at`. `UNIQUE (source, package_id, version)`.

- Policies: `FOR SELECT USING (state IN ('active','withdrawn') OR current_setting('breeze.scope',
  true) = 'system')`; `FOR ALL` system-only with the same `USING` / `WITH CHECK` as
  `winget_package_index_system_write` (`migrations/2026-08-16-c-winget-package-index.sql:41-56`, reported).
- `CREATE OR REPLACE FUNCTION breeze_patch_held_versions` adding the advisory branch of C7, origin
  `'advisory'`, `reason_code` = severity.

- [ ] **Step 1:** Tests: a tenant context sees `active` and `withdrawn`, never `candidate`; a tenant
  context cannot insert or update; the resolver returns an active advisory, not a candidate, not an
  expired one, not one the partner released, and not when `p_include_automatic` is false.
- [ ] **Step 2-4:** Red, migrate, green; `test:rls-coverage`; W3a's resolver tests unchanged.
- [ ] **Step 5:** Commit.

### Task 2: Thresholds and eligibility (§9)

**Files:** Create `apps/api/src/services/patchAdvisories/thresholds.ts`, `eligibility.ts`, tests.
Modify `config/validate.ts`, the four env files and `internalEnvVars.ts` for
`PATCH_ADVISORY_THRESHOLDS`, `PATCH_ADVISORY_AUTO_ACTIVATE`, `PATCH_ADVISORY_AGGREGATION_ENABLED`.

```ts
export const DEFAULT_ADVISORY_THRESHOLDS = { windowDays: 14, removesAppMinPartners: 3,
  failsMinPartners: 5, failsMinDevices: 50, failsMinRate: 0.3, failsRatePartners: 3,
  minPartnerAgeDays: 30, advisoryDays: 30 } as const;
export function advisoryThresholds(): AdvisoryThresholds;           // defaults merged with PATCH_ADVISORY_THRESHOLDS (JSON, zod-checked; invalid → defaults + one warning)
export function eligiblePartnerPredicate(now: Date): SQL;           // over the partners table
```

Eligible: `status = 'active'`, `trust_state <> 'restricted'`, `deleted_at IS NULL`, `created_at <= now
- 30 days`; and when `BREEZE_BILLING_URL` is set (`services/deployKeys/eligibility.ts:50`, reported),
`payment_method_attached_at IS NOT NULL` and a subscription status outside the veto set of
`billingStatusContradictsPayment` (`services/partnerActivation.ts:100-119`, reported).

- [ ] **Step 1:** Tests: defaults; a partial JSON override; invalid JSON falls back; each eligibility
  condition excludes a partner; billing conditions apply only when billing is configured.
- [ ] **Step 2-4:** Red, implement, green; env parity tests.
- [ ] **Step 5:** Commit.

### Task 3: Aggregator job

**Files:** Create `apps/api/src/services/patchAdvisories/aggregate.ts`,
`apps/api/src/jobs/patchAdvisoryAggregator.ts`,
`src/__tests__/integration/patchAdvisoryAggregate.integration.test.ts`. Register in
`services/workerRegistry.ts`, `jobs/workerReadinessManifest.ts` and the two worker name lists.

**Interfaces — produces:** `export async function runAdvisoryAggregation(now?: Date): Promise<{
created: number; renewed: number; activated: number; expired: number }>`.

- Queue `patch-advisory-aggregator`, `repeat: { every: 15 * 60_000 }`, registered and de-duplicated as
  `jobs/backupSnapshotAttestationWorker.ts:225-235` does (reported). The kill switch removes the
  repeatable before checking the flag, as `softwareUploadSessionCleanup.ts:337-357` does.
- One system-scope transaction per run. Group bound `install` rows in the window by `(source,
  package_id, acted_version)`, joining device → org → partner, eligible partners only, each device and
  each partner counted once.
- `removes_app` when distinct partners with a `missing` row ≥ 3. `fails_to_install` when partners with
  a version's-fault failure ≥ 5, devices ≥ 50, and at least 3 partners each have ≥ 30% of their
  attempting devices failing. `removes_app` wins when both hold.
- Skip a key whose `package_id` is not in `winget_package_index` (§9).
- New key → insert `candidate`, `expires_at = now + 30 days`. Existing non-withdrawn row with fresh
  evidence → push `expires_at`. Rows past `expires_at` → `expired`. A `withdrawn` row is never revived
  by evidence older than its `withdrawn_at`.
- When `PATCH_ADVISORY_AUTO_ACTIVATE` is `true`, a candidate that still meets its threshold becomes
  `active`. Default `false`.
- A run failure is logged and captured; existing rows are untouched (§13).

- [ ] **Step 1:** Tests: `2 partners produce no candidate and 3 do`; an ineligible partner is not
  counted; ten devices under one partner count as one partner; an unbound row is not counted; a
  package outside the index gets nothing; the `fails_to_install` threshold at 4 and 5 partners, at 49
  and 50 devices, and at 29% and 30%; renewal pushes expiry; expiry flips state; auto-activation only
  with the flag; erasing an org (cascade delete) then re-running drops below the threshold.
- [ ] **Step 2-4:** Red, implement, green; worker registry tests.
- [ ] **Step 5:** Commit.

### Task 4: Admin and tenant reads

**Files:** Create `apps/api/src/routes/admin/patchAdvisories.ts` (mount in `routes/admin/index.ts`),
test. Modify `routes/patches/holds.ts` and its test.

| Route | Gate | Does |
|---|---|---|
| `GET /admin/patch-advisories` | platform admin | All rows, any state, each with counts computed now: partners, devices, attempts, by outcome |
| `POST /admin/patch-advisories/:id/activate` | platform admin, `requireMfa()` | `candidate` → `active`, sets `reviewed_by` |
| `POST /admin/patch-advisories/:id/withdraw` body `{ reason }` | platform admin, `requireMfa()` | → `withdrawn` |

`GET /patches/held-versions` also returns advisory rows: `active` advisories the partner has not
released, **only** for packages that appear in that partner's `device_patches` (through
`patches.external_id`). Each carries `origin: 'advisory'`, `severity`, `expiresAt` and nothing else:
no counts, no `failure_class`, no ids. There is no endpoint that looks up an arbitrary package.

- [ ] **Step 1:** Tests: a non-admin gets 403 on every admin route; activate needs MFA; the tenant list
  includes an advisory for a package in its fleet and omits one for a package it does not have; the
  advisory row's keys are exactly `provider, packageId, name, version, origin, severity, expiresAt`;
  a `candidate` never appears; a released advisory disappears.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

---

## W4b — Instance advisories (web)

### Task 1: Platform review page

**Files:** Create `apps/web/src/pages/admin/patch-advisories.astro`,
`components/admin/PatchAdvisoriesAdmin.tsx`, test. Modify `components/layout/Sidebar.tsx` (`:528-547`,
a `platformAdminOnly` item) or the orphan-page baseline, whichever `settingsPageRegistry.test.ts` and
`no-orphan-pages` require (not checked).

- Follow `components/admin/SendingDomainsAdmin.tsx` (reported): `fetchWithAuth`, `runAction`, an
  `unauthorized` state on 401/403. Columns: Package, Version, Severity, State, Partners, Devices,
  Expires. Actions: **Activate** on candidates, **Withdraw** (reason required) on active rows; in W5b,
  **Approve for publication**.

- [ ] **Step 1-4:** Component tests (states, actions, reason required); red, implement, green.
- [ ] **Step 5:** Commit.

### Task 2: Advisory rows for tenants

**Files:** Modify `components/patches/HeldVersionsTab.tsx`, its test, locales.

- "Why" for `origin: 'advisory'`: "Breeze advisory: removes the app" / "Breeze advisory: fails to
  install". **Release** works as for any row (it posts `state: 'released'`). No count is shown.

- [ ] **Step 1-4:** Tests; red, implement, green.
- [ ] **Step 5:** Commit.

---

## W5a — Feed consumer

### Task 1: Key list and generic client (§10.4)

**Files:** Create `apps/api/src/services/signedFeed/keys.ts`, `client.ts`, tests with a fixture feed
under `services/signedFeed/__fixtures__/`. Modify `services/releaseArtifactManifest.ts` to import the
key parsing from `keys.ts`.

**Interfaces — produces:**

```ts
// keys.ts — moved out of releaseArtifactManifest.ts (:491-531), behaviour unchanged
export function parseEd25519PublicKeyList(raw: readonly string[]): KeyObject[];   // throws if any entry is invalid
export function verifyEd25519(bytes: Buffer, signatureBase64: string, keys: readonly KeyObject[]): boolean;

// client.ts
export interface SignedFeedConfig<E> { namespace: string; baseUrl: string; publicKeys: readonly string[];
  entrySchema: z.ZodType<E & { seq: number }>; maxManifestBytes?: number; maxPageBytes?: number }
export type SignedFeedCursor = { lastSeq: number; lastManifestHash: string | null };
export type SignedFeedResult<E> =
  | { status: 'up_to_date' }
  | { status: 'applied'; entries: Array<E & { seq: number }>; cursor: SignedFeedCursor }
  | { status: 'rejected'; reason: 'fetch_failed' | 'bad_signature' | 'schema' | 'seq_regression' | 'seq_gap' | 'hash_mismatch'; detail: string };
export async function fetchSignedFeed<E>(config: SignedFeedConfig<E>, cursor: SignedFeedCursor): Promise<SignedFeedResult<E>>;
```

- Fetch with `safeFetchFollowingRedirects` (`services/urlSafety.ts:1502`, reported), `maxBytes` 1 MiB
  for the manifest and signature, 4 MiB per page, `deadlineMs` 30 s. Plain GET, no instance identifier,
  no custom header.
- Verify the signature over the manifest's raw bytes before parsing it.
- Same manifest hash as the cursor → `up_to_date`. `headSeq < cursor.lastSeq` → `seq_regression`.
- Fetch pages with `lastSeq > cursor.lastSeq`; check `size` and `sha256`; parse each entry with
  `entrySchema`; an entry that fails the schema rejects the whole fetch.
- Entries with `seq > max(cursor.lastSeq, baseSeq - 1)` must be contiguous up to `headSeq`, else `seq_gap`.
- The client applies nothing itself; the caller applies entries and stores the cursor in one transaction.
- The release-manifest refactor is a pure move: `releaseArtifactManifest.test.ts`, `.identity.test.ts`,
  `.redirect.test.ts`, `.streaming.test.ts`, `releaseTrustChain.e2e.test.ts` and
  `binarySyncManifestRefusal.test.ts` must pass **unedited**.

- [ ] **Step 1:** Tests against the fixture: valid feed applies in order; a flipped byte in the
  manifest → `bad_signature`; a second key in the list verifies (rotation); a page with the wrong
  hash → `hash_mismatch`; a missing sequence → `seq_gap`; a lower `headSeq` → `seq_regression`; a
  cursor below `baseSeq` starts at `baseSeq`; an unreachable URL → `fetch_failed`; an oversized
  manifest → `fetch_failed`; same manifest twice → `up_to_date`.
- [ ] **Step 2-4:** Red, implement, green; the six release-manifest test files unchanged and green.
- [ ] **Step 5:** Commit.

### Task 2: Cursor table

**Files:** Create the `signed-feed-cursors` migration, `apps/api/src/db/schema/signedFeedCursors.ts`.
Modify `rls-coverage.integration.test.ts` (`INTENTIONAL_UNSCOPED`).

`signed_feed_cursors`: `namespace text primary key`, `last_seq bigint not null default 0`,
`last_manifest_hash text null`, `last_applied_at`, `last_checked_at`, `last_error text null`,
`last_error_at`. One system-only `FOR ALL` policy, as `ai_kill_state` has
(`migrations/2026-09-16-ai-agents-policy-decide-foundations.sql:138-156`, reported). The migration
writes no rows.

- [ ] **Step 1-4:** `test:rls-coverage` red then green; `db:check-drift`.
- [ ] **Step 5:** Commit.

### Task 3: Sync job and status (§10.3)

**Files:** Create `apps/api/src/services/patchAdvisories/feedApply.ts`,
`apps/api/src/jobs/patchAdvisoryFeedSync.ts`, tests. Modify `jobs/scheduleRegistry.ts` (a
`JOB_SCHEDULES` slot in the minute lane where minute mod 5 = 2, as its header requires),
`services/workerRegistry.ts`, `jobs/workerReadinessManifest.ts`, the worker name lists,
`routes/admin/patchAdvisories.ts`, `config/validate.ts`, the four env files, `internalEnvVars.ts`
or `CONNECTION_REGISTRY` (a new outbound connection belongs in the registry,
`system/connections/registry.ts:18`), `apps/docs/src/content/docs/deploy/environment.mdx`.

**Interfaces — produces:**

```ts
export const PATCH_ADVISORY_FEED_NAMESPACE = 'patch-advisories';
export const DEFAULT_PATCH_ADVISORY_FEED_URL = '';            // set with O5; empty = not configured
export const DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS: readonly string[] = [];
export const feedEntrySchema: z.ZodType<FeedEntry>;          // §10.2, strict: unknown keys rejected
export async function applyFeedEntries(entries: FeedEntry[], cursor: SignedFeedCursor, tx): Promise<number>;
export async function runPatchAdvisoryFeedSync(): Promise<'disabled' | 'not_configured' | 'up_to_date' | 'applied' | 'rejected'>;
```

- Config: `PATCH_ADVISORY_FEED_ENABLED` (default on), `PATCH_ADVISORY_FEED_URL`,
  `PATCH_ADVISORY_FEED_PUBLIC_KEYS` (its own list; the release keys are never used). With no URL or no
  keys, env or default, the job returns `not_configured` and makes no request.
- The network fetch runs outside any DB context; applying entries and writing the cursor is one short
  system transaction (the rule in `jobs/wingetIndexSyncWorker.ts:86-96`, reported).
- `applyFeedEntries`: skip an entry whose `packageId` is not in `winget_package_index`; skip one
  already past `expiresAt`. Upsert on `(source, package_id, version)`: set `feed_id`, `feed_revision`
  (only when higher), `content_hash`, `severity`, `expires_at`; `state: 'active'` for an active entry
  (a local `candidate` is promoted; a locally `withdrawn` row stays withdrawn). An entry with
  `state: 'withdrawn'` sets the row `withdrawn` only when its `origin` is `feed`; on an `instance` row
  it clears the feed fields. New rows get `origin: 'feed'`.
- `rejected`: store `last_error`, apply nothing, and call `sendOpsAlert` (`services/opsAlerts.ts:121`,
  reported) only when the error text differs from the stored one.
- Routes: `GET /admin/patch-advisories/feed-status` (the cursor row plus whether the feed is
  configured) and `POST /admin/patch-advisories/feed-sync` (platform admin, `requireMfa()`).

- [ ] **Step 1:** Tests: `not_configured` makes no request (fetch mock call count 0); `disabled`; a
  valid feed creates active rows and advances the cursor; re-applying is idempotent; an unknown package
  is skipped and the cursor still advances; an expired entry is skipped; a rejected fetch changes no
  row and alerts once across two runs; a feed entry promotes a local candidate; a feed withdrawal does
  not withdraw an instance-origin row; `feedEntrySchema` rejects an entry with an extra key.
- [ ] **Step 2-4:** Red, implement, green; `scheduleRegistry.contract.test.ts`, env parity tests, worker tests.
- [ ] **Step 5:** Commit.

---

## W5b — Feed publisher

### Task 1: Export (§10.1, P3)

**Files:** Create `apps/api/src/services/patchAdvisories/feedEntry.ts`, test,
`apps/api/src/routes/internal/patchAdvisoryExport.ts` (mount beside `routes/internal/synthetic.ts`),
test. Modify `routes/admin/patchAdvisories.ts`, env files for `PATCH_ADVISORY_EXPORT_TOKEN`.

```ts
export type FeedEntryDraft = { source: 'winget'; packageId: string; version: string;
  severity: 'removes_app' | 'fails_to_install'; failureClass: string | null;
  affectedFromVersions?: string[]; state: 'active' | 'withdrawn'; issuedAt: string; expiresAt: string };
export function toFeedEntryDraft(row: PatchAdvisoryRow, fromVersions: string[]): FeedEntryDraft;
```

- `POST /admin/patch-advisories/:id/publish-approval` body `{ approved: boolean }` (platform admin,
  `requireMfa()`): sets `publish_state`. Only `active`, `origin: 'instance'` rows can be approved.
- Export returns `{ schemaVersion: 1, generatedAt, entries: FeedEntryDraft[] }` for rows with
  `publish_state = 'approved'`, including approved rows since withdrawn (as `state: 'withdrawn'`).
  `id`, `revision` and `seq` are the publisher's to assign.
- `affectedFromVersions`: distinct `from_version` of the `missing` rows behind the advisory, at most
  10, each passing `providerVersionSchema`.
- `GET /admin/patch-advisories/export`: platform admin, `requireMfa()`.
  `GET /internal/patch-advisories/export`: bearer token compared in constant time; 404 when
  `PATCH_ADVISORY_EXPORT_TOKEN` is unset, copying `routes/internal/synthetic.ts` (reported).

- [ ] **Step 1:** Tests: the serializer's key set is exactly the eight keys of `FeedEntryDraft` and a
  recursive scan of the export finds no key or value that is a uuid, an org, partner or device name
  from the fixture, or a number of devices or partners; an unapproved row is absent; a feed-origin row
  cannot be approved; wrong token 401; unset token 404.
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 2: Publisher script

**Files:** Create `scripts/patch-advisory-feed/publish.mjs`, `publish.test.mjs`,
`scripts/patch-advisory-feed/README.md`.

`node publish.mjs --exports <dir> --previous <dir> --out <dir>`; private key from
`PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY` (PEM or base64 PKCS8 DER, as the release step accepts). No
dependencies outside Node's standard library.

- Merge drafts from every export file by `(source, packageId, version)`; when regions disagree,
  `active` wins over `withdrawn`, the later `expiresAt` wins, and `affectedFromVersions` are unioned.
- `id` is the first 32 hex characters of `sha256("source|packageId|version")`. An entry whose content
  differs from the previous feed gets `revision + 1` and the next `seq`; an unchanged entry is not
  re-emitted. Entries past expiry are dropped and `baseSeq` moves up.
- Write content-addressed pages of at most 200 entries, then `manifest.json` (C8), sign its bytes,
  write `manifest.json.ed25519`, then verify the signature with the matching public key and exit
  non-zero on failure.

- [ ] **Step 1:** `node --test` cases: first publish from one export; a second run with no change
  writes an identical manifest; a changed expiry bumps `revision` and `seq`; two regions merge; an
  expired entry leaves and `baseSeq` rises; the output passes W5a's `fetchSignedFeed` against a local
  file server (run as an API test that shells out to the script).
- [ ] **Step 2-4:** Red, implement, green.
- [ ] **Step 5:** Commit.

### Task 3: Workflow, docs, release note

**Files:** Create `.github/workflows/patch-advisory-feed.yml`. Modify
`apps/docs/src/content/docs/deploy/environment.mdx` and the upgrades page; add the release-note entry.

- `workflow_dispatch` only, environment `signing-production` (`.github/workflows/release.yml:2696`,
  reported), so approving the deployment is the human gate (§18 item 3).
- Secrets, names only: `PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY`, `PATCH_ADVISORY_EXPORT_URLS`
  (newline-separated), `PATCH_ADVISORY_EXPORT_TOKEN`. No URL, host or region name in the file.
- Steps: download each export; download the current feed assets from the `patch-advisory-feed`
  release; run the script; upload pages first, then `manifest.json` and its signature
  (`gh release upload --clobber`). Pin action versions by SHA as the release workflow does and pass
  `scripts/security/check-supply-chain-hardening.sh`.
- Docs: what the feed is, the three variables, how to switch it off, and that nothing is sent.

- [ ] **Step 1:** `actionlint` on the workflow and the supply-chain check; expect clean.
- [ ] **Step 2:** Docs build (`pnpm --filter @breeze/docs build`); expect success.
- [ ] **Step 3:** Commit. O5 must be done before the first run.

---

## W6 — Chocolatey and Homebrew

Not planned here. It starts after O2's lab data shows how the winget detector behaves, and gets its
own plan: a `VerifiedInstaller` per provider, `PATCH_PROVIDERS` extended, and the `source` CHECK
constraints widened in a migration.

## Not in this plan

- `manage_patches` gaining `list_holds` / `hold_version` / `release_hold`, and broken installs in the
  patch agent's evidence (§12, "later").
- Staggering installs inside a window (#14012).
- Installing only the exact version a ring evaluated (§18 item 1; goes with the verified library).

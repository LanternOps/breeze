# Approved and Denied Software Titles Side by Side — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global
> sections here, then your wave. In every task the failing test is written and seen red first.

**Problem.** In one organization the first Approve or Deny in the software inventory decides which kind of list the
organization has. The other answer is then refused.

**Goal.** A person approves some titles and denies others in the same organization. Deny wins where both match. An
Approve never makes another title a finding, never removes or installs anything, and never changes which policy decides
a device.

**Spec.** `docs/superpowers/specs/vuln-patch/2026-12-27-approve-and-deny-side-by-side-spec.md`, approved 2026-12-27. The
rulings D1 to D4 are final. "§" below means that spec.

**Written against.** `main` at `3781738233`. API paths are relative to `apps/api/src/`, web paths to
`apps/web/src/components/software/`, unless they start with `apps/`, `packages/`, `docs/` or `e2e-tests/`. Lines drift:
find each symbol again before you edit.

**Evidence.** Facts about today were read in the code at that commit. **inferred** marks a conclusion that the wave
confirms first. Nothing was run in a browser.

## What exists

| Part | Today |
|---|---|
| Rule shape | `softwarePolicyRuleSchema`, `MODE_ONLY_RULE_KEYS`, `ruleKeyModeIssues` (`packages/shared/src/validators/softwarePolicyRules.ts`); `SoftwarePolicyRulesDefinition`, `SoftwarePolicyViolation` (`db/schema/softwarePolicies.ts`). A schema that does not name a key strips it |
| Reading rules | `normalizeSoftwarePolicyRules` (`services/softwarePolicyService.ts:387`) rebuilds a rule from known keys; `readRules` in `services/softwareInventoryDefaultLists.ts:133` and `services/softwareKeepRemoving.ts:133` keep unknown keys |
| Inventory actions | `writeInventoryDefaultLists` (`services/softwareInventoryPolicy.ts:508`) → `applyDefaultListChange` (`services/softwareInventoryDefaultLists.ts:400`) → `planDefaultListChange`, `planBlocklistTakeOff`; then `relinkDefaultList` in its own savepoint |
| Which list decides | `checkDefaultListPlacement` (`services/softwarePolicyCoverage.ts:135`), on `resolveSoftwarePolicyWinnersForDevices` (`services/featureConfigResolver.ts:1494`), in batches of 50 |
| What a list removes | `services/softwarePolicyRemovalArming.ts`; its counterparts `evaluateRuleArming`, `hasArmedRemovalRule`, `matchArmedUninstallViolations`, `titleHasVersionRule` in `softwarePolicyService.ts` |
| Findings and removal | `processCheckPolicy` (`jobs/softwareComplianceWorker.ts:776`), `processRemediateDevice` (`jobs/softwareRemediationWorker.ts:291`), `automaticUninstallRefusal` (`services/softwareUninstallRevalidation.ts:82`) |
| A person's order | `consumeManualRemediationAuthorization` and `createManualRemediationAuthorizations` in `softwareRemediationWorker.ts`, table `software_remediation_requests` |
| Live processes | `encodeInstanceRecord`, `listLiveInstances` (`services/instanceRegistry.ts`). The record already carries one capability, `relayPermit` |
| Policy saves | three writers: `routes/softwarePolicies.ts`, `manage_software_policy` (`services/aiToolsCompliance.ts`), `manage_software_policies` (`services/aiToolsPolicyPrereqs.ts`) |
| Page | `titles/policyListActions.tsx`, `titles/defaultListNotes.ts`, `removal/titleRemovalActions.tsx`, `PolicyForm.tsx`, `ComplianceDashboard.tsx`, `RemediateConfirmDialog.tsx` |

## Global constraints

- **Approve is harmless (§3).** Every wave keeps the claim: with the same inventory, service states and deciding policy,
  each finding after an Approve existed before it.
- **Release 1 fills no array.** Until A10 no code path puts an entry into `approved` or `denied`. Tests write the rows
  themselves.
- **Refuse when unknown.** A server that cannot tell whether every server is new enough stores nothing.
- **No switch.** No environment variable, no setting, no flag starts or stops this feature (D4).
- **All or nothing.** The rules, the link, the assignment and the cancelled uninstalls of one action commit together. A
  catch around a query wraps the query in `withDbTransaction`, with the catch outside it (`docs/agents/tenancy-rls.md`).
- **One definition per question.** "Does it remove by itself" stays in `softwarePolicyRemovalArming.ts`, "which policy
  decides" stays in the resolver, "is this rule the same" is `softwareRuleIdentity` (contract).
- **Lock order.** The organization's advisory lock (`takeDefaultListsLock`), then `software_policies` rows, then
  configuration policy rows, links and assignments, then commands in id order, then compliance rows in id order.
- **Rows stay inside.** Every query keeps its organization and site conditions. Site-limited callers may not use the
  inventory actions, as today (`canMutateOrgWideGovernance`). A new statement runs in the caller's context, or in the
  worker's system context with the device's organization in its condition.
- **A possible security gap is never described** in a PR, an issue or a file here. Hand it to the maintainers privately.
- Mutations go through `runAction`. New controls have a `data-testid`. A new or changed English key changes in all eight
  locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- Public repository: no customer or person names, hosts or environment details.
- **Every PR** targets `main` and closes only its own wave issue. A web PR carries the statement of
  `docs/agents/ui-coherence.md` §6.

## The contract

### Rule lists

```ts
// packages/shared/src/validators/softwarePolicyRules.ts
export const SOFTWARE_RULE_LISTS = ['software', 'approved', 'denied'] as const;
export type SoftwareRuleList = (typeof SOFTWARE_RULE_LISTS)[number];
/** The one mode that may hold the list. `software` is valid in every mode. */
export const MODE_ONLY_RULE_LISTS = { approved: 'blocklist', denied: 'allowlist' } as const;

// softwarePolicyRuleSchema gains: since?: string (ISO instant). Answers show it. A value in a request is never stored.
export function ruleKeyModeIssues(
  mode: SoftwarePolicyRuleMode, rules: ReadonlyArray<Record<string, unknown>>, list?: SoftwareRuleList,  // default 'software'
): Array<{ index: number; key: string }>;
export function ruleListModeIssues(mode: SoftwarePolicyRuleMode, rules: Record<string, unknown>): SoftwareRuleList[];
```

| Key | `software` | `denied` | `approved` |
|---|---|---|---|
| `permittedOnly` | allowlist | refused | refused |
| `autoRemove` | blocklist | yes | refused |
| `since` | set by the server on a blocklist | set by the server | none |

```ts
// services/softwarePolicyRuleLists.ts — new, pure, no database
export type StoredRule = Record<string, unknown>;
export function readRuleList(rules: unknown, list: SoftwareRuleList): StoredRule[];      // keeps unknown keys
/** Everything that decides what a rule matches: name, vendor, both versions, catalog item, literalName. */
export function softwareRuleIdentity(rule: StoredRule): string;
/** The rules a save stores. A list that the request leaves out keeps its stored value. */
export function mergeRuleLists(stored: unknown, requested: Record<string, unknown>, mode: SoftwarePolicyRuleMode): StoredRules;
/** `since` = now on a denying rule whose identity is new; else the stored one; a client's value is dropped. */
export function stampDenialsSince(stored: unknown, next: StoredRules, mode: SoftwarePolicyRuleMode, now: Date): StoredRules;
/** An identity in `approved` or `denied` that the stored list lacks. */
export function addsListEntries(stored: unknown, next: StoredRules): boolean;
/** True when one installed title could match both. Two wildcards that may overlap count as true. */
export function rulesCanMeet(a: StoredRule, b: StoredRule): boolean;
/** The first denial and required rule that can meet, or null. */
export function requiredAndDenied(rules: StoredRules): { denied: StoredRule; required: StoredRule } | null;
```

### Findings

```ts
// SoftwarePolicyViolation, additions; every one optional, because stored findings lack them
software?: { …; catalogId?: string | null };
rule?: { …; list?: 'software' | 'denied'; vendor?: string; literalName?: boolean; since?: string };

// services/softwarePolicyService.ts
export function evaluateSoftwareInventoryDetailed(
  mode, rules, inventory, options?: { isArmed?: (rule: SoftwarePolicyRuleDefinition) => boolean },
): { violations: SoftwarePolicyViolation[]; matchedRules: ReadonlySet<SoftwarePolicyRuleDefinition> };  // was matchedRuleNames
```

- Allowlist: a title that matches `denied` is `unauthorized`, critical, whatever else matches and also with
  `allowUnknown`. The rest does not change. `approved` is not read.
- If several denials match, the finding stores an armed one; among those, the one with the latest `since`.
- A finding on an unnamed title of a strict allowlist has no `rule`.
- `violationFingerprint` of `unauthorized` stays name and version, so stored finding times stay.
- `matchArmedUninstallViolations` returns a finding with a `rule` only if a rule with the same list and identity is still
  there, is armed (itself or through the whole policy), and matches the installed vendor, version and catalog item. A
  finding without a `rule` needs the whole policy. A finding on a blocklist that lacks `rule.list` was stored before
  release 1 and waits for the next pass.

### Waiting time

```ts
// services/softwareRemovalWait.ts — new, pure
export interface RemovalWait { gracePeriodHours: number; inForceSince: Date | null }
/** The latest of the rule's `since`, the finding's `detectedAt` and `inForceSince`, plus the grace period. */
export function removalDueAt(violation: SoftwarePolicyViolation, wait: RemovalWait): Date;
export function dueForRemoval<V extends SoftwarePolicyViolation>(violations: readonly V[], wait: RemovalWait, now: Date): V[];
```

### Server features

One contract for this feature and for the deployment windows. The windows plan has the same text.

```ts
// apps/api/src/services/serverFeatureNames.ts (imports nothing; serverFeatures.ts exports all of it again)
export const SERVER_FEATURES: readonly ServerFeature[];              // what every process of this version can do
export type ServerFeature = 'policy_window' | 'software_list_answers'; // each feature adds its own name in its own wave
export const FEATURE_QUEUES: Record<ServerFeature, { atLeastOne: readonly string[]; ifAny: readonly string[] }>;
/** BullMQ worker `name`: `features:a,b`, no spaces; undefined with no feature. */
export function featureWorkerName(): string | undefined;

// apps/api/src/services/serverFeatures.ts
export type FeatureSupport = { ok: true } | { ok: false; reason: 'old_process' | 'no_process' | 'no_worker' | 'unreadable' };
/** Asks the running processes now. Never throws. */
export function readFeatureSupport(feature: ServerFeature): Promise<FeatureSupport>;
/** The software deployment scheduler's tick, once a minute, first, in its own try. Never throws. */
export function noteFeatureSupport(): Promise<void>;
/** The note has been true for 120 s or more, was checked at most 180 s ago, and readFeatureSupport is ok now. Never throws. */
export function serverFeatureReady(feature: ServerFeature): Promise<FeatureSupport | { ok: false; reason: 'too_soon' }>;
```

- **Clock:** every time in the note and every comparison uses the Redis command `TIME`, so clocks of different machines do
  not matter. No function takes a time.
- **API processes:** the instance record gets `features: [...]`; an older record or a bare token reads as none. At least one
  live record, and each one names the feature.
- **Job processes:** the name is read from `rawname` of `Queue.getWorkers()`, after `:w:`. A client without a name is an
  older process. A Redis that refuses `CLIENT LIST` is `unreadable`. An entry of another Redis database number than our
  own is ignored; one without a readable `db` counts.
- **Queues:** `policy_window`: at least one worker on each of `stale-command-reaper` and
  `software-deployment-scheduler`. The second one because a process whose `staleCommandReaper` fails to start closes
  that worker and reaps on a timer: an old process with `BREEZE_ROLE=worker` in that state would be in neither list.
  `software_list_answers`: at least one worker on each of `software-compliance`, `software-remediation`,
  `action-intents`; if there are any, `flow-runs` and `ai-agent`. All of these workers have `placement: 'global'` in
  `services/workerRegistry.ts`, so the same processes start them. Every worker on a listed queue must name the feature.
  A source test holds that every queue in `FEATURE_QUEUES` has a worker that passes `featureWorkerName()`, and that
  every name fits a Redis client name (`^[a-z][a-z0-9_]{0,40}$`).
- **Note:** one Redis hash per feature, `server-feature:<name>`, with `since` and `checkedAt`, expiring after 10
  minutes. Deleted when a check fails. A gap of more than 180 s between two checks starts `since` again. The note is
  written when a tick starts, and one tick can handle up to 200 deployments one after another. With one worker process,
  a tick longer than 180 s makes the feature `too_soon`. So the wave that names the first feature also writes the note
  between two deployments of a tick, at most once a minute.
- **Deadline:** every read ends after 3 seconds and is then `unreadable`.
- With an empty `SERVER_FEATURES` nothing is read from Redis. Tests use an invented name, passed to inner functions that
  take a plain string. Two tests expect the empty list and change with the first feature: `with an empty SERVER_FEATURES
  nothing is read from Redis` in `serverFeatures.test.ts`, and `reads a record that names features` in
  `agentCommandRelayPermit.integration.test.ts`.

### Answers and questions of the inventory actions

| Code | Status | When | Release |
|---|---|---|---|
| `SOFTWARE_POLICY_WOULD_NOT_APPLY` | 409 | Deny, and no default list would decide a device | as today |
| `SOFTWARE_DEFAULT_LIST_OFF` | 409 for the whole request | only a switched-off list could take the answer | 1 |
| `SOFTWARE_ANSWER_NOT_STORABLE` | 409 | an approval that only `approved` could hold, or a policy save that adds an entry to an array: "This version cannot store this answer yet." | 1; gone in 2 |
| `SOFTWARE_MANAGED_BY_POLICY` | 409; in bulk a skip per title | §4.7 | 1 |
| `SOFTWARE_TITLE_REQUIRED` | 409; in bulk a skip per title | Deny, and another required rule covers the title (§4.3); also a policy save | 1 |
| `SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED` | 409 + `takeover`, `confirmCode` | §4.2 | 1 |
| `SOFTWARE_DENY_OTHER_VENDORS` | 409 + `titles`, `confirmCode` | Deny of a row without a vendor (§4.5) | 1 |
| `SOFTWARE_LIST_ANSWERS_NOT_READY` | 409 | an array would be filled and `serverFeatureReady` is not ok | 2 |

```ts
// packages/shared/src/types/softwareListAnswers.ts — new
export interface SoftwareListTakeover {
  displaced: Array<{ name: string | null; partnerWide: boolean; deviceCount: number }>;
  gainedDeviceCount: number;
  futureDevices: boolean;                     // the rank would also hold for a device that is not there yet
  storedRuleCount: number;                    // rules that come into force with it
  removing: { count: number; rules: Array<{ name: string; vendor: string | null; waitHours: number }> };   // at most 50 named
}
/** Beside the body of approve, deny, keep removing and bulk. One code per question that was answered yes. */
export interface SoftwareListConfirm { takeover?: string; otherVendors?: string }
export interface SoftwareListReach { decidedElsewhere: number; by: Array<{ name: string | null; deviceCount: number }> }
```

`confirmCode` is a SHA-256 over the canonical state of §4.2. It is no secret and no permission: the server computes it
again and compares.

### Remediate

`GET /software-policies/:id/remediate/preview` gains `targets: Array<{ deviceId; titles: Array<{ name; vendor; version }> }>`
for every device. `POST /:id/remediate` takes `targets` in place of `deviceIds`. With `deviceIds` alone, or with neither,
the server stores the findings of that moment. Limits: 500 devices, 1,000 titles per device, 20,000 titles per request.

## Corrections to the spec and decisions made here

| # | Point | This plan |
|---|---|---|
| K1 | The status row of a device and a policy stays when the policy no longer decides the device | Two columns, `in_force_since` and `out_of_force_at` (A5). Null in the first means "in force since before the upgrade" and is not counted |
| K2 | A list that goes out of force and back between two compliance passes | Accepted, ruled 2026-12-27. It is seen only if a write of this feature or a switch-off caused it. Otherwise the wait runs on. A pass runs every 15 minutes |
| K3 | A rule's `autoRemove` is turned on | `since` stays, because the rule matches the same. A changed name, vendor, version or catalog item is a new denial |
| K4 | Vendors in the Remediate list | Today's preview has name and version only. The finding holds the vendor, so the list gets it |
| K5 | Many devices, long lists | The caps under "Remediate". Above them the preview says so, and the person narrows the devices |
| K6 | Who builds the check of the running servers | Ruled 2026-12-27: A1 of this plan, for both features |
| K7 | `serverFeatureReady` for a feature that this version does not name | `old_process`, without a read from Redis: this process is itself too old |

## Releases and compatibility

**Rule: release N reads and keeps the arrays, N+1 fills them.** N holds A1 to A9 and W1 to W3, N+1 the rest. A10 merges only
when a release that names `software_list_answers` is tagged. If N is cut between two waves, nothing breaks: the feature
is named by A9, the last API wave.

A7 ships in one release with W2, and A9 with W3.

| Servers and pages at the same time | What happens |
|---|---|
| N−1 and N | N fills nothing. Both find the same titles. A pass of N−1 stores findings without `rule.list`; N removes such a title after its own next pass. N−1 sets no `in_force_since`, so that part of the wait is not counted |
| N−1 and N, Remediate | N−1 may take the order and does not know its titles. It removes every finding on the device, as today |
| N and N+1 | N+1 may fill the arrays. N finds, checks, keeps and shows them. A new answer that needs an array is refused on N with `SOFTWARE_ANSWER_NOT_STORABLE` |
| N−1 and N+1 (a skipped release, or a service left behind) | the arrays stay empty: 409 `SOFTWARE_LIST_ANSWERS_NOT_READY`. Everything else works |
| N+1 alone | ready a few minutes after the start |
| Back from N+1 to N | everything stored keeps its effect. New answers that need an array are refused |
| Back to N−1 after an array was filled | not supported; the table in §5 "Rollback" |
| Old page, new server | §5, last paragraph |
| New page, old server | The page sends `confirm` and `targets`; the old server drops them. The page keeps `deviceIds` beside `targets`, so the order holds the same devices. The policy page sends an array only if the policy it read had one, or the server's answer names the array (W1, W4) |

## Waves

| Wave | Release | Content | Needs | Size |
|---|---|---|---|---|
| A1 | N | One shared check of the running servers, for both features. Alone and first | — | M |
| A2 | N | The three rule lists: schema, readers, saves, `since` | A1 | M |
| A3 | N | What a list removes by itself counts `denied` | A2 | M |
| A4 | N | Findings with their rule; the uninstall needs that rule | A2 | M |
| A5 | N | Waiting time per title (migration) | A4 | M |
| A6 | N | A Remediate order covers the titles the person saw (migration) | A4 | M |
| A7 | N | Approve records and nothing else; "Remove" and the page status read all lists | A4 | M |
| A8 | N | Two questions a Deny needs: who would lose devices, what does Breeze manage | A3, A6 | M |
| A9 | N | Deny as one unit; names the feature | A5, A7, A8 | L |
| W1 | N | Policy page keeps the arrays; Remediate sends its titles | A8 | S |
| W2 | N | What an Approve did | A7 | S |
| W3 | N | The two questions, for one row, many rows, all matching and "keep removing" | A9, W2 | M |
| A10 | N+1 | Approve and Deny fill the arrays | N tagged | M |
| A11 | N+1 | "Keep removing" in an organization with an allowlist | A10 | M |
| W4 | N+1 | Both lists in the policy editor | A10, W1 | M |
| W5 | N+1 | Words, documentation, release notes, end to end | A11, W3, W4 | M |

```text
Release N    A1 ─► A2 ─┬─► A3 ─────────────────┐
                       └─► A4 ─┬─► A5 ─────────┼───────┐
                               ├─► A6 ───────► A8 ───► A9 ──► W3
                               │               └─► W1  ▲      ▲
                               └─► A7 ─────────────────┘      │
                                   └─► W2 ────────────────────┘
── tag N ──────────────────────────────────────────────
Release N+1  A10 ─┬─► A11 ──────┐
                  └─► W4 ───────┴─► W5
```

### What may run together, and why it does not meet in a file

| Together | Why |
|---|---|
| A3, A4 | `softwarePolicyRemovalArming.ts`, `softwarePolicyAuthorization.ts` and the saves, against `softwarePolicyService.ts` and the delivery check |
| A7, and one of A3, A5 or A6 | the default list writer, inventory reads and `softwareRemoval/refusals.ts`, against the workers |
| W1, W2 | `PolicyForm.tsx`, `ComplianceDashboard.tsx`, `RemediateConfirmDialog.tsx` against `titles/` |
| A11, W4 | `softwareKeepRemoving.ts` against the policy form |

| Must not run together | They meet in |
|---|---|
| A2, A3 | `routes/softwarePolicies.ts`, `aiToolsCompliance.ts`, `aiToolsPolicyPrereqs.ts` |
| A2, A4 | `softwarePolicyService.ts` (`normalizeSoftwarePolicyRules`) |
| A1, any other wave | it runs alone: it changes six workers, the scheduler and the instance registry |
| A5, A6 | `softwareRemediationWorker.ts` (`processRemediateDevice`), `db/schema/softwarePolicies.ts` |
| A3, A5 | the three saves (A5 marks a policy that is switched off) |
| A3, A6 | `routes/softwarePolicies.ts` |
| A5, A8 | `softwareRemediationWorker.ts` |
| A6, A8 | `softwareRemediationWorker.ts`, `softwarePolicyRemediationPreview.ts` |
| A7, A9, A10 | `softwareInventoryDefaultLists.ts`, `softwareInventoryPolicy.ts`, `softwareInventoryTargets.ts` |
| A7, A8 | `softwareRemoval/refusals.ts` |
| W2, W3, W5 | `titles/policyListActions.tsx` |
| any two web waves | `policies.json` in eight locales: each wave adds one block under its own prefix, so a rebase is a plain text merge |

### Registrations and reviews

| Wave | Migration | Export or tenancy registration | Security review |
|---|---|---|---|
| A1 | none; the note is in Redis | none | no |
| A2 | none: `rules` is an existing column | none | short: an input of three writers |
| A3 | none | none | **yes**: when a write needs `devices.execute` and MFA |
| A4 | none | none: `violations` is an existing column | **yes**: what an automatic uninstall may act on |
| A5 | **yes**: `software_compliance_status` gets `in_force_since` and `out_of_force_at`, both `timestamptz`, null | none expected: the table has no `org_id` and is in no org-cascade list. It is in the device lists already. The contract suites confirm it | **yes**, short: when a removal starts |
| A6 | **yes**: `software_remediation_requests` gets `titles jsonb`, null | **yes**: `titles` in `excludedOpen` of the table's entry in `services/tenantExportPolicyRegistry.ts`. Cascade, merge and device lists have the table already | **yes**: what a person's order covers |
| A7 | none | none | **yes**: which checks an Approve runs |
| A8, A9 | none | none | **yes**: a question must not replace a permission; who may see a policy's name |
| A10, A11 | none | none | **yes**: a Deny and "keep removing" can arm a removal on an allowlist |
| W1 to W5 | none | none | no: the page adds no permission. The server decides |

Both migrations follow `apps/api/migrations/README.md`: named to sort after the newest file on `main` (at the time of
writing `2027-03-02-130100-billing-work-recovery.sql`, so check again), `ADD COLUMN IF NOT EXISTS`, no `BEGIN`, no rows
written. A new column needs no new policy: both tables have forced row security.

### How each wave proves that rows stay inside the organization and the caller's sites

Every new integration suite uses one fixture: two partners, two organizations under the first, two sites, and a
site-limited person (`__tests__/integration/softwareListAnswers.fixtures.ts`, made by A2).

| Wave | Proof |
|---|---|
| A1 | Reads no tenant row. A source test: `serverFeatures.ts` does not import `db` |
| A2, A3 | The three saves in organization A leave the rows of B and of the partner byte for byte. A site-limited person gets the refusal of today |
| A4, A5 | A pass over a partner-wide policy writes status rows only for its devices, and the new columns of another policy's rows do not move. `softwareComplianceStatusRls` runs again with the new columns |
| A6 | An order for a device of another organization or site is refused whole. `titles` holds only that device's findings. `softwareRemediationRequestsRls` runs again: the row is visible to its owner alone |
| A7, A10 | Approve in A: the rules, links, assignments, commands and findings of B, of the partner and of the managed policies are the same before and after. A site-limited person is refused |
| A8 | The counts hold only devices of the chosen organization. A caller at organization level sees a policy's name only where row security lets them read the policy |
| A9 | As A7, for Deny, with yes and without. A code from organization B does not open a write in A |
| A11 | As A9, plus: no command for a device outside the organization |
| W1 to W5 | The request tests keep the organization and site that the page sends today. The question goes back to the organization in which it was asked, also after the switcher moved |

## Test commands

```bash
cd packages/shared && npx vitest run src/validators/softwarePolicyRules
cd apps/api && npx vitest run src/services/software src/routes/software src/jobs/software      # paths are substrings
cd apps/api && npx vitest run src/services/aiToolsCompliance src/services/aiToolsPolicyPrereqs src/services/aiToolsSoftware
cd apps/api && npx vitest run contract                                                         # every contract test
cd apps/web && npx vitest run src/components/software src/lib/__tests__ src/locales
pnpm test-stack up                                                                             # real Postgres and Redis
cd apps/api && npx vitest run -c vitest.integration.config.ts src/__tests__/integration/software
pnpm db:check-drift                                                                            # A5, A6
pnpm test-stack down
pnpm pre-pr                                                                                    # directly, last, before every PR
```

- Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite. Check the file count that Vitest prints
  (`docs/agents/testing.md`).
- The export and cascade suites (A6) fail only under **Integration Tests**: run `tenant-export-policy`,
  `tenantExportErasure` and `tenantCascade` with the integration config before the PR.

---

## A1 — One shared check of the running servers

This wave runs alone and first, in release N. It builds the module for both features, **names no feature** and registers the
queues of both. The deployment windows plan builds nothing of it and only adds `policy_window` to `SERVER_FEATURES`
(`services/serverFeatureNames.ts`) in its own wave.

**Files.** Create `services/serverFeatureNames.ts`, `services/serverFeatures.ts` and its test,
`__tests__/integration/serverFeatures.integration.test.ts`.
Change `services/instanceRegistry.ts` (`InstanceRecord`, `encodeInstanceRecord`, `parseInstanceRecord`),
`jobs/softwareDeploymentScheduler.ts` (the start of the tick, and the worker options), and the worker options in
`jobs/staleCommandReaper.ts` (`createWorker` only), `jobs/softwareComplianceWorker.ts`,
`jobs/softwareRemediationWorker.ts`, `jobs/intentReleaseWorker.ts`, `jobs/flowRunner.ts`, `jobs/aiAgentRunner.ts`.
`action-intents` stands in two files today: make it one constant and use it in `jobs/intentOutboxPublisher.ts` too.

`instanceRegistry.ts` imports only Redis, configuration and metrics, and the list of features must not change that. Put
`SERVER_FEATURES`, the type and `FEATURE_QUEUES` in `services/serverFeatureNames.ts`, which imports nothing, and export them
again from `serverFeatures.ts`.

1. **Record.** Red, `instanceRegistry.test.ts`: `a record names the features of this version`; `an older record and a bare
   token have none`; `a features value that is no list of texts reads as none`; `the relay permit script still reads the
   record`.
2. **Worker name.** Red, `serverFeatures.test.ts`: `features:a,b without spaces, undefined with no feature`; `reads the
   features from rawname, not from name`; `a client without a name part is an older process`; `an entry without rawname is
   unreadable` (what BullMQ gives when Redis refuses `CLIENT LIST`). Red, the source test: `every queue in FEATURE_QUEUES
   has a worker that passes featureWorkerName()`; `every feature name fits a Redis client name`; `every one of these
   workers is global`.
3. **Direct read.** Red, with an invented name: one test per `reason`; `one old API process beside two new ones is
   old_process`; `one unnamed worker beside a named one is old_process`; `one of the atLeastOne queues without a worker is
   no_worker`; `a queue of ifAny without workers is fine`; `a Redis error is unreadable and does not throw`; `a Redis that
   does not answer is unreadable after 3 seconds`; `with an empty SERVER_FEATURES nothing is read from Redis`.
4. **Note.** Red: `keeps since while the check stays true`; `a gap of more than 180 seconds starts since again`; `a failed
   check deletes the note`; `is too_soon before 120 seconds`, `with a checkedAt older than 180 seconds`, `and without a
   note`; `is not ready when the note is good and the direct read is not`; `a process with a wrong clock gives the same
   answer`. The tick calls `noteFeatureSupport` first, before it reads due deployments, in its own try: `a failed note does
   not stop due deployments`. A feature that stays refused logs its reason at most once an hour, without names of machines.
5. **Real Redis.** Red, `serverFeatures.integration.test.ts`: real workers with and without the name on one queue; the note
   with the time of Redis; and `a worker that is closing and still runs a job is not listed` (read in BullMQ 5.81; this is
   why the note must be two minutes old: longer than the 90 seconds a stopping container gets).

**May not touch.** What the scheduler claims; what the reaper does; the relay; the owner key's lifetime.

**Done when** an invented feature is ready on a stack and not ready with one old process, `SERVER_FEATURES` is empty, and
nothing else asks. **Release note:** none.

## A2 — Three rule lists that every reader and every save knows

**Files.** Create `services/softwarePolicyRuleLists.ts` with its test, `services/softwareRuleReaders.contract.test.ts`,
`__tests__/integration/softwarePolicyListAnswers.integration.test.ts` and the shared fixture. Change
`packages/shared/src/validators/softwarePolicyRules.ts`, `db/schema/softwarePolicies.ts` (types only),
`services/softwarePolicyService.ts` (`normalizeSoftwarePolicyRules`), `routes/softwarePolicies.ts` (`softwareRulesObjectSchema`,
`updateSoftwareRulesSchema`, `softwareRulesSchema`, `ruleKeyModeRefusal`, `mergeRulesUpdate`, `ruleChanges`),
`services/aiToolsCompliance.ts`, `services/aiToolsPolicyPrereqs.ts` (`mergeSoftwareRulesUpdate`,
`softwareRuleKeyModeRefusal`), `services/aiToolSchemas.ts`, `services/softwarePolicyRemovalArming.ts`
(`carriedSoftwareListRefusal`), `packages/shared/src/constants/errorCodes.ts`.

1. **Schema.** Red, `softwarePolicyRules.test.ts`: the key table of the contract, one test per cell; `approved is refused
   on an allowlist and on audit`; `denied is refused on a blocklist and on audit`; `since passes and is typed`.
2. **Pure functions.** Red, `softwarePolicyRuleLists.test.ts`: `keeps a list that the request leaves out`; `an empty list
   clears it`; `keeps unknown keys of a stored rule`; `drops a client's since`; `stamps a new or changed denial and
   keeps the since of an unchanged one`; `turning autoRemove on keeps since`; `a rule in approved gets none`. For
   `rulesCanMeet`: equal names, a wildcard and a name, two wildcards, no vendor against a vendor, two different vendors,
   version ranges that do not touch, the same catalog item under two names, a literal `*`. When it cannot tell, it says
   true.
3. **Saves.** Red, for the route and both tools (`softwarePolicies.ruleLists.test.ts`, `aiToolsCompliance.ruleKeys.test.ts`,
   `aiToolsPolicyPrereqs.softwareRuleKeys.test.ts`): `a save without the arrays keeps them`; `a save that adds an entry to
   an array is refused with SOFTWARE_ANSWER_NOT_STORABLE` (until A10); `a save that takes one out is accepted`; `a
   change of mode needs every list in the same request`; `a change to audit with an array is refused`; `a denial and a
   required rule that can meet are refused with SOFTWARE_TITLE_REQUIRED`; `a policy may hold only approved, or only
   denied`; `the audit entry counts the lists`. A policy that already holds such a pair can still be saved when the save
   does not touch the pair.
4. **Every reader is known.** Red, `softwareRuleReaders.contract.test.ts`: it finds each source file that reads
   `rules.software`, `.software` of a normalized policy, or `rules->'software'` in SQL, and compares with a list that
   gives for each file "reads all lists", or "reads one, because …". `services/pamBridge.ts` and the managed policy files
   are of the second kind. A new file without an entry is red. It also covers `apps/web/src`, where
   W1 and W4 are named as the waves that change a reader.
5. **Real rows.** Red, `softwarePolicyListAnswers.integration.test.ts`: a policy with both kinds of entry, saved through
   each writer, comes back whole; the proof of the scope table.

**May not touch.** The evaluator; the inventory writes; what a save needs a permission for.

**Done when** no save loses an array and no path fills one. **Release note:** none.

## A3 — What a list removes by itself counts the denials

**Files.** Change `services/softwarePolicyRemovalArming.ts` (`rulesArmedForRemoval`, `policyUninstallsByItself`,
`disarmsRemoval`, `willBeArmedForRemoval`, `emptyAllowlistRefusal`, `protectedAutoRemoveRefusal`; its private
`removalRuleKey` becomes `softwareRuleIdentity`), `services/softwarePolicyAuthorization.ts`,
`services/softwarePolicyUninstallCancel.ts` (`disarmedUninstallNames`), `services/configPolicyAutomaticUninstall.ts`, and
the calls in the three saves where the state they pass lacks a list.

1. **Definition.** Red, `softwarePolicyRemovalArming.test.ts`, a table of states: list strict or open × `enforceMode` ×
   `autoUninstall` × `autoRemove` on a denial × active. Among them `an open allowlist with automatic uninstall removes its
   denials`; `the same list without denials removes nothing`.
2. **More than before.** Red: `the first denial on an open, armed allowlist needs both`; `turning allowUnknown off later
   needs both again`; `an allow rule taken away or narrowed on a strict one needs both`; `a denial that a stored armed
   denial already covers needs neither`; `a shorter wait needs both`; `taking a denial away needs neither`. "Both" is
   `devices.execute` and MFA; an agent or a flow run is refused.
3. **Taking away cancels.** Red, `softwarePolicyUninstallCancel.test.ts`: `a title that leaves denied is disarmed`; `one that
   a strict list still removes, because nothing allows it, is not`. Integration, `softwarePolicyEditCancels`: the same with
   real commands.
4. **Through each door.** Red, `softwarePolicies.autoRemove.test.ts` and the two tools' tests: each switch of §4.4 alone,
   before and after the denial, without the permission and without MFA. `softwarePolicyAutomaticUninstall` (integration):
   an assignment that puts such a list into force asks for the same.
5. **Only denials.** Red: `a strict allowlist with only denials and automatic uninstall stays refused`
   (`emptyAllowlistRefusal`); `Breeze Agent in denied cannot carry autoRemove`.

**May not touch.** `softwarePolicyService.ts`; install arming (`willBeArmedForInstall`).

**Done when** the state table is green and every door has a red test that names it. **Release note:** none: no list has
denials yet.

## A4 — A finding names its rule, and only that rule removes

**Files.** Change `services/softwarePolicyService.ts` (`evaluateRuleArming`, `hasArmedRemovalRule`,
`matchArmedUninstallViolations`, `titleHasVersionRule`, `evaluateSoftwareInventoryDetailed`),
`services/softwarePolicyServiceRules.ts` (`applyServiceRules`), `db/schema/softwarePolicies.ts` (types),
`jobs/softwareComplianceWorker.ts` (`installAxisHeld` and the evaluation call), `jobs/softwareRemediationWorker.ts` (the
command's payload), `services/softwareUninstallRevalidation.ts`, `services/commandClaimEligibility.ts` (`PolicyRemovals`).

1. **Evaluator.** Red, `softwarePolicyService.test.ts`: `a denied title is critical, on a strict and on an open list`;
   `denied wins over a permitted and over a required rule`; `approved on a blocklist changes nothing`; `a policy without
   arrays gives the findings of today`, on a recorded table.
2. **Matched per rule.** Red, `softwarePolicyServiceRules.test.ts`: `a permitted rule never settles a required rule of the
   same name`; `two required rules for one catalog item settle as today`. Worker, `softwareComplianceWorker.install.test.ts`:
   `the count of install attempts is not reset by a permitted rule of the same name`.
3. **The stored rule.** Red: one test per bullet of "Findings" in the contract; `an armed rule beside an unarmed one`; `a
   version limit`; `a catalog item`; `no vendor`; `a finding from before this wave removes nothing until the next pass`.
4. **Delivery.** Red, `softwareUninstallClaimRecheck.integration.test.ts`: `the rule is gone, changed or disarmed: not
   sent`; `another armed rule still covers the title but did not make the finding: not sent`; `an older command is judged on
   the inventory of now`. The payload gains `vendor`, `catalogId` and `rule` (list and identity). That the agent ignores
   unknown payload keys is **inferred**: confirm it in `agent/` before the PR.
5. **The proof of §3, part one.** Create `services/softwareApproveHarmless.test.ts`: generated lists, modes, versions,
   service states and inventories. Here it takes the new rule sets by hand; A7 and A10 put the real plan in front.

**May not touch.** Waiting time; the order of refusals at delivery; `violationFingerprint`.

**Done when** the recorded table is unchanged. **Release note:** none.

## A5 — Each title waits for itself

**Files.** Create the migration `<date>-<time>-software-compliance-in-force.sql`, `services/softwareRemovalWait.ts` with its
test, `__tests__/integration/softwareRemovalWait.integration.test.ts`. Change `db/schema/softwarePolicies.ts`,
`services/softwarePolicyService.ts` (`upsertSoftwareComplianceStatuses`), `jobs/softwareComplianceWorker.ts`
(`readComplianceStateByDevice`, `shouldQueueAutoRemediation`, `processCheckPolicy`, `processScanPolicies`),
`jobs/softwareRemediationWorker.ts` (`processRemediateDevice`, trigger `auto`), and the three saves where they switch a
policy off.

1. **The time.** Red, `softwareRemovalWait.test.ts`: the latest of three wins, one test for each; `a rule without since`;
   `a finding without a rule`; `inForceSince null is not counted`; `a damaged time counts as now`.
2. **In force.** Red, `softwareRemovalWait.integration.test.ts`: `a new status row starts now`; `a full pass marks a device
   that the policy no longer decides`; `also when it decides none`; `the next pass that decides it starts again`; `a pass
   over some devices marks nobody`; `a policy that is switched off marks its rows, at the save and at the next scan`; `a row
   from before the migration stays null`.
3. **Only due titles.** Red, `softwareComplianceWorker.uninstall.test.ts`: `a device with one due and one waiting title is
   queued`; `with none due it is not`. `softwareRemediationWorker.test.ts`: `the automatic job uninstalls the due titles
   only`; `the attempt count does not grow for a title that waits`. The worker reads the policy, the finding and the time
   again; the job carries none of them.
4. **Never shorter.** Red, integration: `a denial of a title with an old finding waits its full time`; `an Approve or a
   Clear between two denials does not shorten the wait`; `with a grace period of 0 a new finding is removed as today`.

**May not touch.** The cooldown, the attempt limit, manual orders, the install side.

**Run.** Also `pnpm db:check-drift`, `softwareComplianceStatusRls`, and `npx vitest run src/db/migrationRlsScope`.
**Done when** nothing is removed sooner than before. **Release note:** "Breeze now counts the waiting time before an
automatic uninstall for each application on its own."

## A6 — A Remediate order covers what the person saw

**Files.** Create the migration `<date>-<time>-software-remediation-request-titles.sql`. Change
`db/schema/softwarePolicies.ts`, `services/tenantExportPolicyRegistry.ts`, `services/softwarePolicyRemediationPreview.ts`
(`readUninstalls`, `queryRemediationPreview`), `routes/softwarePolicies.ts` (`optionalDeviceIdsSchema`, the preview and
remediate routes), `jobs/softwareRemediationWorker.ts` (`consumeManualRemediationAuthorization`,
`createManualRemediationAuthorizations`, `scheduleSoftwareRemediation`, `processRemediateDevice`).

1. **Preview.** Red, `softwarePolicyRemediationPreview.test.ts`: `targets has every device and every title with its
   vendor`; `the summary fields do not change`; `above a cap it says so`.
2. **Order.** Red, `softwarePolicies.test.ts` and `.siteScope.test.ts`: `stores the confirmed titles per device`; `a title
   that is no finding of the device is dropped`; `targets and deviceIds that differ are refused`; `deviceIds alone stores
   the findings of now`; `one device outside the sites refuses all`.
3. **Worker.** Red, `softwareRemediationWorker.test.ts`: `removes only titles on the order that are still findings`; `a title
   that the deciding list allows by now stays`; `a title denied after the order stays`; `the policy no longer decides the
   device: the order ends and removes nothing`; `an order without a list (from before this wave) works as today`.
4. **Straight after an Approve.** Red, `softwarePolicyRemediationPreview.integration.test.ts`: `with stored findings from
   before the approval, the approved title stays`.

**May not touch.** Who may give an order; MFA; the lifetime of an order.

**Run.** Also the export and cascade suites, `softwareRemediationRequestsRls`, `pnpm db:check-drift`.
**Done when** the preview, the stored order and the commands name the same titles. **Release note:** "Remediate removes
the applications that its dialog listed, and nothing that was found or denied afterwards."

## A7 — Approve records an answer and does nothing else

**Files.** Change `services/softwareInventoryDefaultLists.ts` (`planDefaultListChange`, `planBlocklistTakeOff`,
`applyDefaultListChange`, `blocklistRulesStillCovering`), `services/softwareInventoryPolicy.ts`
(`writeInventoryDefaultLists`, `listWriteSuccess`), `services/softwareInventoryTargets.ts` (`defaultRuleCte`,
`alreadyApplied`), `services/softwareInventoryReads.ts` (`policyStatusCtes`), `services/softwareRemoval/refusals.ts`
(`findPolicySkips`), `services/softwareRemoval/summary.ts`, `services/softwareKeepRemoving.ts` (`titlesOnDefaultAllowlist`),
`routes/softwareInventoryBulk.ts`, `services/aiToolsSoftwareInventory.ts`, `packages/shared/src/types/bulkActions.ts`.
Create `packages/shared/src/types/softwareListAnswers.ts` and
`__tests__/integration/softwareApproveHarmless.integration.test.ts`.

1. **The plan.** Red, `softwareInventoryDefaultLists.test.ts`: `a required rule for every version stays, and the answer is
   already allowed and required`; `rules with a version or a catalog limit stay, and a permitted rule is added beside
   them`; `every denial of the title goes, from every active list`; `a wildcard denial stays and is named`; `without an
   allowlist: a denied title leaves the blocklist, any other is refused with SOFTWARE_ANSWER_NOT_STORABLE`; `a
   switched-off list is not written and is named`.
2. **No list, no link.** Red, `softwareInventoryPolicy.test.ts`: `Approve calls neither relinkDefaultList nor
   checkDefaultListPlacement`, `and asks for no removal permission`. Put the real plan in front of
   `softwareApproveHarmless.test.ts`.
3. **Another policy decides.** Red: `the answer has the number of devices and the policy` (`SoftwareListReach`), read with
   the resolver as `checkDefaultListPlacement` does.
4. **A person's own removal goes on.** Red: `the automatic uninstalls that are not sent are cancelled, those of a person are
   counted in the answer` (`waitingRemovals`). On a strict allowlist that removes by itself, too.
5. **What the page and "Remove" read.** Red, `softwareInventoryReads.test.ts` and
   `softwareInventoryStatusFilter.integration.test.ts`: `denied reads blocked, approved reads allowed`; `a wider denial (a
   wildcard, or no vendor) makes the row blocked`, in the list, its count, the filter and "all matching"; `a versioned
   rule reads as today`. `softwareRemoval/preview.test.ts`: `a denial is asked before an approval`; `approved on a blocklist
   is a skip`. The wildcard match in SQL must equal `matchesRuleName`: a shared case table runs in both. Check the plan of
   the query on a large inventory before the PR.
6. **Real rows.** Red, `softwareApproveHarmless.integration.test.ts`: every integration row of the first table in §3 that
   release 1 can store, single and bulk; Approve and Deny at the same time, which end in one consistent list.

Change on purpose, one by one: the cases of `softwarePolicyTie`, `softwareInventoryBulk`,
`softwareInventoryDefaultAssignment` and `softwareInventoryDefaultLinkSavepoint` that expect Approve to create, link or be
refused.

**May not touch.** Deny; `checkDefaultListPlacement`; the evaluator.

**Done when** no Approve writes a link, an assignment or a policy row that did not exist. **Release note:** "Approving an
application no longer creates an allowlist. An organization that wants a strict allowlist creates one under Software
policies."

## A8 — Who would lose devices, and what does Breeze manage

No caller uses the first half yet. The second half changes the three removals.

**Files.** Create `services/softwareListTakeover.ts`, `services/softwareManagedTitles.ts` with tests, and
`__tests__/integration/softwareListTakeover.integration.test.ts`. Change `services/softwareRemoval/refusals.ts`
(`findManagedDevices` moves to the new file and is exported from here), `services/softwarePolicyRemediationPreview.ts`,
`jobs/softwareRemediationWorker.ts`, `services/softwareUninstallRevalidation.ts`.

```ts
export type ListTakeover = { ask: false } | { ask: true; facts: SoftwareListTakeover; confirmCode: string; gainedDeviceIds: string[] };
export async function readListTakeover(tx, input: {
  orgId: string; action: 'deny' | 'keep_removing'; titles: SoftwareTitleKey[]; list: DefaultListRow | null;
}): Promise<ListTakeover>;
export async function managedTitlesInOrg(orgId: string, titles: SoftwareTitleKey[]): Promise<Map<string, { configPolicyName: string | null }>>;
```

1. **The facts.** Red, `softwareListTakeover.integration.test.ts`: each row of the case table in §4.2; `a new list that takes
   over nothing does not ask`; `a list that decides the same devices does not ask`; `an assignment for a role or system
   without a device asks`; `an organization without devices`; `a child policy that inherits the link`; `a second assignment
   of the same configuration policy, at a site`; `at organization level, under a partner-wide policy`; `the rules that
   would remove by themselves are named with their wait`.
2. **The code.** Red: one test per item of "What the code covers" that changes it; `a new device that changes nothing does
   not`; `another organization, other titles or another action change it`; `the order of rows does not`.
3. **Managed software.** Red, `softwareManagedTitles.test.ts` and `softwareRemediationWorker.managed.test.ts`: `a wildcard
   denial leaves the managed title alone in the automatic uninstall, in Remediate and at delivery`; `only on the devices
   where the managed policy installs it`; `the managed policy is switched on after the denial`; `the preview says that
   Breeze manages it`. The finding stays.

**May not touch.** The resolver's order; the managed policies; `checkDefaultListPlacement`'s answers.

**Done when** the facts are right for every case, on real rows. **Release note:** "Breeze no longer removes software that
a Security agents setting installs on the same device."

## A9 — Deny is one unit, and asks

**Files.** Change `services/softwareInventoryPolicy.ts` (`writeInventoryDefaultLists`, `ensureDefaultConfigPolicyLink`,
`relinkDefaultList`, `linkNotWritten`), `services/softwareInventoryDefaultLists.ts`, `services/softwareKeepRemoving.ts`
(`denyAndArm`, `keepRemovingTitles`), `services/softwareInventoryTargets.ts`, `routes/softwareInventory.ts`,
`routes/softwareInventoryBulk.ts`, `routes/softwareInventoryRemoval.ts`, `packages/shared/src/validators` (the bodies gain
`confirm`), `services/aiToolsSoftwareInventory.ts`, `services/aiToolSchemasSoftware.ts`, `services/approvalCardDetail.ts`,
`services/actionIntents/intentService.ts` and `effectDigest.ts` (the entry of `manage_software_inventory`),
`services/serverFeatureNames.ts` (only the name `software_list_answers`). Create
`__tests__/integration/softwareDenyUnit.integration.test.ts`.

1. **One unit.** Red, `softwareDenyUnit.integration.test.ts`: `a refused link stores no rule`; `a failed link stores no rule`;
   `the same for keep removing, with enforcement and the flag`. The success answer with `defaultConfigPolicyLink` goes; the
   field stays in the types while an old page may read it.
2. **The question.** Red: `nothing is written without the code`; `with it, everything`; `a device, a rule, a switch, a link
   or an assignment that changes in between brings a new question`; `the state is judged again after the write and before
   the commit`; `yes does not replace the permission for executable rules, removal or assignments`. The judged rows are
   locked in the order of the global constraints. Red: `two Denies and an Approve at the same time do not deadlock`.
3. **Refusals.** Red: `SOFTWARE_DEFAULT_LIST_OFF`; `SOFTWARE_TITLE_REQUIRED` for a wildcard, a rule without a vendor and a
   shared catalog item; `SOFTWARE_MANAGED_BY_POLICY`. In bulk the last two skip
   their title and the others are written; the first is about the list and refuses the request. When no
   list would decide a device: as today.
4. **What the rule covers.** Red: `every allow rule of the title goes, required ones too`; `a denial with a version limit stays
   with its flag, and a new rule covers the rest`; `the new rule has since`; `a row without a vendor, and the name with a
   vendor in the inventory: SOFTWARE_DENY_OTHER_VENDORS with those rows`.
5. **In force.** Red: `the devices the list gained start their wait now` (`gainedDeviceIds`, `in_force_since`).
6. **The assistant.** Red, `aiToolsSoftwareInventory` tests: `it gets the facts and shows them`; `the approval card names the
   policies, the devices and the rules that would remove software`, for deny and for remove with `keepRemoving`; `the code
   is part of what the person approved, and another code needs another approval`; `a confirm code in the input
   of the tool is accepted only from an approval by a person`; `an agent or a flow run is refused`.
7. **Name the feature.** Add `software_list_answers` to `SERVER_FEATURES` in `services/serverFeatureNames.ts`. Red,
   `serverFeatures.test.ts`: `this build names it`. If it is the first feature, the two tests of the contract that expect the
   empty list change here. Check first that A2 to A8 are on `main`.

**May not touch.** Filling an array; "keep removing" where the Deny would need `denied`: refused as today.

**Done when** no Deny leaves a rule without its link, and every takeover was confirmed. **Release note:** "Denying an
application asks first when it would change which software policy decides a device, or start removals that are already
stored. If the denial cannot be put into force, nothing is saved." Also here, as the first line of the upgrade notes: the
text for operators in §5.

## W1 — The policy page keeps what it does not show

**Files.** Change `PolicyForm.tsx`, `ComplianceDashboard.tsx`, `RemediateConfirmDialog.tsx`, the locales.

1. Red, `PolicyForm` tests: `a policy with only approvals or only denials can be saved`; `the form names the numbers of
   both` (as the executable rules note does); `a change of mode with an array explains why it is not possible here`.
2. Red, `ComplianceDashboard.test` files: `a save sends no array that the person did not edit`.
3. Red, `RemediateConfirmDialog.test.tsx`: `sends targets and deviceIds of the preview it showed`; `with an old server, only
   deviceIds`; `shows titles that Breeze manages as left out`.

**May not touch.** `titles/`, `removal/`. **Run.** The web command. **Done when** a policy with arrays that the API test wrote
survives a save from the page. **Browser:** the policy editor and the Remediate dialog, light and dark. **Release note:**
in A6.

## W2 — What an Approve did

**Files.** Change `titles/policyListActions.tsx`, `titles/defaultListNotes.ts`, `softwarePolicyCompetitors.ts`, the locales.

1. Red, `policyListActions.test.tsx`: one toast for each answer of A7: recorded; already allowed and required; only taken off
   the blocklist; another policy decides on N devices; still denied by a rule; a person's removal is waiting on N devices,
   with a link to it; a switched-off list still holds the title. `an answer without the new fields reads as today`.
2. Red: the same for many titles, as one toast with counts, and `the refusal SOFTWARE_ANSWER_NOT_STORABLE says what to
   do`.

**May not touch.** Deny. **Browser:** one title, five titles, all matching. **Release note:** in A7.

## W3 — The two questions

**Files.** Create `titles/ListTakeoverDialog.tsx` with its test. Change `titles/policyListActions.tsx`,
`removal/SoftwareRemovalDialog.tsx`, `removal/titleRemovalActions.tsx`, `removal/keepRemovingResult.ts`, the locales.

1. Red, `ListTakeoverDialog.test.tsx`: `names each policy with its devices`; `a policy without a visible name reads "another
   policy"`; `lists the rules that would remove software, with their wait, first`; `says "and N more"`; `Cancel sends
   nothing`.
2. Red, `policyListActions.test.tsx`: `yes repeats the same request with the code`; `a second, different question replaces the
   first and needs its own yes`; `the write goes to the organization in which it was asked`; `another filter, site or
   organization drops the question`; both questions after each other; one title, many, all matching.
3. Red, the removal tests: `"keep removing" asks in its own dialog and does not lose what was chosen`.
4. A refusal that names a policy shows the name and where to change it, for the four refusals of A9.

It is a confirm in the sense of `docs/agents/ui-coherence.md`: use `ConfirmDialog`, focus on Cancel. **May not touch.** The
API. **Done when** no 409 of the contract reaches a person as a plain error. **Browser:** each question, keyboard only.
**Release note:** in A9.

## A10 — The arrays are filled

**Merges only when a release that names `software_list_answers` is tagged.** Check the tag and its `SERVER_FEATURES`.

**Files.** Change `services/softwareInventoryDefaultLists.ts`, `services/softwareInventoryPolicy.ts`,
`services/softwareInventoryTargets.ts` (`alreadyApplied`), the three saves (the refusal of A2 becomes the check),
`routes/softwareInventoryBulk.ts`, `services/aiToolsSoftwareInventory.ts`, `services/softwareKeepRemoving.ts` (one refusal). Create
`services/softwareListAnswersReady.ts` and `__tests__/integration/softwareSideBySide.integration.test.ts`.

```ts
/** null = go on. Call it before the lock, and again inside the transaction before the first write. */
// It asks serverFeatureReady('software_list_answers') and takes no time.
export async function listAnswersNotReady(): Promise<{ status: 409; body: { error: string; code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' } } | null>;
```

The second check runs inside the transaction, so a silent Redis could hold the row locks for as long as a check may take
(3 seconds). A10 gives this second check its own limit of 1 second and refuses the request when it is over, with the same
409. Red: `a Redis that does not answer inside the transaction refuses after 1 second, and nothing is stored`.

1. **The table of §4.1.** Red, `softwareInventoryDefaultLists.test.ts`: every cell; `every active default list gets the
   answer`; `Clear takes it off both arrays`; `Approve without any list creates a Default Blocklist with only approved,
   assigned to nothing`; `Deny where only the allowlist decides goes to denied`.
2. **Not ready.** Red, one test per reason, `too_soon` too: `Approve, Deny, bulk, all matching, a policy save and both
   tools store nothing`; `Clear, an Approve that needs no array, and a save that leaves the arrays alone do not ask`;
   `the text names no machine`. An Approve that both takes a title off and fills an array is refused whole.
3. **Side by side.** Red, `softwareSideBySide.integration.test.ts`: the ruling itself: five titles approved, three denied, in
   both orders, in an organization with a blocklist, with a strict allowlist, with an open one, with none; a compliance
   pass; the findings are the denied titles, and on a strict list the unnamed ones as before. Then the whole first table
   and the second list of §3, except "keep removing".
4. **Two releases.** Red: `what N+1 stores, N reads`: the evaluator, status, arming and saves of N run on recorded rows. N's
   code is on `main`, so this is the suite of A2 to A7 on these rows. `the rules without the arrays, as an older server
   sees them, give no new finding after an Approve`.
5. **Permissions.** Red: `a Deny on an armed allowlist needs devices.execute and MFA`, single, bulk and assistant.
6. **"Keep removing" waits for A11.** It calls the same Deny and then turns enforcement on for the list that comes back. Red,
   `softwareKeepRemoving.test.ts`: `where the Deny would go to denied it is refused before anything is written, and enforcement
   stays as it was`, with today's `SOFTWARE_POLICY_WOULD_NOT_APPLY`. A11 takes this refusal out.

Change on purpose: the cases that expect `SOFTWARE_ANSWER_NOT_STORABLE`, and the last cases of `softwarePolicyTie`.

**May not touch.** The evaluator, arming, waiting, the question: they are ready since N.

**Done when** both orders work on every kind of list, and nothing is stored while one server is old. **Release note:** "You
can approve some applications and deny others in the same organization. A denial wins. Right after an update these
answers can take a few minutes to become available."

## A11 — "Keep removing" next to an allowlist

**Files.** Change `services/softwareKeepRemoving.ts` (`planRuleFlags`, `denyAndArm`, `keepRemovingTitles`,
`stopRemovingTitles`, `rulesStillKeepRemoving`, `otherFlaggedTitles`, `newlyArmedTitles`), `services/softwareRemoval/summary.ts`,
`services/softwareRemoval/preview.ts` (`keepRemovingCoverage`), `services/softwareInventoryTargets.ts` (`keeps_removing`), `routes/softwareInventoryRemoval.ts`,
`services/aiToolsSoftwareInventory.ts`.

1. Red, `softwareKeepRemoving.test.ts`: `the flag goes on the rule in denied`; `refused when turning enforcement on would also
   install something, or remove any other title: an unnamed one on a strict list with automatic uninstall, another flagged
   denial`, with `KEEP_REMOVING_WOULD_ARM_LIST`; `an approved title is refused, also when the approval is on a blocklist`;
   `Stop removing finds the rule in either list`; `the status line and the preview's coverage read it from either list`.
2. Red, `softwareKeepRemoving.integration.test.ts`: `on an open allowlist the title is removed and an unnamed one stays`; `the
   same permission and MFA as on a blocklist`; `not ready: nothing stored, enforcement unchanged, no removal run`.
3. Red, `softwareKeepRemovingRestart`: `a device that gave up starts again`, on `denied`.

**May not touch.** The blocklist path's answers. **Done when** every existing test of "keep removing" is green unchanged.
**Release note:** in W5.

## W4 — Both lists in the policy editor

**Files.** Create `PolicyOppositeRules.tsx` with its test. Change `PolicyForm.tsx`, `ComplianceDashboard.tsx`,
`softwarePolicyChanges.ts`, `apps/web/src/components/configurationPolicies/featureTabs/SoftwarePolicyTab.tsx`, the locales.

1. Red: `a blocklist shows "Approved", an allowlist "Denied", an audit policy neither`; `rows can be added, changed and taken
   out`; `"Uninstall when found" is offered on a denial and needs the permission`; `a change of mode asks for every list in
   one save`; `the server's refusals stand at the row: required and denied, not ready`; `a strict list says that every
   unnamed title is a finding, and points to "Allow unknown software"`.
2. Red, `softwarePolicyChanges` and `SoftwarePolicyTab` tests: `an armed denial on an allowlist counts as something the policy
   uninstalls by itself`; `the tab of a configuration policy lists the approved and denied titles`.
3. Red: `an unedited array is not sent`; `since is shown as "Denied since" and never sent`.

**May not touch.** `titles/`. **Browser:** create, edit and change of mode on all three modes. **Release note:** in W5.

## W5 — Words, documentation, end to end

**Files.** Change `titles/policyListActions.tsx` and `titles/columns.tsx` (texts that say one answer excludes the other), the
locales, `apps/docs/src/content/docs/features/software-inventory.mdx`, `software-policies.mdx`,
`apps/docs/src/content/docs/deploy/` (the upgrade page), `apps/api/src/data/docsIndex.json` (made by
`scripts/build-docs-index.ts`). Create `e2e-tests/tests/software-approve-and-deny.spec.ts`.

1. Red, `software-approve-and-deny.spec.ts`: `approve one title, deny another, both statuses stay after a reload`; `a denied
   wildcard over an approved title reads blocked`; `a Deny that takes over asks, and Cancel changes nothing`.
2. Documentation: what each answer does, who decides a device, waiting time, what a denial without a vendor covers, "still
   being updated" and what an operator does about it, how far back an installation may go.

**May not touch.** The API. **Done when** the end-to-end run is green on a stack updated from release N. **Release note**, for
operators: "Update every Breeze service together. If a server was started while Redis was not available, restart it before
the update. Redis must allow `CLIENT SETNAME` and `CLIENT LIST`. Once you have approved an application on a blocklist or
denied one on an allowlist, do not go back further than <release N>."

---

## What the server check does not cover

An API process of an older version that started without Redis is in no list. While it runs, a policy save on it drops the
arrays, and an Approve on it can create a strict allowlist. Nothing in this plan stops that process. The release note
above is the answer, and a new process without Redis refuses to fill an array.

The check is a look at one moment. An old process that starts just after it is not seen by that request; the next check
sees it. An old process that lives only between two ticks leaves the note as it is, because no tick saw it.

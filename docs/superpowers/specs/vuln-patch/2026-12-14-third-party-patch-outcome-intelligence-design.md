---
title: Third-party patch outcome intelligence
status: approved
approved: 2026-12-14
date: 2026-12-14
owner: Todd Hebebrand
area: vuln-patch
related:
  - docs/superpowers/specs/vuln-patch/2026-09-07-verified-software-library-consumer-design.md
  - docs/superpowers/specs/vuln-patch/2026-09-07-software-library-hub-brief.md
  - docs/superpowers/specs/vuln-patch/2026-08-04-third-party-update-ring-auto-approve-design.md
  - docs/superpowers/plans/vuln-patch/2026-05-13-windows-third-party-patching.md
  - "#14012"
---

# Third-party patch outcome intelligence

Code references were checked against `origin/main` at `490a0807d0`. Items marked **(my call)** were decided by the author, not by Todd; they are listed in section 16. Section 18 records the three questions that were Todd's to answer and his answers (2026-12-14).

## 1. Why this exists

Breeze patches third-party Windows apps through winget, a public community catalog. Nobody tests those packages for us. The failure seen in the field: an update uninstalls the old version, then fails to install the new one, and the user is left with no app.

Today Breeze cannot tell that case from a harmless failure, keeps sending the same bad version to the next machine, and learns nothing from one customer that could protect another. Third-party patching is fire and forget.

This feature makes Breeze look at what each update actually did to the machine, put the old version back when the update removed the app, stop rolling out a version that is doing damage, and share "this version is bad" with every Breeze install.

It uses no AI. Every decision is a fixed rule over fixed categories, so it works the same on a self-hosted install with no model key.

## 2. What exists today

- **Install.** The agent runs `winget install --exact --id <id> --scope machine --silent …` as SYSTEM, with one unscoped retry on `0x8A15002B` (`agent/internal/patching/winget_system.go:82-101`, `:250-299`). There is no version pin and no check afterwards. `IsInstalled(id)` and `InstallExact(id, version)` exist but only software deployment uses them.
- **Result.** `executePatchInstall` (`agent/internal/heartbeat/heartbeat.go:8528`) reports per patch `status` (`installed` / `skipped` / `failed`) and free text. The version before the update is not recorded. No winget or installer exit code is reported as a field.
- **Server.** `services/patchJobFinalizer.ts` writes `patch_job_results` (status, exit code, text). Installs with no `patchJobId` are not recorded there. Two built-in patch alerts exist: "Patch job failures", raised per device per job, and "Reboot pending too long" (`services/patchAlerts.ts`).
- **Who sends installs.** Three places create `install_patches` commands: `jobs/patchJobExecutor.ts:1661` (rings and jobs), `routes/devices/patches.ts:755` (a tech, from the device), and `services/vulnerabilityRemediation.ts:764` (CVE remediation, no ring). `services/installPatchesRevalidation.ts` re-checks a queued command when it is finally delivered to a device that was offline. A fourth route to the same installer is the `software_update` command (`agent/internal/remote/tools/software_update.go`).
- **Stopping a rollout.** A ring can block or pin a package by hand (`patch_policies.app_rules`). Nothing does it automatically. `patch_policies.rollback_on_failure` is stored and never read.
- **Rollback.** `rollback_patches` runs `winget uninstall`. It removes the app; it does not restore the old version.
- **AI release test (PR #690).** A platform admin starts it by hand; it upgrades one package on one lab VM and a model reads the log. It says nothing about real devices and is unchanged by this spec.
- **Sharing.** No Breeze instance sends or pulls fleet signals. The verified-library design sketched a signed feed and parked "cross-tenant fleet-signal ranking" pending a privacy review. Section 11 is that review for one narrow signal.

## 3. Goals, non-goals, anti-goals

**Goals**

1. For every third-party update, record what the machine shows afterwards: updated, unchanged, **missing**, or something else.
2. When an update removes the app, try once to put the previous version back, and tell the tech if that did not work.
3. Stop sending a version that is removing apps: to the partner's own fleet at once, and to every partner on the instance when several partners see the same thing.
4. Publish a signed list of known-bad versions that every Breeze instance pulls, self-hosted included.
5. A tech can always see a hold and get past it.

**Non-goals**

- Apps that install but then crash or misbehave. The detector sees presence and version only.
- Windows Update, apt, yum, and vendor (Dell/HP/Lenovo/Surface) updates.
- Software deployments (`remote/tools/software_install_manager.go`), which already verify with detection rules.
- Self-hosted instances sending anything to Breeze. That belongs to the Software Library Hub.
- Starting the AI release test automatically from an advisory.
- Per-user (user-scope) winget packages, which the SYSTEM agent already refuses to install.
- Staggering installs inside a window (#14012).

**Anti-goals** (the feature has failed if any of these happen)

- A hold that a tech cannot see or cannot get past.
- One tenant's device text, names or counts becoming visible to another tenant.
- A small group of accounts being able to hold a security update for everyone.
- A false "app is missing" being common enough that techs ignore the real ones, or that good versions get held.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | The agent checks before and after each install and reports a fixed outcome | Exact and immediate; covers installs outside a patch job. Needs an agent release, so only updated agents report verified outcomes. |
| B | The server infers the outcome from software inventory | No agent change. Inventory is keyed by display name, not winget id, and arrives every 15 minutes. Too fuzzy to justify holding a version for other partners. |
| C | An AI agent reads each failure | Non-deterministic, costs per failure, unusable without a model key. Pooled counts need fixed categories. |

For sharing, Todd chose **B** of three options on 2026-12-14: pool inside each instance, and publish a signed advisory feed from hosted data that every instance pulls. Rejected: instance-only pooling (self-hosters learn only from themselves) and two-way telemetry (Breeze's first phone-home channel; belongs with the Hub).

## 5. How it works, end to end

1. Whatever creates the install command adds, per third-party package, the versions currently held for that partner and whether to restore.
2. The agent reads the installed state and the version winget offers now, and saves that snapshot to disk. If the offered version is held, it skips.
3. The agent installs exactly the version it just read.
4. Whatever happened (success, failure, timeout, crash, reboot), the agent re-reads the installed state and classifies the outcome.
5. If the app was there before and is gone now, and the server asked for it, the agent tries once to install the previous version, then re-reads.
6. The server stores the outcome. A missing app opens a broken-install record and raises an alert.
7. The server decides whether the partner's own evidence is enough to hold the version.
8. A background job counts outcomes across partners. Past a threshold it raises an instance advisory, which holds the version for every partner on the instance that has not released it.
9. On hosted instances, a platform admin approves advisories for publication. A publisher outside the API signs them into a feed. Every instance pulls the feed and treats its entries as advisories.

## 6. Agent: verified outcomes

### 6.1 Outcome vocabulary

| Outcome | Meaning | Counts as damage |
|---|---|---|
| `updated` | Present after, and winget no longer offers the version that was installed. | no |
| `unchanged` | Present after, same installed version as before, upgrade still offered. | no |
| `missing` | Positively present before, and absent after by every check in 6.2. **The broken case.** | **yes** |
| `other` | Present after, but neither of the above (for example the version changed and winget still offers the upgrade). | no |
| `unverified` | The detector failed, a version could not be read, or the package was not positively present before. | no |

Only `missing` is damage. Holds and advisories for "removes the app" are built from `missing` alone.

`updated` and `unchanged` are judged from winget's own before and after view of the package. The agent never string-compares a registry version against a manifest version; the two often differ for the same build.

`status` (`installed` / `skipped` / `failed`) stays and keeps meaning "what winget said". Old agents send no `outcome`; the server stores `unverified`.

### 6.2 Rules for the detector

- `IsInstalled` is not used as it stands: it reads every non-zero exit as "absent" and matches by substring (`winget_system.go:344-355`). The detector treats only winget's specific "no installed package found" result as a negative. Any other failure (source error, timeout, unparseable output) is `unverified`.
- A negative is corroborated against both registry uninstall views and the product code recorded in the before-read (`agent/internal/patching/uninstall_entries_windows.go`).
- **`missing` needs repeated negatives.** Some installers return before they finish. If the first after-read is negative, read again at least twice, spaced out (defaults 15 s and 60 s, **my call**). Only when every read and the registry check are negative is the outcome `missing`.
- **The before-read is saved to disk before the install starts.** If the installer reboots the machine or kills the agent, the agent settles the saved snapshot on its next start and reports the outcome then.
- The after-read runs on every exit path: success, non-zero exit, runner error, timeout.
- When a reboot is pending and the outcome is `unverified` or `unchanged`, the server's sweep (6.6) verifies again after the reboot.

### 6.3 Structured exit data

Each result adds `wingetCode` (each winget invocation's exit code, unsigned hex), `installerExitCode` when winget prints one, and `timedOut`. Today both failure paths drop the provider's result and keep only an error string (`agent/internal/patching/manager.go:122-133`, `heartbeat.go:8577-8585`); the structured data must survive them.

The server maps these to a failure class (extending `services/patchFailureClass.ts`), so the mapping can improve without an agent release. Two groups matter:

- **Version's fault:** installer failed, hash mismatch, download not found, no applicable installer.
- **Machine's fault:** disk full, network, app in use, pending reboot, blocked by policy.

### 6.4 Hold check and the version installed

The payload carries `heldVersions` per package. The agent compares the version winget offers now against that list. If it is held, the agent skips with `skipReason: "version_held"` and installs nothing.

Otherwise the agent installs **the version it just read**, pinned with `--version` on both the install and the unscoped retry. What was checked against the hold list is therefore exactly what gets installed, and the outcome is recorded against that version (`actedVersion`). The server's own idea of the version (`expectedVersion`, from the last scan) is sent for the record; when the two differ the agent still proceeds (**decided by Todd, section 18 item 1**) and reports both.

A package with any active hold is dispatched only to agents new enough to do this check. Older agents get a visible skip, so a stale scan on an old agent cannot install a held version.

### 6.5 Restore

When the outcome is `missing` and the payload says `restoreOnMissing: true`, the agent runs `InstallExact(id, <version before>)` once, then verifies with the same detector. It reports `restore: { attempted, version, result: restored | failed, wingetCode, installerExitCode }`. It never retries the version that just failed. The original `missing` outcome is kept whatever the restore does.

winget checks the installer hash from its manifest, and the version being restored is the one the machine was running minutes earlier, so a restore adds no new trust. It can fail when the vendor has removed the old installer; that is reported, not retried.

### 6.6 Two small commands

- `verify_packages`: re-run the detector for named package ids. Used by the Re-check button and by a sweep that closes broken-install records when the app reappears (hourly for a day, then daily for 30 days, **my call**).
- `repair_package`: `InstallExact` of a named version, or latest, then verify. Used by the Repair buttons.

### 6.7 Scope

The contract is provider-neutral. Version 1 implements it for the system winget provider only (**my call**). Chocolatey and Homebrew are a follow-up wave.

## 7. Server: record, alert, repair

### 7.1 Tables

| Table | Shape | Purpose |
|---|---|---|
| `patch_install_outcomes` | 1 (direct `org_id`), has `device_id` | Append-only. One row per device × package × attempt. `kind` (`install` / `restore` / `repair` / `verify`), `command_id`, `patch_job_id` nullable, `patch_id` nullable, `source`, `package_id`, `from_version`, `expected_version`, `acted_version`, `to_version`, `outcome`, `bound` (see 7.2), `failure_class`, `winget_code`, `installer_exit_code`, `timed_out`, `agent_version`, `os_build`, `arch`, `created_at`. No free text from the device. |
| `device_broken_installs` | 1 (direct `org_id`), has `device_id` | Current state. At most one open row per device × source × package (partial unique index). `status` (`open` / `restored` / `recovered` / `dismissed`), `from_version`, `failed_version`, `opened_outcome_id`, `restore_result`, `last_verified_at`, `closed_at`, `closed_by`. |

Both need: RLS enabled and forced with policies in the creating migration; `CORE_ORG_CASCADE_DELETE_ORDER`; a merge policy in `orgMergeRegistry.ts`; `CORE_TENANT_EXPORT_POLICY`; `CORE_DEVICE_CASCADE_DELETE_TABLES`; a classification for the device reinstall boundary (`services/deviceInstallBoundary/classification.ts`). Composite FKs follow the deferrable rules in `docs/agents/tenancy-rls.md`. Neither table has a jsonb column.

When a device moves org: outcome rows are history and stay with the source org; broken-install rows are deleted and the device is re-verified in the target org (**my call**, the builder confirms against `moveOrg.coverage.test.ts`).

Raw winget output stays where it is today (`patch_job_results.output`, the command result). It is never copied into these tables.

Outcome rows are aged out by `jobs/historyRetention/patchAndPosture.ts`, default 180 days (**my call**).

### 7.2 Ingestion

A new handler reads `results[]` from every `install_patches`, `repair_package` and `verify_packages` result, **with or without a `patchJobId`**, and writes outcome rows.

Each result is **bound** to the command the server sent: it must name a package that command named. A result that does not is dropped. Package id and version strings are validated (winget id pattern, version charset and length) before storage. Only bound rows count towards holds and advisories. This is what keeps a device from inventing a package or version and having it counted.

Counts are always computed from outcome rows on demand. No per-partner or instance-wide totals are stored, so erasing an org removes its contribution with no rebuild step.

### 7.3 Outcome and the existing patch status

`patchJobFinalizer.ts` stays the only writer of `patch_job_results`. It applies one rule, in one pure function (**my call**):

- outcome `missing` makes the patch result **failed**, whatever winget said;
- outcome `updated` makes it **installed**, whatever winget said;
- any other outcome leaves winget's status as it is.

Job counters, the failed-install overlay (`services/patchInstallFailures.ts`) and "Patch job failures" follow from that with no other change.

### 7.4 Broken installs

- `missing` with no successful restore opens a record with status `open`.
- `missing` with a successful restore opens and immediately closes one as `restored`. The device is fine; the version still counts as damaging.
- A later verify or repair that finds the package present closes an open record as `recovered`.
- A tech can dismiss a record (the app was meant to go).

### 7.5 Alerts and events

- New built-in alert **"App missing after update"**, high severity, one per device × package, auto-resolved when the record closes. Created the same way as the existing patch alerts (`services/patchAlerts.ts`, `builtInAlertRules.ts`).
- A maintenance window that suppresses alerts must delay this one, not drop it: if the record is still open when the window ends, the alert is raised then. (Today's patch alert is dropped inside a suppressing window, `patchAlerts.ts:237-244`.)
- A successful restore raises no alert (**my call**). It appears on the device timeline and in the hold's evidence.
- Publish the declared-but-unused `patch.installed` and `patch.failed` events, and add `patch.install_broken`, `patch.version_held`, `patch.version_released`.

### 7.6 What the tech sees

Device → Patches tab, when a record is open:

```
! Zoom Workplace is missing after an update to 6.4.1 (was 6.3.9).
  Breeze tried to put 6.3.9 back and could not: installer exit 1603.
  [Reinstall 6.3.9]  [Install latest]  [Re-check]  [Dismiss]
```

A fleet view of devices with an open record mounts `DeviceListView` with a filter. It is not a hand-drawn table. All mutations go through `runAction`. The builder reads `docs/agents/ui-coherence.md` first.

## 8. Holds

### 8.1 What a hold is

A hold says "do not install version V of package P". It is keyed by `(source, package_id, version)`, using the version string winget publishes (the agent's `actedVersion`). It lapses on its own when winget offers a newer version, because that is a different key.

A hold only ever delays an update. It never installs or removes anything.

### 8.2 Table and access

`patch_version_holds`: shape 3 (partner axis, `breeze_has_partner_access`), in `PARTNER_TENANT_TABLES`. Columns: `partner_id`, `source`, `package_id`, `version`, `state` (`held` / `released`), `origin` (`auto` / `manual`), `reason_code`, `damaged_devices`, `failed_devices`, `created_by`, `released_by`, `released_at`, `expires_at`. Unique on `(partner_id, source, package_id, version)`.

It is partner-only rather than org-XOR-partner because it gates ring approvals, and rings and `patch_approvals` are partner-axis. An org-level hold would have nothing to evaluate it.

- **Seeing a hold:** any user who can see a device's patches can see that a version is held and why, including org-scoped users (read-only, through the existing partner-axis read path for org contexts). A user limited to some of the partner's organizations sees the reason and the expiry only: device counts span the whole partner, and a manual hold's note and author are a technician's, so those are shown only to users with partner-wide access.
- **Holding or releasing a version:** needs `canManagePartnerWidePolicies`, because it applies to every org under the partner. A `released` row is also how a partner overrules an advisory for themselves.
- **Getting past a hold once:** a tech who can already install patches on a device can confirm a one-off install of a held version on that device. It is audited and does not change the hold.

### 8.3 When a hold is created from the partner's own fleet

Evaluated when a bound outcome is stored, over that partner's outcomes for the same package and version (**thresholds and durations are my call**, constants in version 1):

| Evidence | Hold lasts |
|---|---|
| one `missing` outcome | 7 days |
| `missing` on two or more devices | 30 days |
| version's-fault failures on at least 5 devices and at least half of that version's attempts in 7 days | 7 days |

When a hold expires, the next install is in effect a canary: one more `missing` holds the version again. A tech can also hold or release a version by hand.

### 8.4 Where a hold is enforced

A version is held for a partner when the partner has a `held` row, or an active advisory names it (section 9), and the partner has no `released` row for it, and the ring has holding switched on. One shared resolver answers that question everywhere:

1. **Approval:** `patchApprovalEvaluator.ts` returns the existing `held` verdict.
2. **Eligibility:** `patchEligibility.ts` denies with a new reason `held_version`, judged on this device's own `available_version`.
3. **Every creator of an install command** (the three in section 2) builds the payload through one helper that adds `heldVersions`, `expectedVersion` and `restoreOnMissing`. The server applies the same check before dispatching `software_update`.
4. **Delivery:** `installPatchesRevalidation.ts` refreshes `heldVersions` when a queued command is finally delivered, for jobless commands too, so the list is never a week old.
5. **Agent:** section 6.4.

**CVE remediation** obeys holds like any other install (**decided by Todd, section 18 item 2**): a held version is not installed automatically, and the remediation shows as blocked by the hold so a person can override it.

**A hold only protects devices that have not started.** Today a patch job queues every device at once, and installs are spread only by the device worker's limit of 10 at a time (`patchJobExecutor.ts:717-734`, `:978`). Because the check runs when each device's job starts, a hold raised by the first casualties stops the rest of the same job. A deliberate stagger (#14012) would make that protection much stronger; this spec does not depend on it.

### 8.5 Ring settings

Two switches on the update ring (`patch_policies`), both default on (**my call**, including for existing rings):

- `hold_failing_versions`: follow automatic holds and advisories.
- `restore_previous_on_missing`: section 6.5.

`rollback_on_failure` is left alone; it is dead and means something else. Per `docs/agents/settings.md` rule 9: home is the update ring editor; level is partner (the ring); resolver is the ring already resolved for the device; the concept is configured in 0 places before and 1 after. Installs outside a ring use the defaults.

### 8.6 What the tech sees

Patches → Held versions:

```
Held versions                                                  [Hold a version]
Package          Version  Why                                        Until
Zoom Workplace   6.4.1    Removed the app on 2 of your devices       Jan 13  [Release]
7-Zip            24.09    Breeze advisory: removes the app           Jan 11  [Release]
```

Where Breeze already knows the held version fixes a CVE (`patches.cve_ids`, the curated catalog), the row says so. This is a convenience, not a safeguard: most packages have no such mapping today.

## 9. Instance advisories

A job runs every 15 minutes in system scope. It groups recent bound outcomes by `(source, package_id, acted_version)`, counting each device once and each partner once.

**Starting thresholds** (**my call**, platform-tunable; to be calibrated, see below):

- `removes_app`: `missing` outcomes from at least 3 distinct eligible partners in 14 days.
- `fails_to_install`: version's-fault failures from at least 5 distinct eligible partners and at least 50 devices, with at least 30% of attempts failing in each of 3 partners.

**Eligible partner:** not suspended or restricted, and at least 30 days old. On an instance with billing configured, also on a paid plan. The builder confirms which existing fields carry this.

**Package check:** the package id must exist in `winget_package_index`. That index is public data, so an advisory never reveals a string only one tenant knew. A package not in the index gets no advisory.

**Shadow first.** Advisories are created as `candidate`: visible only to platform admins and enforced nowhere. Nobody knows the real base rates yet. Automatic activation is switched on per instance (`PATCH_ADVISORY_AUTO_ACTIVATE`, default off) after the thresholds have been checked against real candidates. Until then a platform admin can activate a candidate by hand.

**Table:** `patch_advisories`. No tenant columns; RLS forced; `FOR SELECT USING (state IN ('active','withdrawn'))` for any context; all writes system-only; listed in the `rls-coverage` unscoped allowlist with a comment naming this spec. Columns: `origin` (`instance` / `feed`), `source`, `package_id`, `version`, `severity` (`removes_app` / `fails_to_install`), `failure_class`, `state` (`candidate` / `active` / `withdrawn` / `expired`), `first_flagged_at`, `activated_at`, `expires_at`, `withdrawn_at`, `withdrawal_reason`, `publish_state`, `reviewed_by`, `feed_id`, `feed_revision`, `content_hash`.

**What a tenant sees:** for packages present in their own fleet, that a version is held by a Breeze advisory, the severity, and the expiry. No counts, no buckets, no partner or device information, and no endpoint to look up arbitrary packages. Exact counts exist only on the platform-admin review page, computed on demand.

Advisories expire after 30 days unless fresh evidence renews them. A platform admin can withdraw one at any time.

A single-partner instance never produces an instance advisory. Its own-fleet holds and the feed cover it.

## 10. The advisory feed

### 10.1 Publishing (hosted only)

- A platform admin reviews active instance advisories and approves each for publication. **Publication is human-gated in version 1** (**my call**): a feed entry delays an update on every Breeze install in the world. Reproducing the failure first with the existing lab release test is recommended, not required.
- `GET /platform/patch-advisories/export` (platform admin with MFA, or a service token) returns approved entries as canonical JSON.
- A publisher outside the API image merges the hosted regions' exports, assigns revisions and sequence numbers, signs, and uploads to static hosting. The signing key never enters the API image or its environment, for the reason the Hub brief gives: publisher authority and tenant execution must not share a process. The publisher runs as a workflow in the protected environment that signs release manifests, with its own dedicated Ed25519 key (**decided by Todd, section 18 item 3**).

### 10.2 Entry

```json
{ "id": "…", "revision": 2, "seq": 412, "source": "winget",
  "packageId": "Zoom.Zoom", "version": "6.4.1.1234",
  "severity": "removes_app", "failureClass": "installer_failed",
  "affectedFromVersions": ["6.3.9.1100"],
  "state": "active",
  "issuedAt": "2026-12-14T09:00:00Z", "expiresAt": "2027-01-13T09:00:00Z" }
```

`affectedFromVersions` is optional and informational in version 1. There are no counts and no tenant, device, partner or instance identifiers. A test asserts this on the serializer.

### 10.3 Consuming (every instance)

- Job `patchAdvisoryFeedSync`, hourly. Config: `PATCH_ADVISORY_FEED_URL`, `PATCH_ADVISORY_FEED_PUBLIC_KEYS` (its own key list, not the release keys), `PATCH_ADVISORY_FEED_ENABLED` (default on, **my call**). The request is a plain GET with no instance identifier.
- Ed25519 signature over the canonical manifest, with the same key-list format and verifier as `RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS`.
- Bad signature, sequence going backwards, a gap, or a hash mismatch: apply nothing, keep the last good state, record the error, alert the platform admin.
- Entries carry their own expiry, so a frozen or unreachable feed cannot hold a version for ever. The feature fails open. Local holds are unaffected by feed problems.
- Entries are schema-checked; a package id not in `winget_package_index` is ignored.
- Feed entries are upserted into `patch_advisories` with `origin = 'feed'` and state `active`. Where an instance advisory and a feed entry name the same version, one row is shown.
- Hosted instances consume the feed too, so each region learns from the other.
- `GET /platform/patch-advisories/feed-status` and a force-sync action for platform admins. A singleton `patch_advisory_feed_cursor` row holds the last sequence, manifest hash and error.

### 10.4 One feed client, not two

The verified-library design (consumer spec section 5) describes the same mechanics. Build fetch / verify / sequence / cursor once as a generic signed-feed client with a per-feed namespace, key list and entry applier, so the library feed reuses it. When the Hub exists it can take over publishing this feed without changing consumers.

## 11. Privacy and abuse

This section is the privacy position the verified-library spec deferred, for this signal only. Approving this document approves it.

| Risk | Control |
|---|---|
| Another tenant's text or identity leaks through shared rows | Shared rows hold only a public package id, a public version string, a severity and a failure class. Outcomes count only when bound to a server-issued command, and the package must be in the public winget index. Raw output never leaves tenant-scoped tables. No totals are stored. |
| Inferring what one partner runs | Nothing exists as an advisory below 3 distinct partners. Tenants see no counts, and only advisories for packages they have themselves. A published advisory does reveal that some hosted partners hit a failure with a public package; that is accepted. |
| Fake failures to hold a security update | Device reports are tenant-controlled input and are treated as such: only eligible partners count, each once; advisories start in shadow; the feed is human-reviewed; a hold only delays; every partner can release; platform admins can withdraw; everything expires. |
| A compromised feed host | Entries are signed; the key is not on the host or in the API. A forged feed fails verification and the last good state stays. |
| A stale or replayed feed | Expiry is per entry; sequence numbers cannot go backwards. |

The shared `patches` row once carried device-reported values into other tenants' approvals. This design writes nothing device-reported to a shared row except through binding, the public-index check and the partner threshold.

## 12. AI

None in the detection, hold or advisory path. Later, and only as read surfaces: `manage_patches` gains `list_holds`, `hold_version` and `release_hold` under the existing approval gating, and the patch agent's evidence (`services/aiAgents/patchEvidence.ts`) includes broken installs and holds.

## 13. Failure handling

| Failure | Behaviour |
|---|---|
| Old agent | Outcomes stored as `unverified`; no install of a package that has an active hold. |
| Detector fails or a version cannot be read | `unverified`. Never `missing`. |
| Agent killed or machine rebooted mid-install | The saved snapshot is settled on the next start. |
| Restore fails | Record stays `open`; the alert says the restore failed and why. |
| Aggregator job fails | No new candidates; existing advisories stay until expiry. |
| Feed unreachable or invalid | Last good state; entries age out on their own. |
| Hold on a version the tech needs | Release for the partner, or confirm a one-off install. |

## 14. Testing

- **Agent (Go, fake runner):** each outcome path; early-returning installer (first read negative, later read positive is not `missing`); detector error is `unverified`, not `missing`; timeout; crash recovery from the saved snapshot; restore success and failure; `version_held` skip; a package not positively present before never ends `missing`.
- **Lab gate before the agent wave ships:** reproduce a real uninstall-then-fail on a Windows lab VM and see `missing`, a restore, and the alert end to end. Run the detector against at least ten common packages to measure false `missing` and `unverified` rates.
- **API (real Postgres):** RLS and cross-tenant forge on the three tenant tables; cascade, merge, export and reinstall-boundary registration; ingestion with and without `patchJobId`; unbound results dropped; the status mapping in 7.3; own-fleet hold thresholds; enforcement at each point in 8.4 including delivery; release overrides an advisory; org-scoped users can read but not release; 2 partners produce no candidate and 3 do; ineligible partners are not counted; `candidate` rows are invisible to tenants; the export serializer carries no identifiers or counts.
- **Feed client:** valid, invalid and rotated keys; sequence regression and gap; expiry; unknown package ignored; idempotent re-apply.
- **Web:** Playwright for the device banner and its actions, the held-versions list, release, and the ring switches.

## 15. Waves

1. **Agent:** verified outcomes, saved snapshot, structured exit data, hold check with pinned install, restore, `verify_packages`, `repair_package`. Behaviour is driven by payload fields, so an old server changes nothing.
2. **Record and alert:** the two org tables, ingestion and binding, the status mapping, broken installs, the alert, events, device banner, repair and re-check, fleet filter.
3. **Holds:** `patch_version_holds`, own-fleet auto-hold, the shared resolver at every point in 8.4, ring switches, held-versions page, manual hold and release.
4. **Instance advisories, in shadow:** aggregator, `patch_advisories`, eligibility, platform review page, manual activation, tenant view. Automatic activation is a later switch.
5. **Feed:** generic signed-feed client, consumer job, export endpoint, publisher tooling, self-hoster docs and release note (a new outbound GET).
6. **Follow-up:** Chocolatey and Homebrew.

Waves 1 and 2 alone fix "the user is left with no app": detect, restore, alert. Agent code ships to customer machines and wave 3 onward touches tenancy, so all waves get full rigor.

## 16. Calls made by the author

Todd decided: no AI in the path; hold failing versions automatically; alert on broken state; share option B; and the three answers in section 18.

Everything below is the author's call and can be overruled:

1. Restore of the previous version is automatic and on by default, **including for existing rings** (a behaviour change on upgrade).
2. Holding is on by default, including for existing rings.
3. One `missing` outcome in a partner's own fleet holds that version for that partner for 7 days; two or more devices, 30 days.
4. Only `missing` counts as damage. Unreadable versions and other oddities are never grounds for a hold.
5. Instance advisories start in shadow and are activated by hand until the thresholds are calibrated; feed publication always needs a person in version 1.
6. Tenants see no counts at all for advisories, and only advisories for packages they have.
7. The feed is pulled by default on self-hosted installs (nothing is sent).
8. Winget's status is overridden by the outcome in exactly two cases (7.3).
9. Holding and releasing need the partner-wide policy permission; org-scoped users can see holds and confirm a one-off install.
10. A successful restore raises no alert.
11. winget only in version 1.
12. Outcome history is kept 180 days; nothing is stored as a running total.

## 17. Left to the builder

- Exact winget arguments and parsing for the detector, and the registry corroboration.
- The failure-class mapping table.
- Whether `verify_packages` and `repair_package` are new commands or modes of an existing one.
- Where the saved snapshot lives on disk and how long an unsettled one is kept.
- The agent capability or minimum version that gates dispatch of held packages.
- Which partner fields carry "eligible".
- How partner admins are notified of a hold (existing partner-level notification path if there is one, otherwise in-app).
- Manifest layout and paging for the feed, and the public default URL.
- Page placement and layout, per `docs/agents/ui-coherence.md`.

## 18. Decided by Todd (2026-12-14)

These three were Todd's to answer. He agreed with the recommendation on each.

1. **A ring keeps installing whatever winget offers at that moment, unless that version is held.** A newer, un-held version still installs and is recorded as the version it actually was (6.4). Installing only the exact version a ring evaluated is not part of this feature; it belongs with the verified library's pinned-release work, because it changes what every ring does. The second opinion preferred exact targeting now (Appendix A).
2. **A hold stops automatic CVE remediation.** A held version is not installed automatically, and the remediation shows as blocked by the hold until a person overrides it (8.4). This applies whatever the hold is for (a removed app or repeated install failures) and wherever it came from (the partner's own fleet or an advisory).
3. **The feed is signed with a new dedicated Ed25519 key in the same protected environment that signs release manifests, and the publisher runs as a workflow there.** Approving that deployment is the human gate on publication (10.1). Needed for wave 5 only.

## Appendix A. Second opinion (Codex, 2026-12-14)

An independent read-only review was asked the design questions without being shown this document.

**Agreed:** verify in the agent before and after, on every exit path; fixed outcome classes with ambiguity never counted as damage; one inline, server-authorized restore attempt; partner-axis holds; a global advisory table with system-only writes; human-reviewed publication from outside the API; one shared feed client with separate keys; ship detection, recovery and partner holds before any pooling.

**Adopted from it:** the detector's failure modes and corroboration (6.2); saving the snapshot to disk; keeping structured data through the error paths; binding outcomes to server-issued commands; pinning the install to the version checked; the delivery revalidation and `software_update` paths; gating held packages to capable agents; shadow mode before automatic advisories; no counts shown to tenants; shorter holds on thin evidence; alerts delayed rather than dropped by maintenance windows.

**Not adopted:**

- *Restore only from a pre-staged, hash-verified copy of the old installer.* Staging every old installer before every update costs a download per update to protect a rare case. winget already verifies the hash, and a failed restore is reported and harmless.
- *Stored per-partner and instance-wide statistics tables.* Computing from outcome rows on demand removes a shared table and makes erasure automatic.
- *Mandatory exact targeting now.* Put to Todd as question 1; he chose to keep today's behaviour here and take exact targeting with the verified library (section 18 item 1).

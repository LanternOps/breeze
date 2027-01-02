# Plan: accept Windows Update license terms from the patch policy

Refs #9386

All paths are on `main` at `ee756952d331439672ff8005b0121fae95a5d180`. **(V)** means the author read the
lines. No code was run on a Windows device. Lines drift: find each symbol again before you edit.

## Problem

Windows does not install an update whose license terms nobody accepted. It answers `0x80240023`
(`WU_E_EULAS_DECLINED`). The agent accepts the terms only when `patch_auto_accept_eula` is true in its own
`agent.yaml`. The key is off by default and the server cannot set it, so an operator has to edit a file on each
device.

**Wanted:** one switch on the patch policy, off by default, that takes effect without an agent restart.

## What exists

- **Agent.** `acceptEulaIfNeeded` (`agent/internal/patching/windows.go`) reads `cfg.PatchAutoAcceptEula` before an
  install and before a download. When `AcceptEula` fails, the agent logs a warning and installs anyway, so the
  person sees only the later Windows error. (V)
- **Delivery.** The heartbeat sends `patch_source_settings` with one key, `exclusiveWindowsUpdate`
  (`buildPatchSourceConfigUpdate`, `apps/api/src/routes/agents/helpers.ts`). A resolver error leaves the block out,
  and the agent then changes nothing. `applyPatchSourceConfig` (`agent/internal/heartbeat/patch_source.go`) reads
  only that key, so an older agent ignores a new one. (V)
- **A setting that already reaches the provider live.** `feature_update_settings` goes through
  `PatchManager.SetFeatureUpdatePolicy` into an atomic field of the Windows Update provider. (V)
- **One winner.** The closest patch policy decides every patch setting of a device. There is no inheritance per
  field inside a policy. (V)

## The setting

| | |
|---|---|
| Name | `autoAcceptLicenseTerms`, column `auto_accept_license_terms boolean NOT NULL DEFAULT false` on `config_policy_patch_settings` |
| Home | Configuration policy, Patch tab, section "Windows Update source", below the exclusive switch |
| Levels | Those of the patch policy: partner, organization, site, device group, device |
| Resolver | `resolvePatchConfigPolicyForDevice`, and its projection for the heartbeat's loaded policy set |
| Places it is configured | Before: one local file on each device. After: the policy. See D1 for the file |

Text: **Accept Windows Update license terms**. "Breeze accepts the license terms of approved Windows updates for your
organization. Off: an update that asks for them is not installed."

## Decisions to confirm

| | Question | Proposal | Reason |
|---|---|---|---|
| D1 | What about `patch_auto_accept_eula: true` in `agent.yaml`? | It stays a local "on". The agent accepts when the file **or** the policy says so | The file is the current workaround. If the policy's default "off" replaced it, updates would stop on those devices after the upgrade |
| D2 | Who may turn the switch on? | Everyone who may edit the patch policy. No extra permission or MFA | An update still needs its approval. The BitLocker switch has the extra gate because it lowers the protection of a device; this one does not |
| D3 | What does the agent do when the terms are not accepted and the switch is off? | It stops before the download and fails that update with "license terms not accepted; turn on *Accept Windows Update license terms* in the patch policy" | The install cannot succeed, and the Windows error does not say what to do |
| D4 | What if `AcceptEula` itself fails? | That update fails with this error | Today the cause is only in the agent log |

## Work

**W0, separate and ready:** name `0x80240023` in `hresult.go`.

**W1, agent.** No effect until W2 is deployed.

1. The provider gets an `atomic.Bool` for the policy value and `SetAutoAcceptLicenseTerms(bool)`, passed on by
   `PatchManager` in the same way as `SetFeatureUpdatePolicy`. The heartbeat must not write to the shared config:
   installs read it on another goroutine.
2. `applyPatchSourceConfig` reads `autoAcceptLicenseTerms` (also in snake case) apart from `exclusiveWindowsUpdate`. A
   missing key changes nothing. A value that is not a boolean is logged and ignored. Neither key blocks the other.
3. The rule goes into a function without a build tag: terms already accepted, setting, result of `AcceptEula` →
   go on, or the error of D3 or D4. If `EulaAccepted` cannot be read, the agent goes on as today. Install and
   download use the same function.
4. Nothing to do for the order: the agent applies the config of a heartbeat before it runs that heartbeat's commands
   (`processHeartbeatResponse`, V). A command that arrives over the WebSocket between an agent start and its first
   heartbeat still sees "off" and fails with the reason of D3. The feature-release filter has the same gap.

Tests, on every platform: the rule table, both keys alone and together, a missing and a malformed key, and the setter
reaching the provider. **On a real Windows device:** one update with license terms, with the switch off and then on,
without an agent restart in between.

**W2, API, page and guide.**

1. Migration: the column, and `breeze_partner_export_policy_settings_pre_patch` written out again in full from its newest
   definition with the one key added, with its `REVOKE` and `GRANT`. The table has no `org_id` and is reached through
   its feature link, so there is no new RLS policy, cascade or export-policy entry.
2. The key next to `exclusiveWindowsUpdate` in: the shared validator, the schema, both mappings in
   `services/configurationPolicy.ts`, both in `services/configPolicyPatching.ts`, `PatchSourceSettingsRow` and the
   loader in `services/devicePolicySet.ts`, `services/featureConfigResolver.ts`, and `PATCH_NORMALIZED_MATERIAL_KEYS` in
   `routes/partnerApi/configuration.ts`. A key missing from that last list makes the export refuse the policy.
3. `patchExclusiveWindowsUpdateFromPolicySet` returns both values of the same winner. The heartbeat needs no further
   database statement.
4. The switch in `PatchTab.tsx`, its texts in all eight languages, and a row in the settings table of the patch
   management guide, with the first agent version that supports it.

Tests: the default is off, save and read back, the closest policy wins in both resolvers (the parity suites), the
export with the new key, the heartbeat block with both keys, and the heartbeat query budget unchanged.

**Order:** W1 before W2, so that the switch never appears before an agent can obey it. An older agent ignores the
key; the guide says so.

## Not in this plan

- Which feature releases a ring allows. The ring's feature-update setting decides that.
- License terms of third-party packages.
- A list of the updates whose terms were accepted. The policy change is in the audit log, and the install result is in
  the patch history.

---
tracking_issue: 13204
parent_issue: 13199
---

# BitLocker suspend: web and docs (W05) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The web gets the policy switch "Suspend BitLocker before restart" on the configuration policy Patch tab, an off-only "Don't suspend BitLocker this time" box on every restart dialog, and the patch job page shows why a device's restart was held; the docs describe the feature.

**Architecture:** No API change. The Patch tab adds `rebootSuspendBitLocker` to the patch settings it already saves through `useFeatureLink.save`, and shows the server's arming refusal (`patch_bitlocker_execute_required`) in one alert. One shared component, `RestartBitLockerChoiceBox`, is used by all five restart confirms (DeviceActions ×2, DevicesPage single and bulk, ForceRebootDialog) and sends `bitLockerChoice: 'none'` through the three request builders in `services/deviceActions.ts`. The job page keeps `restartHoldReason` from `GET /patches/jobs/:id` and renders it per device.

**Tech Stack:** Astro + React islands, Vitest + Testing Library, i18next JSON locales (8), Starlight docs.

**Spec:** `docs/superpowers/specs/devices/2026-12-04-bitlocker-suspend-before-restart-spec.md` ("Wording" help text and docs list; delivery step 5), narrowed by the maintainer on #13204 (2026-12-10): the per-restart choice in the dialogs is off-only, a "don't suspend this time" box that sends `none`, `policy` by default; no "suspend" direction and no step-up UI; the policy switch, its help text and the docs are unchanged. Research: `notes/bitlocker-suspend/w05-research.md` (outside the repo).

## Global Constraints

- The box sends `bitLockerChoice: 'none'` only when ticked; unticked, the request carries no `bitLockerChoice` (the server default is `policy`). Never send any other value.
- The box shows only when the restart reaches a Windows device (single: the device's OS is Windows; bulk: at least one selected device is Windows, or the selection's OS is not known, e.g. "all matching"). It is unticked every time a dialog opens.
- Its wording is true whether or not the device's policy has the switch on (the dialogs cannot know): label "Don't suspend BitLocker this time"; hint "If this device's patch policy suspends BitLocker before restarts, skip it for this restart. The PC may then stop at the BitLocker PIN or key prompt." (adapt per locale).
- Switch help text: the spec's "Wording" text verbatim in English.
- Every new string in all 8 locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`), translated (no English copies outside `en`; translationCoverage baselines stay unchanged).
- Mutations stay on `runAction` (CLAUDE.md); Playwright-facing elements get `data-testid`: `restart-bitlocker-none`, `patch-reboot-suspend-bitlocker-toggle`, `patch-bitlocker-execute-required`, `patch-job-result-restart-hold-<deviceId>`.
- No API, schema or migration change. Do not hide the switch when the reboot policy is "never" (it also covers technician and maintenance-window restarts).

## Rulings (proposed; the person approving can overturn any)

1. **One shared box, not one shared dialog.** ui-coherence rule 8 wants one reboot dialog; there are four hand-written confirms plus Force reboot. Merging them is a separate refactor; this wave makes the new control identical everywhere through one component and says so in the PR (count of hand-written overlays added: 0).
2. **Windows-only, shown even when the policy is off.** The dialogs do not know the policy state; the wording covers both cases. Reading the policy per device just to hide a box would add a request to every restart.
3. **The mobile app stays policy-only** (it restarts through `POST /devices/:id/commands` without the field). The docs say so.
4. **The hold reason** shows as its own line on the device's row in the job page ("Restart held: the agent is too old to suspend BitLocker" / "Restart held: BitLocker could not be suspended"), not as a fake patch result.
5. **The arming refusal** shows in one alert on the Patch tab for `patch_bitlocker_execute_required`, on save and on remove; `MFA_REQUIRED` keeps the generic MFA banner. *Revised during execution:* the first draft also showed the alert for `MFA_REQUIRED`, but the feature-link routes run `requireMfa()` before the BitLocker gate, so that refusal is never BitLocker-specific and the alert's "turn the switch off" advice would not help. The alert is marked as a field error, so a refused save keeps the form unsaved and the shell reveals it; turning the switch off clears it.
6. Settings rule 9 is stated in the PR (home: Patch tab restart section; level: partner-wide with the existing assignment overrides; resolver `resolvePatchConfigPolicyForDevice`; places configured 0 → 1), although `PatchTab` is not a `*Settings*` component.

## Review Focus

1. A ticked box carried into the next dialog open, or into a different device's restart.
2. Bulk "all matching" with no loaded OS: the box must still show.
3. The Patch tab saving a policy unchanged while the server refuses an unrelated field: the alert must not claim BitLocker.
4. A hold-only summary row (no patch) rendered as a completed patch.
5. A locale left with English text (the coverage test counts duplicates).

---

### Task 1: Request builders and the shared box

**Files:** Modify `apps/web/src/services/deviceActions.ts` (`sendDeviceCommand` ~:126, `sendBulkCommand` ~:372, `forceRebootDevice` ~:833); create `apps/web/src/components/devices/RestartBitLockerChoiceBox.tsx`; locales `apps/web/src/locales/*/devices.json`. Tests: `apps/web/src/services/__tests__/deviceActions.test.ts`, `apps/web/src/components/devices/RestartBitLockerChoiceBox.test.tsx`.

**Interfaces:** Produces `sendDeviceCommand(..., options?: { bitLockerChoice?: 'none' })` (exact parameter shape: follow the function's existing options pattern), same for `sendBulkCommand`; `forceRebootDevice(deviceId, body: { stepUpGrant?: string; bitLockerChoice?: 'none' })`; `RestartBitLockerChoiceBox({ checked, onChange, visible })` rendering a native `type="checkbox"` with `data-testid="restart-bitlocker-none"`, label and hint from `devices.json`.

- [ ] Failing tests: each builder puts `bitLockerChoice: 'none'` at the top level of the JSON body when asked, and omits the key otherwise; the box renders nothing when not visible, shows label + hint, reports changes.
- [ ] Implement; add the two strings to all 8 `devices.json`; run `cd apps/web && npx vitest run src/services/__tests__/deviceActions.test.ts src/components/devices/RestartBitLockerChoiceBox.test.tsx src/locales src/lib/i18n` → PASS. Commit `feat(web): the "don't suspend BitLocker" box and the request field (#13204)`.

### Task 2: The five restart dialogs

**Files:** `apps/web/src/components/devices/DeviceActions.tsx` (both reboot confirms ~:921 and ~:1424), `DevicesPage.tsx` (single ~:3589, bulk ~:3453; the `pendingDeviceAction` / `pendingBulkCommand` state), `ForceRebootDialog.tsx`, `DeviceDetailPage.tsx` if it builds its own confirm. Tests: `DeviceActions.test.tsx`, `DevicesPage.test.tsx`, `ForceRebootDialog.test.tsx`.

**Interfaces:** Consumes Task 1.

- [ ] Failing tests (per dialog): Windows device → box visible, unticked; tick + confirm → the builder is called with `bitLockerChoice: 'none'`; untick/confirm → called without it; macOS/Linux → no box; reopening after a ticked confirm → unticked. Bulk: mixed selection with one Windows → visible; all non-Windows → hidden; OS unknown ("all matching") → visible. Force reboot: the step-up retry keeps the choice.
- [ ] Implement; run the three test files plus `DeviceDetailPage` tests if touched → PASS. Commit `feat(web): Reboot, Safe Mode, Force reboot and bulk restarts can skip BitLocker suspension once (#13204)`.

### Task 3: The Patch tab switch

**Files:** `apps/web/src/components/configurationPolicies/featureTabs/PatchTab.tsx` (type, defaults, restart section ~:881, error handling), locales `*/policies.json` (`configurationPolicies.featureTabs.patchTab.*`). Test `PatchTab.test.tsx` (add `errorDetail` to the `useFeatureLink` mock).

- [ ] Failing tests: the switch (`data-testid="patch-reboot-suspend-bitlocker-toggle"`, shared `components/shared/Switch.tsx`) shows off by default, shows the help text, and saves `rebootSuspendBitLocker: true`; a loaded policy with it on shows on; it stays visible when the reboot policy is "never"; a save refused with `patch_bitlocker_execute_required` shows the alert `data-testid="patch-bitlocker-execute-required"` (and not the generic banner), while any other refusal, `MFA_REQUIRED` included, keeps the generic banner (see ruling 5).
- [ ] Implement; strings in all 8 locales; run `PatchTab.test.tsx` + locale tests → PASS. Commit `feat(web): the Patch tab's "Suspend BitLocker before restart" switch (#13204)`.

### Task 4: The patch job page shows a held restart

**Files:** `apps/web/src/components/patches/PatchJobDetail.tsx` (`normalizeResult`, row rendering), locales `*/patches.json`. Test `PatchJobDetail.test.tsx`.

- [ ] Failing tests: a result with `restartHoldReason: 'bitlocker_agent_too_old'` / `'bitlocker_suspend_failed'` shows the matching line (`data-testid="patch-job-result-restart-hold-<deviceId>"`); a hold-only summary row (no patch) is not shown as a completed patch titled "—"; results without a reason are unchanged; an unknown reason shows a generic "Restart held" line.
- [ ] Implement; strings in 8 locales; run → PASS. Commit `feat(web): the patch job page says why a restart was held (#13204)`.

### Task 5: Docs

**Files:** `apps/docs/src/content/docs/features/patch-management.mdx` (~:513 table row, ~:585 and ~:589 now-stale sentences), `features/configuration-policies.mdx` (~:220), `features/devices.mdx` (~:95 bulk, ~:112 force reboot), `agents/commands.mdx` (link only, if useful).

- [ ] The switch (what it does, Windows only, PIN/startup-key PCs, up to two restarts, protection back within 24 h while the agent runs, refuses a restart when BitLocker cannot be read or suspended, needs `devices.execute` + MFA to turn on, AI cannot turn it on, needs agent 0.133.0); when not to use it (prefer Network Unlock where available; not for laptops that leave the building); uninstall by hand relies on Windows' count; known limit (an agent downgraded while connected can receive a restart before its stored version changes); the "Don't suspend BitLocker this time" box on Reboot, Safe Mode, Force reboot and bulk; the mobile app follows the policy; the job page's hold line; Windows shows its own "BitLocker suspended" notice. Keep the docs' voice; no new claims beyond the code.
- [ ] Docs build check if quick. Commit `docs: BitLocker suspension before restarts (#13204)`.

### Finish

- `apps/web`: full Vitest run, `astro check`, eslint on changed files; the i18n guards; `packages/shared` untouched.
- One independent review of the whole branch; fix Critical/Important.
- PR: `Closes #13204`, `Part of #12321`; settings rule 9 and the ui-coherence section 6 statement; rulings 1–6.

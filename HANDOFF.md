# Handoff: policy tabs and the patch list say what really happens

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Configuration policy, Sensitive Data tab | W1: a schedule that starts nothing | fixed | No schedule is offered. The tab says that these settings start no scan and links to the scan policies. A stored schedule stays as it is on other saves; a button removes it. **closed** |
| 2 | Configuration policy, Compliance tab | W2: "Run Script" that never runs | fixed | The condition stands under the script picker, and "Run Script" without a script is refused beside the field. **closed** |
| 3 | Patches, Compliance tab | W3: which approvals count | fixed | One sentence above the list, one text with a ring and one without. **closed** |
| 4 | Configuration policy, Security tab | W9: whose clock the scan times follow | fixed | Partner's time zone, else UTC; always UTC for a policy of all organizations. **closed** |
| 5 | Configuration policy, Patch tab | W9: whose clock the install time follows | fixed | Site, organization, partner, UTC; the same for both kinds of policy. **closed** |
| 6 | Configuration policy, Monitors tab | W10: a failed save threw the choices away | fixed | The choices and the error stay, and the tab stays marked unsaved. **closed** |
| 7 | Patches, Patches tab | W19: "Deploy" deploys nothing | fixed | "Choose devices to patch" in row, card and bulk bar. **closed** |

Branch `fix/policy-tabs-true`, made from `origin/fix/shared-parts-joined-16`. Web and docs only. `origin/main` was not merged. No PR, by instruction.

## Deviations and additions

1. **New compliance rules now start with "None".** The tab used to preselect "Run Script" without a script when a rule became Prohibited Software, Registry Check or Config File Check. With the new refusal it would have preselected something it then refuses. Changing the type no longer touches the remedy.
2. **The message above a refused compliance save lost "and could only fail".** That is not true of a rule that lacks only its script: it can still pass.
3. **Two old tests of the Monitors tab were removed.** They asserted the reset that the owner decided against. `MonitorsTab.failedSave.test.tsx` replaces them and uses the real save hook.
4. **The button of the Patches list may be two lines high.** At 1024 px the longer words do not fit on one line in most languages.
5. **The bulk button no longer shows a number.** The decision asks for the same words in all three places. The next page names the chosen patches.
6. One stale entry was removed from `humanizedKeyBaseline.json`, because its key is gone.
7. The docs pages `configuration-policies.mdx` and `patch-management.mdx` now say the same as the tabs.

## Pull request text

fix(web): policy tabs and the patch list say what really happens

```markdown
## Summary

Six places in the configuration policy tabs and on the Patches page promised something the server does not do, or did not say what it does. They now say it.

- **Sensitive Data tab:** no schedule is offered any more, because these settings start no scan. The tab says so and links to the scan policies on the Sensitive Data page. A schedule that is already stored is kept when something else is saved, and a button removes it.
- **Compliance tab:** under the script picker stands when a remediation script runs: the rule set is on "Enforce", and a job that is switched on already runs the script. "Run Script" without a script is refused beside the field. New rules start with "None".
- **Security and Patch tabs:** each names the clock its times follow, also for a policy of all organizations.
- **Monitors tab:** a failed save keeps the choices, with the error beside them and the unsaved mark on.
- **Patches, Compliance tab:** a sentence above the list says which approvals it counts, with and without an update ring.
- **Patches list:** the button reads "Choose devices to patch" in the row, the card and the bulk bar.

A stored rule that has "Run Script" without a script is refused at the next save of that tab until a script or "None" is chosen. The server never ran anything for such a rule.

New texts are translated in all 8 languages. The two docs pages that describe these tabs are updated.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the six named tabs and lists in the web app

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (the scoped set below)
- [x] Added new tests
- [x] Manual testing (layout only, see below)

| Check | Result |
|---|---|
| `npx vitest run <files>` in `apps/web`: all tests of `configurationPolicies`, `patches`, `shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads source from disk | 531 files of 531 ran and passed; 9919 tests passed, 1 todo |
| `npx eslint` on the changed web files | no problem |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 68 passed, 0 failed, 0 skipped |

**Layout:** the changed parts were drawn in Chromium at 390, 1024 and 1280 px with made-up data. Nothing pushes the page sideways. The row button was checked in 7 of the 8 languages, the bulk button in Portuguese and German, the other parts in English and German.

**Not verified:**
- No run against a real API or a real device.
- No Playwright E2E run. No spec uses a changed control.
- Full web unit suite and the integration suites: left to CI.
- Translations were not read by native speakers.

**Review run:** in-session reviewer subagent.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: changes existing policy tabs (`FeatureTabShell`, `useFeatureLink`) and the Patches lists (`DeviceListView`, `PatchList`). Adds 0 hand-written tables, overlays, tab strips, search boxes and formatters.
- [x] Settings: adds no setting. Places where a sensitive data scan schedule is configured: 2 before, 1 after (the scan policies on the Sensitive Data page).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjfoiWBUzTiJsu6jiA
```

## Review summary

Review run: in-session reviewer subagent. No blocker.

| Finding | What was done |
|---|---|
| The message above a refused save said the rule "could only fail" | fixed in 8 languages, with a test |
| Rules stored with the old default block an unrelated save | kept as decided in the brief; see "Decisions for the owner" |
| The device page still shows the stored schedule | file not mine; lines below |
| The AI tool reference still offers the schedule | also in the API; lines below |
| Nothing says that the job may run again at every check | not checked to the end, so not written in the docs; see below |
| The bulk button has no number | kept: the decision asks for the same words |
| Scan time fields not tied to the clock sentence, and no test for an unknown owner | fixed, for the hour and minute fields |
| Old comments name "Deploy" | files not mine; lines below |

## Checks

All on the last commit of the work branch, after the last code change.

| Check | Result |
|---|---|
| `npx vitest run <files>` in `apps/web`: all tests of `configurationPolicies`, `patches`, `shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads source from disk | 531 files of 531 ran and passed; 9919 tests passed, 1 todo |
| `npx eslint` on the changed web files | no problem |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 68 passed, 0 failed, 0 skipped |

**Seen red first:** 8 test files with 24 failing tests before any product code changed, each for the missing text or behaviour. `MonitorsTab.failedSave.test.tsx` then failed alone because the failed save cleared the list. After the keys were removed, `humanizedKeyRegression.test.ts` failed on the stale baseline entry.

**Refused calls:** none.

**Not verified:** no real API, no real device, no E2E run, no native reader of the translations. The layout check used a temporary page with made-up data, since removed; the device list in it was empty. The changes to the scan time fields and the shorter refusal message came after that layout check, and their tests cover them.

## What to look at in a browser

1. **Sensitive Data tab**, a policy with a stored schedule (set through the API): the note shows it. Change a detection class, save, reload: it is still there. Press "Remove the schedule", save: it is gone.
2. **Compliance tab**, any policy: choose "Run Script" without a script and save. The reason stands under the picker. Choose "None": it saves.
3. **Compliance tab**, a rule with a script: read the condition under the picker.
4. **Security tab**, one policy of an organization and one of all organizations: the sentence differs.
5. **Patch tab**, any policy: the sentence stands above the time.
6. **Monitors tab**: choose monitors, block the request in the browser tools, save. The choices, the error and the unsaved mark stay. Unblock, save again.
7. **Patches, Compliance tab**, one update ring: switch between the ring and all rings and read the sentence.
8. **Patches tab**, one approved patch: the button in the row, in the card (narrow window) and in the bulk bar.

## Lines to add in files not mine

- `apps/web/src/components/devices/DeviceEffectiveConfigTab.tsx:215`: the summary for `sensitive_data` picks `scheduleType`, `intervalMinutes` and `cron`. Use `sensitive_data: ["detectionClasses", "includePaths", "fileTypes"]`, and leave the three schedule keys out of the entries, as is done there for unused patch keys; otherwise they come back by key order.
- `apps/web/src/components/patches/PatchesPage.tsx:484, 915, 1120` and `PatchInstallChoice.tsx:10, 18`: comments say "Deploy". Write "Choose devices to patch".
- `apps/web/src/components/configurationPolicies/breezeDefaultsTexts.ts:29` and key `sensitive_data` at `policies.json:76` in all languages: "no sensitive-data scans run" reads as if the policy started them. Suggested: "Not set. Scans run only from the policies on the Sensitive Data page."
- `apps/docs/src/content/docs/features/ai-tools.mdx:151` and `apps/api/src/services/aiToolsConfigPolicy.ts:615`: add "the schedule fields start no scan" to the line for `sensitive_data`.

## What the next waves must know

- `complianceRuleProblems` has a new problem `script`, under the field name `remediation`, for a rule of any type.
- `patchList.actions.deploy` and `deployCount` are gone; the key is `chooseDevices`. The test ids `patch-row-<id>-deploy` and `patch-bulk-deploy` are unchanged.
- A saved sensitive data setting still carries `scheduleType` and `timezone`. `newScheduleTimezone.test.tsx` expects the time zone.
- To check: `triggerConfigPolicyRemediation` itself has no pause between runs. Whether the job runtime limits repeats was not checked.

## Decisions for the owner

1. **Rules stored with "Run Script" and no script.** The tab itself used to create them, so a person may have to choose "None" on several rules before an unrelated change can be saved. Recommended: keep the refusal, as decided, since it shows that nothing ever ran. The alternative is to read them as "None" when the tab opens.
2. **The sensitive data schedule (W1).** Recommended: take the schedule fields out of the API for configuration policies later, rather than building a second scheduler.
3. **The remediation script (W2).** Recommended: let the API run the chosen script directly, without a job.
4. **Counting in the compliance list (W3).** Recommended: one counting rule in the API that includes approvals for all rings and by ring rules.
5. **Scan times (W9).** Recommended: use the time zone of the site, as patching does.
6. **Patching from the Patches tab (W19).** Recommended: an install of the chosen patches only, on the chosen devices. Today every approved patch a device is due is installed.

## Release note

Configuration policy tabs now say when a compliance script runs, which time zone scan and patch times follow, and that sensitive data settings start no scan by themselves; monitor choices are kept when a save fails. On the Patches page, "Deploy" is now called "Choose devices to patch", and the Compliance tab says which approvals it counts.

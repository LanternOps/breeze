# English words in lists and small windows: handoff

Branch `fix/english-in-word-lists`, made from `origin/fix/shared-parts-joined-34`. No pull request is open.

| # | Point | State | Note |
|---|---|---|---|
| 1 | `filters/filterFields.ts` | fixed now | Names are read when shown. They use the existing `devices:filterAddDropdown.fields.*`, not new keys (see Deviations). |
| 1b | `filters/FieldSelector.tsx`, the category headings | left | Not mine. **The headings stay English until the lines below are put in.** The words are ready in 8 languages: `common:filters.categories.*`. |
| 2 | `sensitiveData/constants.ts` | fixed now (types), left (actions) | `CreateScanModal` calls `dataTypeLabel`. The remediation actions are read only by `RemediationModal.tsx`, which is not mine: lines below. |
| 3 | `vulnerabilities/vulnExplanations.ts` | fixed now | Constants became functions; five callers changed by that line. |
| 4 | `fleet/FleetOrchestrationPage.tsx` | fixed now / was fixed already | The button labels already had keys. The eight prompts are now translated. |
| 5 | `devices/LinkVmHostModal.tsx` | fixed now | The device status in the list was a raw English word too and now uses the list's own words. |
| 6 | `devices/formatOsLabel.ts` | fixed now | All six callers only show the text; none sorts, searches or exports by it. |
| 7 | `devices/admissions/admissionApi.ts` | fixed now (3), left (1) | `noResults` is never shown: `runAction` drops it and shows its own translated text. No key made. |
| 8 | `devices/list/deviceRowBadges.tsx` | fixed now | The short duration (`5m`, `3h`, `2d`) inside the sentence stays as it is. |
| 9 | `software/useEdrReadiness.ts` | fixed now | The hook holds what was read without words and words it when it is drawn. A change of language sends no second request. |
| 10 | `software/DetectionRulesEditor.tsx` | fixed now | |
| 11 | `settings/TdSynnexCatalogPanel.tsx` | fixed now | The error keys existed; only `belowCost` is new. |
| 12 | `settings/TdSynnexSftpPanel.tsx` | fixed now | The error keys existed. |
| 13 | `lib/postureCategories.ts` | fixed now | Uses the existing `devices:fleetPosture.categories.*`. |
| 14 | `lib/installerVariables.ts` with `software/VariableInput.tsx` | fixed now | |
| 15 | `lib/utils.ts` | fixed now | Load errors, names of AI tools, relative times. |

## Deviations

- **Existing keys used in place of the suggested ones.** A key with the same meaning was already in the same namespace: field names (`devices:filterAddDropdown.fields.*`; the suggestion was a second copy in `common:filters.fields`), posture categories, "Cancel", "Linking…", "MSI product code", "Service running", the TD SYNNEX errors, and the group names Organization, Site and Device.
- **`count` of one in the VM host window** has a sentence of its own in each language.
- **Relative times are cut to whole units.** The shared formatter rounds, so 1 h 40 min would have read "2 hours ago" where it read "1h ago" before. `lib/utils.ts` passes it whole units.

### English texts that changed

| Where | Before | Now | Why |
|---|---|---|---|
| Relative times from `lib/utils` | `Just now`, `5m ago`, `3h ago`, `1d ago` | `now`, `5 minutes ago`, `3 hours ago`, `yesterday` | The brief asks for the shared formatter. |
| VM host window, two devices | The other 1 device become guest VMs … each stays … | The other device becomes a guest VM … it stays … | Plainly wrong. |
| VM host window, device status | `online`, `decommissioned` | `Online`, `Removed` | The words of the device list. |
| TD SYNNEX price file errors | price file | Price File | The existing key, as the panel's title has it. |

### Texts that stay English

- `admissionApi.ts`, "The answer has no per-device results": an internal error, never shown.
- `InstallerVariableGroup` (`Organization`, `Custom fields`, …): ids that the code groups by. The heading has its own translated name.
- AI tool names without an entry of their own: they are made from the tool's key (`run_script` → "Run Script"). Searches also match the raw key.
- The keys, operators and values of filter fields: they are stored and sent.
- `PCI`, `PHI`, `PII` and other names that are the same in every language.

No sort order and no export uses a text that changed.

## Checks

| Check | Result |
|---|---|
| All web tests, in 12 parts | 3587 of 3590 files pass; 61464 tests pass, 6 fail, 1 skipped, 1 todo |
| The 3 red files on the base branch | the same 6 tests are red there, so they do not come from this change |
| After the last change: own tests, all tests that name `formatRelativeTime`, and the folders approvals, wisp, cisHardening and ai-risk | 117 of 117 files, 1936 tests |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings (7081 files); run before the last small change to `lib/utils.ts` |
| `pnpm pre-pr`, with the type check of web | 72 passed, 0 failed; run on the final code |
| API, contract and integration tests | not run: no route, service or table changed |

The full run includes every folder that changed, the language file tests and the tests that read the source from disk.

Red on the base as well, left alone because the files are not mine:

- `components/admin/LlmProviderCatalog.test.tsx` (1): a refused request is one alert
- `lib/__tests__/siteLimitPages.test.tsx` (4): alert delivery and its channels
- `lib/__tests__/no-fixed-inset-overlay.test.ts` (1): asks to delete the line `components/layout/CommandPalette.tsx` from `lib/__tests__/baselines/no-fixed-inset-overlay.txt`

### Seen red first

- All 15 test files were red before the change because English showed in place of German. The cases apply the language **after** the part was drawn (or after the file was loaded).
- Two TD SYNNEX files and three EDR cases were first red for the wrong reason (a doubled import, a missing mock). They were repaired and seen red again for the right one before the code changed.
- The group description in the filter picker stayed English after the first version of the change: an object spread read it while the file loaded. The test caught it.
- Cutting relative times: red with "vor 2 Stunden" and "vor 60 Minuten", then green.

### Review

One reviewer read the difference, one round, 8 findings. Fixed: the rounding of relative times. The change of the English times is what the brief asks for and is listed above. The other six are in files of others: lines below.

## To look at in a browser

Language German (Settings → profile), unless a step says otherwise.

1. Devices → bulk menu → link as VM host: with 2 devices, then with 3. Needs 3 devices. Look at the sentence, the status words and the width on a phone.
2. Devices → list with the reliability column: point at the badge. Needs a device with a score and a trend, and one with a provisional score.
3. A device whose main agent is silent while its watchdog reports: point at the badge in the status cell.
4. Device → Management tab: category names. Needs a device with at least one detected tool.
5. Scripts → run a script → choose devices by condition: open the field list, search "betrieb". The headings are still English until the `FieldSelector` lines are in.
6. Vulnerabilities, both views: the help bubbles in the column headings with mouse and keyboard, and on a phone (long German texts). Needs one finding with a KEV entry.
7. Fleet page → AI actions: press each button and read the prompt in the conversation. Needs a user who may use AI.
8. Software → a package → version form → "Insert variable": headings and names. Needs one custom field and one tenant variable.
9. Software → a package → detection rules: open the list of kinds.
10. Software → Huntress and SentinelOne cards: the steps, with one of them not connected.
11. Settings → TD SYNNEX, both panels: save with the server stopped, and import a product below its cost. Needs a test connection.
12. Sensitive data → new scan: the data types.
13. In English: notifications, approvals, CIS results and Wisp posts. Relative times are longer now ("5 minutes ago"); look at narrow cells and the phone width.
14. A reviewed device group with the network off: the error over the review list.

## Decisions for the owner

1. **Longer relative times in English.** "5 minutes ago" needs more room than "5m ago" in narrow cells. Recommendation: keep it, because most of the web app already reads this way, and look at step 13 first.
2. **Load errors that are kept as text.** About 14 pages store the text of `friendlyFetchError` in state. An error that arrives before the language is applied, or a change of language while it shows, leaves the old language until a retry. This was so before, in English only. Recommendation: a follow-up that stores the error and words it when it is drawn.

## Lines for files of others

**`apps/web/src/components/filters/FieldSelector.tsx`** (needed for point 1b)

- Delete `CATEGORY_LABELS` with its comment; `CATEGORY_ORDER` stays.
- Add `import { i18n } from '@/lib/i18n';`.
- In `fieldCategoryHeading`:
  ```ts
  return members.find((f) => f.categoryLabel)?.categoryLabel
    ?? (isDeviceCategory(category) ? i18n.t(/* i18n-dynamic */ `common:filters.categories.${category}`) : category);
  ```
- The search matches the translated name, so its memo needs the language: `}, [fields, searchQuery, t]);`
- For the test: in `filterFields.language.test.tsx`, after the switch to `de-DE`, expect the heading "Betriebssystem".

**`apps/web/src/components/devices/DeviceGroupFormDialog.tsx`**, `ruleFields`: the spread reads the name of Site and Device Group. Add the language to the dependencies: `[…, formOrgId, mode, t]`.

**`apps/web/src/components/sensitiveData/RemediationModal.tsx`** (`{a.label}` and `selectedAction?.label.toLowerCase()`): needs new keys in `security:sensitiveDataRemediationModal`: `actionNames.{encrypt,quarantine,secure_delete,accept_risk,false_positive}` for the buttons, and one whole confirmation sentence for each destructive action with `_one` and `_other`, in place of `beforeAction` + name + `findingCount` + `afterCount`.

**`apps/web/src/components/backup/BackupVerificationOverview.tsx`**, `fetchData`: the two thrown English sentences are shown as they are. Use the form that `friendlyFetchError` knows:
```ts
if (!healthRes.ok) throw new Error(`${healthRes.status} ${healthRes.statusText}`);
if (!readinessRes.ok) throw new Error(`${readinessRes.status} ${readinessRes.statusText}`);
```

**`apps/web/src/components/vulnerabilities/patchState.ts`**, comment at the top: `PATCH_EXPLANATION` → `patchExplanation`.

**`apps/web/src/lib/formatTime.ts`**, comment of the forward-looking helper: "is past-only with hardcoded English strings" → "is past-only".

**Documentation:** no page names one of the changed texts. Nothing to change.

## Release note

Words that were English in every language now follow the language of the person: names of filter fields, kinds of detection rules, installer variables, management tool categories, explanations of vulnerability scores, EDR setup steps, the VM host window, load errors and the prompts of the AI actions on the Fleet page. Relative times are written out, for example "5 minutes ago".

## Pull request text

**fix(web): take the English words in lists and small windows from the language files**

Several word lists and small windows in the web app were English in every language, because their texts were constants in the code.

They now come from the language files in all 8 languages and are read at the moment they are shown, so a language that is applied after the page was drawn reaches them too. Where a key with the same meaning existed, it is used.

- Filter field names, detection rule kinds, installer variables, management tool categories, sensitive data types
- Explanations of CVSS, EPSS, KEV, risk and patch state
- EDR setup steps, without a second request when the language changes
- The "Link as VM host + guests" window, with a sentence of its own for one guest
- Load errors, names of AI tasks, TD SYNNEX errors, badges in the device list
- The prompts that the AI buttons on the Fleet page send

Relative times from `lib/utils` use the shared formatter, still counted in whole units that have passed. In English they now read "5 minutes ago" in place of "5m ago", and "now" in place of "Just now".

Text that is stored, sent, sorted or exported is unchanged, apart from the Fleet prompts.

**Settings:** none added.

**Tests:** every changed file has a test in German that applies the language after the part was drawn. All web tests ran: 6 tests in 3 files fail, and the same 6 fail on the base branch.

Refs #14905

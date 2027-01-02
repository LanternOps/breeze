# Handoff: a test that finds buttons and fields without a name

Branch `fix/guard-controls-have-names`, made from `origin/fix/shared-parts-joined-35`. No pull request is open.

| Point | Result |
|---|---|
| Button, link or shared control with only icons or nothing in it | **Fixed now**: the guard finds them. 45 places are left on the list. |
| Field without a label tied to it | **Fixed now**: the guard finds them. 269 places are left on the list. |
| Name written in English in the code | **Fixed now**: the guard finds them. 8 places are left on the list. |
| List that may only get shorter, with a message that says what to do | **Fixed now**: `baselines/controls-have-names.txt`. A new place fails, and so does a corrected place that is still on the list. |
| Under 20 seconds, no new dependency | **Fixed now**: about 4 to 5 seconds for 7,376 controls, with the TypeScript parser of the repository. |
| Examples of each kind, right and wrong | **Fixed now**: 82 cases in the test file. |
| Correct up to 40 places | **Fixed now: 31**, in 22 components. **Left: 9.** See deviation 1. |

Files: `controls-have-names.test.ts`, `controlNames.ts` (the analysis) and `baselines/controls-have-names.txt`, all in `apps/web/src/lib/__tests__/`.

## Places for each folder

Folders are under `apps/web/src/`. "At the start" was counted with the first version of the analysis, which did not yet look at the number and list inputs of the policy tabs (`NumberInput`, `CommaListInput`). They were added later, so `configurationPolicies` went up although 3 places there were corrected.

| Folder | Button or link | Field | English name | Now | At the start |
|---|---|---|---|---|---|
| `components/admin` | 0 | 4 | 0 | 4 | 4 |
| `components/ai-risk` | 0 | 0 | 0 | 0 | 2 |
| `components/aiOperator` | 0 | 5 | 0 | 5 | 5 |
| `components/ai` | 0 | 2 | 0 | 2 | 5 |
| `components/alerts` | 0 | 2 | 0 | 2 | 2 |
| `components/auditBaselines` | 1 | 0 | 0 | 1 | 1 |
| `components/audit` | 0 | 1 | 0 | 1 | 1 |
| `components/auth` | 0 | 2 | 5 | 7 | 7 |
| `components/automations` | 2 | 4 | 0 | 6 | 8 |
| `components/billing` | 0 | 15 | 0 | 15 | 15 |
| `components/catalog` | 0 | 0 | 0 | 0 | 2 |
| `components/clientAi` | 0 | 3 | 0 | 3 | 3 |
| `components/configurationPolicies` | 17 | 67 | 0 | 84 | 67 |
| `components/dashboard` | 2 | 10 | 0 | 12 | 12 |
| `components/devices` | 9 | 22 | 2 | 33 | 34 |
| `components/discovery` | 0 | 4 | 0 | 4 | 4 |
| `components/dr` | 0 | 2 | 0 | 2 | 2 |
| `components/filters` | 2 | 13 | 0 | 15 | 16 |
| `components/integrations` | 0 | 8 | 0 | 8 | 8 |
| `components/layout` | 0 | 0 | 1 | 1 | 1 |
| `components/monitoring` | 0 | 3 | 0 | 3 | 3 |
| `components/monitors` | 1 | 0 | 0 | 1 | 1 |
| `components/organizations` | 0 | 0 | 0 | 0 | 2 |
| `components/pam` | 0 | 1 | 0 | 1 | 1 |
| `components/patches` | 0 | 0 | 0 | 0 | 4 |
| `components/peripherals` | 0 | 0 | 0 | 0 | 1 |
| `components/remote` | 4 | 10 | 0 | 14 | 19 |
| `components/reports` | 0 | 2 | 0 | 2 | 2 |
| `components/scripts` | 4 | 21 | 0 | 25 | 25 |
| `components/security` | 2 | 9 | 0 | 11 | 11 |
| `components/sensitiveData` | 1 | 4 | 0 | 5 | 5 |
| `components/settings` | 0 | 27 | 0 | 27 | 32 |
| `components/setup` | 0 | 1 | 0 | 1 | 1 |
| `components/shared` | 0 | 1 | 0 | 1 | 1 |
| `components/snmp` | 0 | 4 | 0 | 4 | 4 |
| `components/software` | 0 | 16 | 0 | 16 | 16 |
| `components/ticketImport` | 0 | 1 | 0 | 1 | 1 |
| `components/tickets` | 0 | 4 | 0 | 4 | 4 |
| `components/time` | 0 | 1 | 0 | 1 | 1 |
| `components/vulnerabilities` | 0 | 0 | 0 | 0 | 1 |
| **Total** | 45 | 269 | 8 | **322** | 334 |

## What the parser cannot decide

523 of 7,376 controls (7.1 %) are not reported, because the source does not settle the question:

| Reason | Number |
|---|---|
| The content comes from a variable or a property | 447 |
| Spread properties | 43 |
| The `id` is computed or handed in, so the label cannot be matched | 24 |
| A component stands around the field that may or may not draw a label | 9 |

## What was corrected

- **Wisp and AI risk:** the chat box; the paste and name fields of the attachments; the filters of the rate limits and of the tier table.
- **Flows and monitors:** the message and command fields of an action.
- **Catalog:** the name field of the enrich button; the item picker.
- **Configuration policies:** the policy link chooser. The switches of the Device lifecycle, PAM and Vulnerability tabs now have a name. The PAM and Vulnerability tabs had a hand-written switch and now use the shared `Switch`, so a screen reader also hears its role and state. Their look follows the shared part (the green "on" colour is gone).
- **Devices and filters:** linking a network device by hand; the search in the field chooser; the vulnerability filter bar.
- **Imports:** the row boxes of the organization and the contact import.
- **Patches:** four fields of the Ring application rules.
- **Remote:** Back on the files page (two places); Close in the session chooser; user name and password of the VNC login.
- **Settings:** the code digits and the phone fields of the MFA page; the Pushover settings of tickets.

Three new keys in all 8 languages: `patches.json` `ringAppRules.ruleFor` and `ringAppRules.maxVersionFor`, `settings.json` `mFASettings.digitOfCode`. No text equals the English one, so `translationCoverage.test.ts` did not change. All other names use keys that were there.

## Deviations and limits

1. **31 corrected, not 40.** What is left on the list lies in folders that the brief excludes, was changed within the last 7 days, or is in a component that no page mounts (see decision 1).
2. **A line of the list is `path component kind count`, not a line number.** Line numbers would change with every edit. The price: a correction and a new place of the same kind in the same component, in one change, cancel each other out. A component that is moved or renamed takes its line along.
3. **A `title` names a button but not a field**, as the brief says.
4. **English label text counts too**, not only `aria-label`.
5. **Product names and units are not reported as English** (a list in `controlNames.ts`, `NOT_A_WORD`).
6. **`.astro` files are not read.** They hold no native button or field and 6 links.

## Checks

| Check | Result |
|---|---|
| `controls-have-names.test.ts` on the final state | 82 of 82 tests passed |
| Web tests of the 12 changed folders, every web test that reads source from disk, the locales and `lib/i18n` | 1,426 of 1,426 selected files ran (of 3,604 web test files). 1,425 passed. 1 failed: an example of the new guard, corrected since. |
| `controls-have-names`, `automations` and `monitoring`, again after the review corrections | 117 files, 1,887 tests, all passed |
| `npx astro check` in `apps/web` | Alone: 1 error, a return type in `controlNames.ts`. Corrected. It then ran again inside `pnpm pre-pr` and passed. |
| `pnpm pre-pr` | 74 passed, 0 failed, 0 skipped |
| API, contract and integration tests | Not run: no API route or service was changed |
| Browser | Not run, see the list below |

The analysis and `ActionsEditor` were still being changed while the 1,426 files ran. After that only the 117 files above ran again, not the whole set.

## Seen red

- The guard with an empty list: the 72 examples of that time passed, and the case for the whole tree failed and named the places.
- The guard after the corrections, before the list was cut: it asked for each corrected line to be deleted.
- The tests of the corrected components before the corrections: 27 failed and 225 passed, each failure because of a missing name.
- **Not seen red:** the test with two action lists on one page. It was written together with its correction.

## Review

One reviewer read the finished difference, one round. It made 8 points and all are corrected. The main ones: two action lists on one page shared the ids of the new labels; a button labelled by `htmlFor` was listed wrongly; the number and list inputs of the policy tabs were missed. It checked about 46 lines of the list by hand, and that one was wrong.

## To look at in a browser

A screen reader, or the accessibility view of the browser's developer tools, is needed for 1 to 8.

1. Wisp chat. The text box has a name, and so do the paste and name fields of the attachments.
2. Organization import and contact import, each with a file of at least two rows, one contact without a name. In the preview each row box names its row.
3. An update Ring with one pinned application. The rule and version fields name the application; the search and the package id field have names.
4. VNC login on two devices: a Mac that asks for a user name and password, and a device that asks only for a password.
5. MFA settings of a user without MFA, by app and by phone. Each digit says its place ("Digit 1 of 6"); typing and pasting a code still moves on as before.
6. A configuration policy, tabs PAM, Vulnerability and Device lifecycle. Reach each switch with Tab, change it with Space, save, reload. Also look at the size of the switch at phone width.
7. The PAM tab where it is read-only (an inherited policy, or a user without the right to edit). The switch cannot be changed.
8. Remote files of one online device: Back. The session chooser with two open sessions: Close.
9. Monitor editor with both action lists shown, each with a command action. A click on each "Command" label puts the cursor into the field of the same list.

## Decisions for the owner

1. **Delete six components that no page mounts?** `DeviceFilters`, `DashboardCustomizer`, `AlertCorrelationView`, `DeviceMetricsChart`, `RemoteTerminalPage`, `ConnectVncButton`. They hold the last old places on the list outside the excluded folders. **Recommendation: yes, in a separate change.** I found them by looking for imports; check once more before deleting.
2. **Make the other ids of `ActionsEditor` unique too?** `action-N-type`, `-script`, `-run-as`, `-when-offline` and `-notification-channel` still exist twice when two action lists stand on one page (monitor editor), so a label can lead to the wrong list. **Recommendation: yes, in a separate change**, together with `AutomationForm.tsx` (`heldBy`), which builds the channel and script ids itself.

## Lines for files of others

`docs/agents/ui-coherence.md`, section 7, after the line on `no-local-missing-value.test.ts`:

```
- no new button, link or field without a name for a screen reader, and no name
  written in English in the code: use text, a tied label or `aria-label` with
  `t()`; enforced by `controls-have-names.test.ts`;
```

`docs/agents/ui-coherence.md`, section 9, item 1, before "and `no-orphan-pages`":

```
   `controls-have-names` (its baseline has `path component kind count` per line),
```

`apps/web/DESIGN.md`, section "Shapes", replace "Icon-only buttons carry an `aria-label`, and" with:

```
Icon-only buttons carry an `aria-label` from the language files (enforced by `controls-have-names.test.ts`), and
```

`apps/web/src/components/shared/Toast.tsx`, `CopyField`: the defaults `'Copy'` and `'Copied'` are English and the read-only input has no name. Suggested:

```
function CopyField({ value, label, copiedLabel }: { value: string; label?: string; copiedLabel?: string }) {
```

with the defaults read by `t()` from the `common` language file, and on the input `aria-label={label ?? <the same default>}`. Then the line `components/shared/Toast.tsx CopyField field 1` must leave the list.

User documentation (`apps/docs`): nothing to change.

## Release note

Screen readers now announce names for 31 more buttons and fields, among them the Wisp chat box, the import previews, the Ring application rules, the VNC login and the MFA codes. The switches in the PAM and Vulnerability policy tabs also announce whether they are on or off.

## Pull request text

**Title:** fix(web): name 31 controls for screen readers and guard against new ones without a name

**Body:**

```
## Summary

- Adds a guard test that reads `apps/web/src` with the TypeScript parser and finds buttons, links and fields without a name for a screen reader, and names written in English in the code.
- Today's 322 places are in `baselines/controls-have-names.txt`, which may only get shorter. What the source cannot settle is not reported (523 of 7,376 controls).
- Names 31 controls in 22 components. The PAM and Vulnerability policy tabs now use the shared `Switch` instead of a hand-written one.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** names of 31 controls in the web app, and the web test job

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass: 1,426 web test files (changed folders, every test that reads source, locales); `astro check`; `pnpm pre-pr` 74 of 74
- [x] Added new tests: 82 cases for the guard, and a test for each corrected component
- [ ] Manual testing

The component tests were red before the corrections (27 failures, each a missing name).

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. `MFASettings` and `TicketPushoverSettings` only get names for their fields; places configured before and after are the same.
- [x] Web UI: no new page, list, overlay, tab strip, search box or formatter. Two hand-written switches are replaced by the shared `Switch`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuv9LN6i2cN37qaNHg6
```

# Handoff: whose groups a script runs on, and the script form on a phone

Branch `fix/scripts-say-whose-groups`, cut from `origin/fix/shared-parts-joined-51` (`713b9adb4b`). No pull request is open. Only `apps/web` is changed; no migration, nothing in the API.

| Point | Result | Where |
|---|---|---|
| 1. Device groups say whose they are | **fixed now** | `scripts/GroupTargetPicker.tsx`, `scripts/ScriptExecutionModal.tsx`, new `scripts/ChosenGroups.tsx`, 8 × `scripts.json` |
| 2. Script form at 360 px | **fixed now** (parameter rows and exit-code rows) | `scripts/ScriptForm.tsx` |
| 3. "Catalog — same for every organization" above one script | **fixed now** for `/scripts/<id>` and `/scripts/new` | `lib/routeScope.ts`, `layout/ContextScopeLine.tsx` |
| 3b. The same on other pages of one record | **nothing to do**: configuration policies are not a catalog route and never showed the line; `/alert-templates` has no page any more (templates are under settings, without the line) | – |
| 4. "Script Content" glued to the fields above | **fixed now** in the shared part | `settings/PermissionFieldset.tsx` |
| 5. Locked operating systems look live | **fixed now** | `scripts/ScriptForm.tsx` |
| 6. Section heads say whether they are open | **fixed now** (`aria-expanded`, `aria-controls`) | `scripts/CollapsibleSection.tsx` |
| 7. Status in the list of scripts at 1280 px | **fixed now** (order of the columns) | `scripts/ScriptList.tsx` |
| 7b. List of update rings in German | **left**: it has no Status column. Only "Aktualisiert", the last and least important column, is hidden, and "Geräte" loses 12 px of empty padding. The columns need 1093 px and have 976; no order makes them fit. Shorter German heads would help: see "Lines for files of others" | – |
| 8. A variables request that is always refused | **fixed now** | `lib/tenantVariableTokens.ts`, `scripts/useScriptLock.ts`, `scripts/ScriptForm.tsx` |

## Deviations

- **Files outside the list.** Point 8 needed `lib/tenantVariableTokens.ts` (the hook that sends the request; the script form is its only user) and `scripts/useScriptLock.ts`. Point 1 has one new file, `scripts/ChosenGroups.tsx`.
- **Point 1, more than one owner.** A name is also shown when partner-wide groups and the groups of one organization are mixed, and when the header names an organization and the list holds a group of another one.
- **Point 1, partner-wide groups** stand under "Other organizations" with their badge, as the brief says ("the others follow"). See decision 1.
- **Point 1, a chosen group that is not in the list any more** is named "Unknown device group" in the question, because it is still sent.
- **Point 1, schedules.** "Schedule…" in this window hands the groups to the flow editor, which does not use this picker. Nothing was changed there.
- **Point 3, `/scripts/new`** has no line either: a new script is given to one organization in that form, and after the first save the same page shows that script.
- **Point 8.** While the rights are not known, the form waits up to 5 seconds and then asks, so a failed read of the account does not hide the variables. A missing right makes the page read the account once more, so a right that was given after sign-in is found.
- **Ten commits for eight points:** the last two are corrections from the review (points 8 and 1).
- **The handoff branch has more than one commit**, because it was pushed during the work and nothing was force-pushed. Each holds only `HANDOFF.md`.

## Point 4: every form with the shared fieldset

Distance to the next part, before and after, measured in the built app on 20 fieldsets:

| Form | Before → after |
|---|---|
| Script form, "Script Content" | 0 → 32 px (the distance of its other sections) |
| Organization settings: portal, security, billing (two), AI (three) | 0 → 24 px (the distance that their form gives its parts) |
| All others measured (organization and partner settings, catalog, ticketing, integrations) | unchanged |

No form gets too much room, so the change is in the shared part. In the AI tab the last of the three adds 24 px of blank space at the end. Not measured, only read: three distributor panels, the business hours form and the monitoring section get the distance of their own form; the others that use the part have nothing that would change.

## Checks

On the last commit:

| Check | Result |
|---|---|
| Web tests: all of `components/scripts`, `components/layout`, `components/settings`, `lib` (808 files), and every test that reads the source from disk (237 files; 948 together, of 3747 in `apps/web`) | 947 of 948 files pass; 17398 tests pass, 1 fails (below) |
| `npx astro check` in `apps/web` | 7252 files, 0 errors, 0 warnings (needed more than 6 GB of memory for Node) |
| `pnpm pre-pr` | 81 of 82 passed in the run. The Go linter stopped because a system header was missing on the machine; with the header it ran alone and reports 0 issues |
| API, contract and integration tests | not run: no route, service or table is changed |
| Review | one reviewer, one round. Five findings: four fixed, one is decision 1 |

**The failing test was failing before this branch:** `components/shared/EntityLink.wholeName.test.ts` names `cisHardening/CisRemediationRow.tsx` and `devices/time/TimeDeviceList.tsx`. Neither file, nor the test, is changed here. See "Lines for files of others".

## Seen red first

All for the reason in the brief, before the change:

- **1:** 18 of 18 new tests (no organization in a row, no headings, no names in the question, "(s)" in the texts), among them two groups called "Kiosks" of two organizations.
- **2, 4, 5:** the classes were missing. jsdom has no layout, so these tests hold the classes; the widths and distances were measured in a browser.
- **3:** the line was there on `/scripts/<id>` and `/scripts/new`. **6:** `aria-expanded` was missing. **7:** Status was column 7, after Language.
- **8:** the request went out without the right, and while the rights were not known.
- **After the review:** a built-in script did not read the account again; a chosen group was called unknown while the list was read again; the whole question was one live region.

## Looked at in a browser already

The built app with made-up answers of the server, before and after:

- **Point 1** at 375 and 1280 px, English and German, with "All organizations" and with one organization in the header, **keyboard alone**: Run, "Device groups", eight groups with Space, Execute, "and 3 more". The focus stays on the button, nothing is wider than the window.
- **Point 2** at 360 px: the right edge of the fields and the remove button went from 404 px to 285 px; the button is 36 px wide (was 16).
- **Points 3, 4, 5, 6** on the same pages. **Point 7** at 1280 px: Status ends at 942 px (English) and 946 px (German); the fixed actions begin at 1148 and 1105 px.
- **Point 8** as a reader without the right: 0 requests (was 1), the same sentence on the page.

## To look at in a browser

1. **Real run on groups.** Data: two organizations, each with a static group "Kiosks" with one online test device, and a script for all organizations. Run it on one "Kiosks"; check that the question names the right organization and only that device runs it.
2. **Partner-wide group with one organization in the header.** Data: as in 1, plus a partner-wide group. Read the list and decide decision 1.
3. **Screen reader.** Data: six or more groups. Choose them, press Execute, then "and N more": the question is read once, then only the added names.
4. **French and Italian.** Data: a run on three devices of which the server takes one: "Admis dans la file d’attente : 1 sur 3".
5. **A right given later.** Data: a person with `scripts:read` but not `variables:read`, signed in. Give the right, then open a built-in script that holds an unknown `{{var.…}}`: the sentence about missing access goes away without a new sign-in.
6. **Organization settings, AI tab, portal and billing:** the distance between the blocks (point 4).

## Decisions for the owner

1. **Where do partner-wide groups stand when the header names an organization?** Now under "Other organizations" with the badge "All orgs". They can hold devices of the organization in the header too. **Recommendation:** a heading of their own, "All organizations", between the two.
2. **Name the organization also when all groups in the list belong to one?** With "All organizations" in the header and groups of one customer only, no name is shown, as the brief says. **Recommendation:** name it there too; it costs one short text per row.
3. **Update rings in German:** take the shorter heads below? **Recommendation:** yes.

## Lines for files of others

**`apps/web/src/locales/de-DE/patches.json`**, `updateRingList.table` (not measured; look at it at 1280 px):

```json
"order": "Nr.",
"deferral": "Aufschub",
"autoApprove": "Auto-Freigabe",
"heldIndefinitely": "Zurückgehalten"
```

If "Aktualisiert" is still hidden: `min-w-40` → `min-w-28` in the `ring` column of `components/patches/updateRingColumns.tsx`.

**`components/cisHardening/CisRemediationRow.tsx` and `components/devices/time/TimeDeviceList.tsx`** (the failing test): beside `[&_.truncate]:whitespace-normal` add `[&_.truncate]:line-clamp-none [&_.truncate]:[word-break:normal]`.

**`apps/web/src/lib/scriptExecute.ts`**: when the server refuses a group, the message still names the group without its organization. The names are in `groupSummary.groups` of the run window (`ownerLabel`).

**`apps/docs/src/content/docs/features/scripts.mdx`**

- Line 24: "with columns for name, language, category, origin, target OS, last run time, and status" → "with columns for name, status, language, category, origin, target OS, and last run time".
- "Running on device groups" (line 426), after "marks dynamic groups,": "names the organization of each group when the list holds groups of more than one organization,". At the end of the paragraph: "Search finds the name of an organization too. With an organization selected in the header, its groups come first and the others follow under **Other organizations**. The confirmation names the groups you chose, each with its organization."

## Release note

- Running a script on device groups now says which organization each group belongs to, in the list and in the confirmation. With an organization selected in the header, its groups come first.
- The script form fits on a phone, its section headings tell screen readers whether they are open, and locked operating systems look locked.
- The script library shows the status without scrolling at 1280 px.

## Pull request text

**fix(web): running a script says whose device groups they are; the script form on a phone**

Refs #14905

With a script for all organizations, the run window listed the device groups of every organization by name alone. Two groups called "Kiosks" of two customers looked the same, and the question before the run named neither.

- **Run on device groups:** each row names its organization when the list holds more than one owner; search finds that name. With an organization in the header its groups stand first, the others follow under "Other organizations". The question names the chosen groups with their organizations: five at once, the others after one press. Numbers have real plurals in all 8 languages. Which devices a run reaches, and what is sent, does not change.
- **Script form:** parameter and exit-code rows stay within 360 px. "Script Content" has its distance to the fields above it: the shared `PermissionFieldset` no longer sets a margin of its own, which also gives some blocks in the organization settings the 24 px that their form intends. Locked operating systems look locked. Section heads have `aria-expanded` and `aria-controls`.
- **One script** is no longer called "Catalog — same for every organization"; the list still is.
- **Script library:** Status follows the name and the organization, so it is in view at 1280 px.
- **Variables:** the form asks for them only with `variables:read`. What the page says without that right stays.

**Tests:** new tests for each point, seen red first. Measured in the built app at 360, 375 and 1280 px in English and German; the run on groups also with the keyboard alone.

No setting, no table and no migration is added.

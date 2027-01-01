## State

Done. Branch `fix/keys-backup-and-connections`, cut from `origin/fix/shared-parts-joined-24`, two commits. No pull request opened.

| Point | Place | Result |
|---|---|---|
| S13 | `backup/VMRestoreWizard.tsx` steps, backups, modes | fixed now: `aria-current="step"`; backups and modes have `aria-pressed` in a named group |
| S13 | `backup/SnapshotBrowser.tsx` folders | fixed now: the arrow is "Subfolders of <folder>" with `aria-expanded`; the folder whose files are shown has `aria-current` |
| S13 | `c2c/C2CConnectionWizard.tsx` | fixed now: provider has `aria-pressed` in a named group; the steps are a list with `aria-current="step"`; the fold "Or use your own app registration" has `aria-expanded` |
| S13 | `shared/OverflowTabs.tsx`, menu "More" | fixed now: `aria-current="true"` on the open tab; the items stay `menuitem` |
| S15 | `backup/HypervDashboard.tsx`, empty page with several hosts | fixed now: `aria-label`, the key that the same list on the full page has |
| S15 | `backup/MssqlDashboard.tsx`, empty page with several hosts | fixed now: same way |
| S15 | `backup/BackupProfileEditor.tsx` | fixed now: SQL Server backup type has its label. The four add fields (paths, exclusions, databases, VMs) are in a group with the name of their list; the field itself is still named by its sample text (left: it is in a file of others, lines below) |
| S15 | `integrations/StripePaymentsIntegration.tsx` | fixed now: visible label "Stripe key" |
| S13, S15 | every other file that the findings name | left: not in "Yours" |

No point was fixed already, and none was wrong.

## Deviations

- Small places of the same kind in the same files, not in the list of proofs: the fold in the cloud backup wizard, the group name of its scope checkboxes, the number of a finished step (only a picture before), and the name of the choice "Availability" in the backup profile.
- The pattern for a control that saves was not applied. Neither finding names a saving control. In "Yours" these still use `disabled` while they work: Start in the VM wizard; Save in the backup profile; Save, Back and Grant Access in the cloud backup wizard; Save key, Refresh and Disconnect for Stripe; the hold and immutability buttons and Refresh in Snapshots; Run discovery for Hyper-V and SQL Server; "Ask the host again" for Hyper-V. See the decisions.
- Two older tests in `SnapshotBrowser.test.tsx` took the first button that matches `/Docs/`. That is now the named arrow, so they ask for the button "Docs" exactly. What they check is the same.
- The row with the Stripe field is aligned at the bottom (`items-end`, was `items-start`), so that the buttons beside it should stay level with the field under its new label. Not seen in a browser.

## Checks

- Web tests: 621 of 3530 test files ran, all passed (13147 tests passed, 1 todo). That is every test in `components/backup`, `components/c2c`, `components/integrations`, `components/shared`, `locales` and `lib/i18n`, the web tests found by a search for reading files from disk, and the tests named after a component that uses `OverflowTabs`.
- `npx astro check` in `apps/web`: 6992 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped.
- API, contract and integration tests: not run, nothing under `apps/api` changed.
- One reviewer read the first commit: no blocking finding. Four points were taken (scope group, number of a finished step, the Stripe row, two weak test lines). The second commit holds them and was not reviewed again.
- Nothing was looked at in a browser or with a real screen reader.

## Seen red

- 18 new tests in 8 files failed before the fix, each because a name, a group or a state was missing.
- 3 tests in `C2CConnectionWizard.test.tsx` failed before the second commit (2 new, 1 extended).
- After the first fix the two older `/Docs/` tests failed, as said under Deviations.

## To look at in a browser

1. /backup, Restore as VM, with at least two complete backups: with Tab and Enter go through the steps and choose a backup. The screen reader says "current step" and "pressed"; the focus stays on the button.
2. The same wizard, step Mode, with the two VM features previewed: the mode that the page chose itself is said as pressed.
3. /backup, Snapshots, a file backup with folders in folders: the arrow says "Subfolders of …, collapsed" or "expanded"; the folder whose files are shown is said as current.
4. /c2c with cloud backup previewed, new connection: provider, steps and, where one-click access is set up, the fold for an own app registration. A finished step still says its number.
5. /backup, Hyper-V and SQL Server, an organization with two protected Windows devices and nothing discovered yet: the list of devices has a name.
6. /backup, Profiles, new profile with SQL Server and Hyper-V switched on: backup type, availability and the four lists are named.
7. /integrations, Payments, without a key and with a key that Stripe refuses: the label stands above the field; with the refused key Refresh and Disconnect are level with the field. Look at it on a phone width too.
8. A device page on a narrow window: open a tab from "More", open "More" again. The open tab is said as current.

## Decisions for the owner

1. Should the buttons listed under Deviations move to `aria-disabled` with a guard? **Recommend yes, as a point of its own**: for Start in the VM wizard it touches the guard against a second restore and needs its own tests.
2. In the Snapshots table a press on a folder name replaces the table and the pressed button with it, so the focus is probably lost (read in the code, not tested). **Recommend** fixing it together with 1.
3. The name of the Hyper-V list is an instruction in some languages (German "Entdecken Sie den Hyper-V-Host"). It was there already and is now heard in one more place. **Recommend** new wording, like "Gerät für die Ermittlung" for SQL Server.

## Lines for files of others

`configurationPolicies/featureTabs/backupTabPrimitives.tsx`, `PathList`: a name for the field and for each bin.

```tsx
// props
  /** Accessible name of the field that adds to the list. */
  inputLabel?: string;
// on the <input>
  aria-label={inputLabel}
// on the bin of an item, in place of aria-label={i18n.t("common:actions.remove")}
  aria-label={`${i18n.t("common:actions.remove")}: ${item}`}
```

Then in `backup/BackupProfileEditor.tsx`, on each of the four `PathList`, `inputLabel` with the same text as the `label` of the `NamedList` around it, for example:

```tsx
  inputLabel={i18n.t("backup:profiles.pathsLabel")}
```

`configurationPolicies/featureTabs/BackupTab.tsx` uses the same `PathList` and can pass it too.

Documentation: nothing to change.

## Release note

Backup restore, snapshots, cloud backup connections and the "More" menu of tabs now tell a screen reader what is chosen, which step or tab is current and which folder is unfolded. Fields for Hyper-V, SQL Server, backup profiles and the Stripe key have a name.

## Pull request text

**fix(web): say what is chosen or open in backup, cloud backup and tabs**

Several choices were shown by colour or an arrow only, and some fields had only their sample text as a name.

- Restore as VM: the open step, the chosen backup and the chosen mode are exposed to assistive technology.
- Snapshots: the arrow of a folder has a name and says whether the folder is unfolded; the folder whose files are shown is marked.
- New cloud backup connection: provider, step, scopes and the fold for an own app registration say their state or name.
- Shared tabs: the open tab is marked inside the "More" menu.
- Hyper-V and SQL Server discovery, the backup profile editor and the Stripe key field have labels.

What is restored, the questions before it and all requests are unchanged. Two new texts, in all 8 languages.

Tests: real key presses, with a check of where the focus is afterwards, in the restore wizard, Snapshots, the cloud backup wizard and the tab menu; checks of the accessible name for the fields. 621 web test files, `astro check` and `pnpm pre-pr` pass. Not yet looked at in a browser.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGNUpTs6Z8rzRQsjd6

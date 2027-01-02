## State

Finished. Walked on `origin/fix/shared-parts-joined-36` at `aca5a18af0`; the stack was already up when version 38 was named, so the walk stayed on 36. No product code is changed; repairs marked "tried" ran in the live stack and were taken back.

## The lists

"Part open" means that a part of the step was not followed to its end. It is not counted as "hold". The last table says which part.

| List | Steps | Walked | Hold | Do not hold | Part open | Not possible here |
|---|---|---|---|---|---|---|
| backup-attention-list | 7 | 7 | 7 | 0 | 0 | 0 |
| backup-numbers-open-rows | 7 | 7 | 6 | 0 | 1 (step 6) | 0 |
| backup-page-keeps-the-tab | 6 | 6 | 6 | 0 | 0 | 0 |
| backup-pages-rest | 12 | 12 | 12 | 0 | 0 | 0 |
| backup-recovery-clear-ends | 9 | 9 | 9 | 0 | 0 | 0 |
| cis-sensitive-and-findings | 9 | 9 | 8 | 0 | 1 (step 1) | encryption in step 1 |
| insight-pages-rest | 12 | 12 | 12 | 0 | 0 | 0 |
| keys-backup-and-connections | 8 | 8 | 7 | 0 | 1 (step 6) | a real Stripe key, a screen reader |
| pam-and-dns-pages | 10 | 10 | 10 | 0 | 0 | 0 |
| security-overview-one-count | 8 | 8 | 8 | 0 | 0 | 0 |
| sensitive-data-lists | 6 | 6 | 4 | 1 (step 5) | 1 (step 4) | 0 |
| user-risk-keeps-the-judgement | 8 | 8 | 7 | 1 (step 2) | 0 | 0 |
| Together | 102 | 102 | 96 | 2 | 4 | |

Two private notes for the orchestrator: `apps/api/src/routes/pam.ts` and `apps/api/src/services/logSearch.ts`.

## Findings

Worst for a person's day first. Paths without a start are under `apps/web/src/components/`. Screenshot names are files on the machine that did the walk.

### Does not work

1. **A scan policy that has run once can never be deleted. (M)**
   - Where: Sensitive Data, Policies, Delete in the menu of a row.
   - What happens: the question appears, the person confirms, the answer is "Internal Server Error", and the policy stays.
   - Proof: `DELETE /sensitive-data/policies/:id` answers 500. The database refuses it: `sensitive_data_scans.policy_id` still points to the policy.
   - Files: `apps/api/src/routes/sensitiveData.ts:1411`.
   - Repair, tried and works (the policy went, its 60 scans stayed), before the delete: `await db.update(sensitiveDataScans).set({ policyId: null }).where(eq(sensitiveDataScans.policyId, id));`. The alternative is a migration with `ON DELETE SET NULL`. To decide first: a queued scan without a policy is not sent out (`jobs/sensitiveDataJobs.ts:448`). Add a test with a policy that has a scan.

2. **A signer group with a thumbprint cannot be read or saved. (M)**
   - Where: PAM, Signer Groups.
   - What happens: the list and the edit field read `[object Object]`. "Save" does nothing, and no message appears.
   - Proof: page error `s.trim is not a function`. The API accepts and stores such entries (`{subjectCn, thumbprint}`), the page knows only text. The group was made with SQL in the shape that the API stores. `pamb-s-list`, `pamb-s-edit`.
   - Files: `pam/PamSignerGroupsTab.tsx:161`, `:168`, `:250`, `:281`; `pam/types.ts:231`.
   - Repair for the list, tried and works: a `signerText` that gives the text, or name and thumbprint joined. The form is not repaired: it must keep the object of an entry that nobody changed, or saving would drop the thumbprint.

3. **User Risk: after Retry the three numbers stay "—". (S)**
   - What happens: the scores fail once, the person presses Retry, the list comes, and the tiles above stay a dash until Refresh.
   - Proof: after Retry "—", after Refresh "2". `x-tiles`.
   - Files: `security/UserRiskPage.tsx:657`.
   - Repair, tried and works: `onRetry={() => { void loadPolicy(); void loadBands(); void loadScores(); }}`.

4. **Enter in the code field of "Confirm this restore" does nothing. (S)**
   - What happens: the person types the six digits and presses Enter; nothing happens. The other second-factor question sends on Enter.
   - Files: `backup/useUnattestedRestoreStepUp.tsx:282`.
   - Repair, tried and works, on the input: `onKeyDown={(event) => { if (event.key === 'Enter' && code.length === 6) { event.preventDefault(); void confirm(); } }}`.

### Hides what a person needs

5. **CIS remediations on a phone: only Approve and Reject are in view. (M)**
   - What happens: at 360 and 390 px the fixed "Decision" column covers check, device, baseline and status. A person decides without seeing about what. At 1280 px the same column cuts the sentence that says why a request was not decided.
   - Proof: `cis-dark-rem`, `cis-w-rem-390`, `cis-6-after`.
   - Files: `cisHardening/CisRemediationsTab.tsx:251`, `cisHardening/CisListView.tsx:24`.
   - Repair, not tried: cards on a phone as the other lists have; or at least fix the column only from `sm` up, and put the reason on a line of its own.

6. **Event Logs at 1280 px: the time of Start and End cannot be read. (S)**
   - What happens: the year is cut and the hour is not visible at all. "Last 24 hours" is cut as well.
   - Proof: `ins-5`, `ins-de-logs`.
   - Files: `logs/LogSearch.tsx:486` (`lg:grid-cols-7`), `:531`, `:542`.
   - Repair, not tried: seven columns only from `xl` or `2xl` up, or two columns for each of the two fields.

7. **Time synchronization at 1280 px: Health and Findings are out of view. (M)**
   - What happens: Device, Organization and Site take the whole width. What the page is about starts to the right of it.
   - Proof: `ins-6`, `ins-de-time`.
   - Files: `devices/time/TimeDeviceList.tsx`.
   - Repair, not tried: Health and Findings directly behind the device, or a smaller width for the device.

8. **Sensitive Data, Findings at 1280 px: the device is hidden and the files look alike. (M)**
   - What happens: the device column lies under the fixed actions, and every path ends in "statement-…". On a phone the device name is cut to its first letters by "Online", "Connect" and the menu.
   - Proof: `cis-de-find`, `cis-dark-find`, `cis-dark-scans`.
   - Files: `sensitiveData/findingColumns.tsx`.
   - Repair, not tried: cut the path in the middle, so that the file name stays; put the device before the pattern.

9. **PAM Audit at 1280 px, all organizations: the status is out of view. (S)**
   - Proof: `pam-9`. Files: `pam/PamAuditTab.tsx:395-414`. Repair, not tried: status before the flow.

10. **An SLA with devices and a group hides the devices. (M)**
    - What happens: the form opens with "Device Groups" only. Nothing says that five devices are covered too. Changing the group drops them without a word.
    - Files: `backup/SLAConfigDialog.tsx:64-143`.
    - Repair, not tried: show both, or a sentence with the number of devices that saving removes.

11. **A recovery code that ran out still stands there as if it were good. (S)**
    - What happens: the notice "The code ran out" comes without a reload, as it should. Above it the large code stays, with "Enter this code when prompted" and "Write the code down".
    - Proof: `bmr-3` (the browser clock was moved by 16 minutes, and the end of the code was set with SQL).
    - Files: `backup/BareMetalRecoveryPanel.tsx:494`.
    - Repair, not tried: show that block only while the code is valid.

12. **The person in Recent activity can lead to a page where that person never stands. (S)**
    - What happens: a member of a customer is a link. It opens the list of the own team with "The linked user isn't in this list. They may have been removed …".
    - Proof: `x-user-u3`. Files: `dashboard/RecentActivity.tsx:159`, `remote/UserLink.tsx:15`.
    - Repair, not tried: a link only for a person of the own team; the name as text otherwise. The answer must say which of the two it is.

13. **The question before a release of protection does not say which snapshot. (S)**
    - What happens: it names "Backup 2027-01-01". Two snapshots of one day have the same name. The device page shows name and time.
    - Files: `backup/SnapshotBrowser.tsx:1085`. Repair, not tried: give the time to the sentence, as `named()` in `backup/RestorePointList.tsx` does.

### Looks wrong or reads wrong

14. **The tab strip runs out of its box in every language that is longer than English. (S)**
    - What happens: `/backup#sla` in German at 1280 px: the strip needs 1042 px and has 976. The last label is cut.
    - Cause: the widths are measured while the labels are still English, and the change of the labels does not measure again.
    - Files: `shared/OverflowTabs.tsx:131`.
    - Repair, tried and works (882 of 976 px): add the label to the key: `` `${t.id}:${t.label}:${t.count ?? 0}` ``.

15. **German words that say something else. (S)** All in `apps/web/src/locales/de-DE/`.
    - `security.json:2682` "Ausweis prüfen" (check an identity card) for "Check ID": "Prüfungs-ID".
    - `backup.json:1215` "Zielfernrohr" (rifle scope) for "Target scope": "Zielbereich".
    - `security.json:1121` "Top-Fahrer" (car drivers) for "Top drivers": "Wichtigste Ursachen".
    - `security.json:1100` "{{value}} Schlag" (a blow) for "impact": "{{value}} Auswirkung".
    - `security.json:1594` "Das erste Spiel entscheidet" (the first game) for "the first match decides": "Der erste Treffer entscheidet".
    - `security.json:1290` and `:1295` "Aktive Erhebungen" (surveys): "Aktive Rechteerhöhungen".
    - `security.json:569` "Schließen" (close) for "Dismiss" on a recommendation, while the filter says "Verworfen": "Verwerfen".
    - `devices.json:4459` "ein Benutzer" gives "Angefordert von ein Benutzer": "einem Benutzer".

16. **PAM shows English words in every language. (S)**
    - What happens: "Pending", "Approved", "Denied", "Auto-approve", "UAC intercept" and "by …" in the German page.
    - Proof: `pam-de-req`, `pam-de-audit`. Files: `pam/types.ts:311-340` (three fixed lists). Repair, not tried: keys in the language files.

17. **Two labels lie over each other in "Admin Account Audit", German, 1280 px. (S)** "Standardadministratoren" runs into "Kennwörter". `sec-de-ov`. Files: `security/SecurityDashboard.tsx:1278`. Repair, not tried: `min-w-0` and `break-words`, or one column.

18. **Device page, German, 1280 px: "Benutzer im Leerlauf" runs out of its card, and three labels beside it are cut. (S)** `keys-de-dev`. The label is `devices.json:2959`. Repair, not tried: fewer columns, or labels that wrap.

19. **Dark mode: the calendar sign in date fields is black on black. (S)** PAM Audit, Event Logs, Time synchronization. `pam-dark-audit`, `ins-dark-logs`, `ins-dark-time`. No `color-scheme` was found in the web styles. Repair, not tried: `color-scheme: dark` for the dark theme.

20. **Backup pages write dates in two ways. (M)** `1/1/2027, 8:27:32 PM` stands beside `Jan 1, 2027, 08:56:27 PM` on one page. On the device page some times say "UTC" and others are in the zone of the browser without saying so. Files: `backup/VerificationHistoryList.tsx:87`, `backup/UnusedRecoveryCode.tsx:70`, `backup/HypervDashboard.tsx`, `backup/RestoreSnapshotStep.tsx`, `backup/RecoveryBootstrapTab.tsx`. Repair: one helper for all.

21. **Backup job details: "12000" in place of "12,000", and "0" when no number was reported. (S)** `backup/BackupJobList.tsx:702`, `:876`. Hyper-V likewise: "8192 MB".

22. **"Attention Needed": the sign shrinks to a dot beside a title that wraps. (S)** `att-1-box`. Files: `backup/AttentionEntry.tsx:60`. Repair, tried and works: `'h-4 w-4 shrink-0'`.

23. **Recovery Bootstrap. (S)** "Load" stands above its field; "Create token" breaks into two lines at 1280 px; sentences for developers are on the page: "Authentication preview only, no completion call from this UI", and for Hyper-V "Migration completion controls are hidden until the backend supports them end to end". Files: `backup/RecoveryBootstrapTab.tsx`, `backup/InstantBootStatus.tsx`, language files. A question: the text says that bare-metal recovery is for a Linux computer, yet Windows snapshots stand in its list.

24. **"See all alerts": the first focus is on "Rows per page" at the bottom. (S)** The list is still loading when the window opens. `att-1-dialog`. Files: `shared/Dialog.tsx:293`. Repair, not tried: focus the heading or the window when the body is still loading.

25. **`/fleet`: "Findings" and "Fleet Findings" with almost the same sentence and two Refresh buttons. (S)** `cis-9`. Files: `fleet/FindingsFeed.tsx` and the page around it.

26. **Integrations, Payments: the button says "View Accounting documentation", and a space stands before the full stop behind "Stripe dashboard". (S)** `keys-7-refused-1280`. Files: `integrations/IntegrationsPage.tsx:704`, `integrations/StripePaymentsIntegration.tsx`.

27. **User Risk switched off on the server: the first line says "for this organization", the second "for every organization". (S)** `z-flag`. Files: `security/UserRiskPage.tsx:636`.

28. **Small ones. (S)** The search field of the CIS remediations cuts its own hint ("device or base"). The editor of a backup profile is a page, but its question says "Closing the window discards it".

Seen once per sign-in, no finding for a person: in German the first page after sign-in reports a hydration error, since the server does not know the language yet. The second page is clean.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A. Delete a scan policy | 1 | `apps/api/src/routes/sensitiveData.ts`, perhaps one migration |
| B. PAM | 2, 9, 16 | `pam/*`; its new language keys go through package F |
| C. User Risk | 3, 27 | `security/UserRiskPage.tsx` |
| D. Backup pages | 4, 10, 11, 13, 20, 21, 22, 23, and the question of the profile editor in 28 | `backup/*` |
| E. Lists that hide their main column | 5, 7, 8, and the search field in 28 | `cisHardening/*`, `devices/time/*`, `sensitiveData/*` |
| F. Language files | 15, and the texts of B, C, D, I | `locales/*`; only this package writes there, after the others |
| G. Shared parts | 14, 19, 24 | `shared/OverflowTabs.tsx`, `shared/Dialog.tsx`, the global style |
| H. Overview and device labels | 12, 17, 18 | `dashboard/RecentActivity.tsx`, `remote/UserLink.tsx`, `security/SecurityDashboard.tsx`, the device overview |
| I. Logs, fleet, integrations | 6, 25, 26 | `logs/LogSearch.tsx`, `fleet/*`, `integrations/*` |

## Single steps

"Made up" means that the answer of the API was given by the browser script.

**backup-attention-list**: 1 holds. 2 holds. 3 holds. 4 holds (made up). 5 holds; the window covers the switcher, so the switch was made by script while the window was open. 6 holds. 7 holds for the focus and the name; no screen reader was used.

**backup-numbers-open-rows**: 1 holds. 2 holds. 3 holds. 4 holds. 5 holds. 6 part open: the German texts are right, but "Run backup now" on a device that goes offline meanwhile was not followed; only "Run all" with an offline device was. 7 holds.

**backup-page-keeps-the-tab**: 1 holds. 2 holds. 3 holds. 4 holds. 5 holds in the newer form: the link opens the window of all alerts and the other filter stays. 6 holds.

**backup-pages-rest**: 1 holds. 2 holds. 3 holds. 4 holds (see finding 13). 5 holds. 6 holds. 7 holds. 8 holds. 9 holds. 10 holds. 11 holds. 12 holds for sideways movement at all three widths; the open forms were not measured.

**backup-recovery-clear-ends**: 1 holds. 2 holds. 3 holds (see finding 11). 4 holds. 5 holds. 6 holds. 7 holds. 8 holds. 9 holds.

**cis-sensitive-and-findings**: 1 part open: encryption answers 500 because this stack has no key ring; the same step with quarantine holds. 2 holds. 3 holds. 4 holds. 5 holds. 6 holds, the reason stands in the row (see finding 5); the other person's decision was made with SQL. 7 holds. 8 holds. 9 holds.

**insight-pages-rest**: 1 holds (see finding 12). 2 holds. 3 holds. 4 holds (made up). 5 holds for the names and the last column of the CSV; see the private note. 6 holds. 7 holds. 8 holds. 9 holds. 10 holds in German. 11 holds in German (made up). 12 holds.

**keys-backup-and-connections**: 1 and 2 hold for the roles and states that a screen reader reads. 3 holds. 4 holds; the fold for an own registration with a made-up answer. 5 holds (made up). 6 part open: backup type, availability and the lists of SQL Server and Hyper-V have names; the two lists of files were not opened. 7 holds without a key; the refused key was made up. 8 holds.

**pam-and-dns-pages**: 1 holds for the column; see the private note. 2 holds. 3 holds, with a person who lacks the right that the page asks for. 4 holds. 5 holds. 6 holds (made up). 7 holds. 8 holds. 9 holds; one Back leads to the list before the date was set. 10 holds.

**security-overview-one-count**: 1 holds, with eleven devices of which two never reported. 2 holds for every number of the four cards. 3 holds. 4 holds. 5 holds. 6 holds (slow and blocked answers made up). 7 holds in English, German and French. 8 holds.

**sensitive-data-lists**: 1 holds. 2 holds for what is seen; the text for screen readers keeps the old sentence until the answer comes. 3 holds. 4 part open: page, Back and reload are kept; the note about the limit was not seen, since 60 scans do not reach it. 5 does not hold: sorting, the switch and the question are right, deleting fails (finding 1). 6 holds.

**user-risk-keeps-the-judgement**: 1 holds. 2 does not hold: the title and the 403 are right, Retry leaves the numbers empty (finding 3, made up). 3 holds (made up; the server was not restarted with the setting). 4 holds. 5 holds. 6 holds. 7 holds. 8 holds.

Each list was also opened in dark at 360 x 740 and in German at 1280.

## Not reached

- Encryption of a finding, a real Stripe key, real Microsoft consent, real agents, a real screen reader.
- The parts named "part open" above.
- The repairs marked "not tried", and no tests were written for any repair.

## How the stack came up

The documents did not fit in these places:

- The Docker daemon had to be started by hand.
- The image builds need the certificates of the proxy. Own base images for Node and Go with the certificates were passed with `--build-context`, and the images were built beforehand with `--network host` and the proxy arguments.
- Then `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`, without `--rebuild`.
- `docs/agents/local-stacks.md` asks for a root `.env`, but a list of variables that works stands only in the CI file (the `portal-dev-e2e` part). The preview pages also need `BREEZE_PREVIEW_FEATURES=c2c_backup,backup_client_encryption,backup_vm_restore_new,backup_instant_boot`.
- A device counts as offline after a few minutes without an agent, so a small loop kept the seeded ones online.

| Point | Result | In one sentence |
|---|---|---|
| O1 | fixed now | An Entra group without its object ID is refused and the form says what is missing; a stored one is marked as without effect and stays as it is; the tenant hint says what the agent does. |
| O2 | fixed now | Disk projected to fill and time synchronization have an override field with the limits of the API; the recommendation names every monitor that its button attaches. |
| B1 | fixed now | The Backup tab warns, with both times, as soon as the scheduled time is outside the backup window; saving stays possible. |
| B2 | fixed now, one rest left | The button, the messages and the documentation say **Test connection** and **Local Path**, in 8 languages. Left: after a test the button shows only the result (`BackupDestinationSection.tsx` is not in "Yours"; lines below). |
| D1 | adding: fixed now. Changing: left | The form for a new integration has the sync interval. An existing one cannot be changed: `PATCH /dns-security/integrations/:id` has a strict schema without `syncInterval`, and `apps/api` is not to be touched. Lines below. |
| U1 | fixed now | The list, the menu, the tiles and the colours start at the organization's own medium threshold, the page says so, and a person can choose 0 to 100. |

Branch: `fix/policy-tabs-say-what-works`, 5 commits on `origin/fix/shared-parts-joined-28`. No pull request.

## Proof in the code

- **O1**: the server delivers by `groupId` only (`apps/api/src/routes/agents/helpers.ts`, the two places that build the OneDrive libraries); `onedriveLibraryMappingSchema` accepts a name alone. Agent `applyBaseConfig` (`onedrivehelper_windows.go`): an empty tenant takes that of the first delivered library, and only enabled ones are delivered; without one, Known Folder Move is skipped.
- **O2**: `overridableKeys` is `withinDays` (1 to 365, 30) for `disk_runway` and `consecutiveSnapshots` (1 to 10, 2) for `time_sync`. `builtInMonitors.ts` has 16 monitors, the text named 4 kinds.
- **B1**: `isScheduledTimeWithinWindow` (`apps/api/src/routes/backup/helpers.ts`) returns no occurrence at all for a time outside. There is no shared function, so the rule is written once in the web app (`backupScheduleWindow.ts`).
- **B2**: button "Test", messages and documentation "Test connection"; label "Backup Path", documentation "Local Path".
- **D1**: `syncInterval` is an integer, 5 to 1440, default 15 for every provider (`DNS_SYNC_INTERVAL_MINUTES`). The documentation said that the default varies by provider; corrected.
- **U1**: `GET /user-risk/policy` sends normalized `thresholds` (`medium` ≤ `high` ≤ `critical`). It answers for one organization only.

## Deviations

1. **O2**: other kinds have overridable keys without a field too (offline, service, process, event log, hardware health, certificate expiry, antivirus, backup, container image, network check, script, software version). The brief names two; see decision 3.
2. **B1**: a time that is not filled in yet gives no warning; the API refuses a schedule without one.
3. **B1**: the labels of the time fields were wrong words in some languages ("Temps", "Fin des temps" in French, "Tiempo" in Spanish, "Zaman" in Turkish). They are now tied to their fields, so a screen reader reads them out: corrected.
4. **B2**: the second button, "Retest config", is now "Test connection now". The storage hint on failed backups names the button too.
5. **B2**: `humanizedKeyBaseline.json` lost three entries; its own test demands that when such a text changes. `BackupFailureCategoryBadge.test.tsx` has the new wording.
6. **D1**: the hint does not promise the exact interval: the job looks only every 15 minutes. It also says that the interval cannot be changed later; that sentence goes when the API can.
7. **U1**: with all organizations in view each can have its own thresholds and the API answers for one only. The defaults (50, 70, 85) are used, and the page says so.
8. **U1**: for one organization the list waits for the thresholds, so that it is not read twice. A failed read uses the defaults and says so; Refresh asks again. A read that hangs holds the page in its loading state.
9. **U1**: levels that begin at the same score are one tile, so an organization can have fewer than three.
10. **U1 documentation**: the table said that Medium begins at 40. The code says 50; corrected.

## Checks

| Check | Result |
|---|---|
| Web tests: folders `configurationPolicies`, `dnsSecurity`, `security`, `backup`, `lib/i18n`, `lib/__tests__`, `locales`, and every web test that reads source from disk | 529 of 529 files, 11868 of 11869 tests passed, 1 is marked todo; run on the last commit |
| `npx astro check` in `apps/web` | 7021 files, 0 errors, 0 warnings, 513 hints. It ran before the last commit, which changes texts and a test only; `pnpm pre-pr` ran the web type check after it. |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: nothing under `apps/api` or `packages` changed |
| The other web tests (about 3000 files) | not run |
| In a browser | nothing; see the list below |
| Review | one reviewer, 8 findings. 5 fixed (the DNS hint claimed too much, the Medium row in the documentation, the labels in French and Spanish, "again" on a button never pressed, old words in the storage page). 3 are recorded here: lines A and C, deviation 8. |

## Seen red

| Point | Before the change |
|---|---|
| O1 | 7 of 20 failed: Save was possible with a name alone, no mark, old hint |
| O2 | 11 of 61 failed: no field with these labels; the names were missing in the recommendation |
| B1 | 2 failed in the tab (no label on the field, no warning); the test of the rule had no file to import |
| B2 | 8 of 8 failed, one for each language |
| D1 | 5 failed: no such field. A sixth test failed only as a consequence and passed unchanged afterwards |
| U1 | 10 failed: always from 50, no policy read, no sentence |

## To look at in a browser

1. **OneDrive Helper**, new library, Entra group, only a name: Save is off and the sentence stands at Group ID. Enter a valid ID: Save is on.
2. **OneDrive Helper**, a policy with a stored Entra library without an ID (create it through the API): it is marked without effect, and opening the page leaves Save without changes.
3. **Monitors**, a policy with a "Disk projected to fill" and a time synchronization monitor attached: type a number, empty the field, save, reload. Type 999 and leave the field: it goes to the limit and says so.
4. **Monitors**, a policy without monitors: the recommendation with 16 names, also at 375 px width.
5. **Backup**, time 03:00 and window 22:00 to 02:00: the warning at the time and in the open advanced part, at 375 px, in dark mode, and with a screen reader while the time changes.
6. **Backup**, an S3 destination with an unchecked object lock and provider immutability chosen: both buttons, in German and French (longest texts).
7. **DNS Security**, Add integration: 4, 7.5 and 1441 in the sync interval are refused by the browser's own message; 60 is saved.
8. **User Risk**, an organization whose policy has medium 30 (set it through the API) and users with scores of 30 to 49: list, tiles, menu and sentence. Then all organizations, then another organization.
9. **User Risk**, with `GET /user-risk/policy` blocked in the developer tools: the page says that the threshold could not be read. Unblock, Refresh.

## Decisions for the owner

1. **Let the sync interval of an existing DNS integration be changed?** Recommended: yes, with lines B.
2. **The DNS sync seems to run later than its interval.** `processSyncAll` asks every 15 minutes whether 15 minutes have passed since `lastSync`, and `lastSync` is set a moment after that question. Read in the code, not observed: the default of 15 would then mean about every 30 minutes. Recommended: compare the real times of one integration, then line D.
3. **Fields for the overridable keys of the other monitor kinds?** Recommended: as a feature of its own, drawn from one list of keys that API and web share, not one more special case here.
4. **A page for the thresholds of user risk?** Only the API can set them. Recommended: yes, later; the User Risk page could then link to it.

## Lines for files of others

**A. `apps/api/src/routes/userRisk.ts`, `GET /policy`**: it inserts a default row for an organization that has none, and the User Risk page now calls it. The comment at `readUserRiskPolicy` says that a GET must never do that. Replace, and import `readUserRiskPolicy`:

```ts
  const policy = await readUserRiskPolicy(resolved.orgId);
```

**B. Sync interval of an existing DNS integration**

`apps/api/src/routes/dnsSecurity.ts`, in `updateIntegrationSchema`:

```ts
  // null clears the override, so the default (15 minutes) applies.
  syncInterval: z.number().int().min(5).max(1440).nullable().optional(),
```

In its `.refine`, add `|| body.syncInterval !== undefined` and the name to the message. In the handler, after `retentionDays`:

```ts
    if (body.syncInterval !== undefined) {
      if (body.syncInterval === null) delete config.syncInterval;
      else config.syncInterval = body.syncInterval;
      details.syncInterval = { from: previous.syncInterval ?? null, to: body.syncInterval };
    }
```

`apps/web/src/components/dnsSecurity/DnsSecurityIntegrationsTab.tsx`: add `syncInterval?: number;` to the `config` type, and beside `retentionDays` for the window:

```tsx
            syncInterval: retentionTarget.config?.syncInterval ?? null,
```

`apps/web/src/components/dnsSecurity/EditDnsRetentionModal.tsx`: `syncInterval: number | null` in the `integration` prop, a state as for `value`, the state in `entered`, the same check as for `retentionDays` with 5 and 1440, and in the body:

```ts
            ...(syncInterval !== integration.syncInterval ? { syncInterval } : {}),
```

Then take the last sentence out of `dnsSecurityAddDnsIntegrationModal.fields.syncIntervalHint` (8 languages) and the last paragraph out of "Sync Interval" in `dns-security.mdx`.

**C. `apps/web/src/components/configurationPolicies/featureTabs/BackupDestinationSection.tsx`**, the test button of a destination: after a test its only text is "Connected", "Failed" or "Not tested here", so nobody finds **Test connection** to test again. On the `<button>`, when `testStatus` is not `idle` or `testing`:

```tsx
              title={i18n.t("policies:configurationPolicies.featureTabs.backupTab.test")}
              aria-label={`${i18n.t("policies:configurationPolicies.featureTabs.backupTab.test")}: ${statusText}`}
```

`statusText` is the text that the button shows now. Better for everybody: the result beside the button, and the button always **Test connection**.

**D. `apps/api/src/jobs/dnsSyncJob.ts`, `processSyncAll`**, if decision 2 is confirmed:

```ts
    // lastSync is set a little after the tick that queued the sync.
    return elapsedMs >= intervalMinutes * 60 * 1000 - 60_000;
```

Documentation of others: none.

## Release note

- **OneDrive Helper**: a library for an Entra group now needs the group's object ID. A library saved earlier with only a name is marked as without effect; enter the ID to make it work.
- **Monitors**: a policy can override the days of "Disk projected to fill" and the consecutive snapshots of a time synchronization monitor.
- **Backup**: the policy warns when the scheduled time is outside the backup window. Such a policy starts no scheduled backup.
- **DNS Security**: the sync interval can be set when an integration is added.
- **User Risk**: the list starts at the organization's own medium threshold and can show every score.

## Pull request text

fix(web): policy tabs offer only what works, and say what does not

## Summary

- OneDrive Helper refuses an Entra group without its object ID; a stored one is marked as without effect.
- The Monitors tab overrides the days of disk runway and the snapshots of time synchronization, and names the monitors its button attaches.
- The Backup tab warns when the scheduled time is outside the backup window. The connection test and the local path have one name each.
- A new DNS integration can have a sync interval. The User Risk list starts at the organization's own threshold.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** four policy tabs, the form for a DNS integration and the User Risk page. No API, migration or agent change.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 529 of 529 web test files in the changed folders and all tests that read source from disk; `astro check` without errors; `pnpm pre-pr` 71 of 71
- [x] Added new tests, each seen red first
- [ ] Manual testing: not done; the steps are in the handoff

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: changes existing policy tabs, one dialog and one list page. Shared parts used: `NumberInput`, `FilterSelect`, `SecurityStatCard`, `StateRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbus3oebGvr2aZRfvM6Q

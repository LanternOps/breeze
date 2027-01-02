# Handoff: time zones with the names of today

Branch `fix/time-zones-with-todays-names`, from `origin/fix/shared-parts-joined-35` (`6b4686c8a3`). No pull request was opened.

| Point | Result | Where |
|---|---|---|
| 1. The database does not know some names that browsers send | fixed now | `76be8ba530`, `4f828f3d01`: `packages/shared/src/utils/timezone.ts` |
| 2. The list to choose from shows the old names | fixed now | `a1a6698f90`: the same file and `W/shared/TimezoneSelect.tsx` |

**Read before the merge:** three comparisons in files of others see a stored `Asia/Calcutta` and the new `Asia/Kolkata` as two zones. Lines A1 to A3 below should go in together with this branch. Without A1, saving a stored AI schedule can run its last occurrence a second time.

## What changed

- `CURRENT_ZONE_NAMES` has the 18 names. I ran the whole list of JavaScript (418 names, Node 22) against `pgvector/pgvector:pg16`: it refuses exactly these 18 and no other.
- `canonicalizeTimezone` translates them in any letter case. `normalizeTimezone` and `resolveEffectiveTimezone` go through it, so the customer portal gives SQL the name of today, also when the organization's own zone is the old one.
- `listIanaTimezones` has each renamed zone once, in its place in the order. `TimezoneSelect` finds it by the old name too and shows a stored old name as the new one, selected.
- `L/lib/defaultTimezone.ts` and `A/services/portal/timezone.ts` needed no change of their own: they call these functions. Their tests have new cases.
- No new text, so no language file changed. No migration.

## Deviations

1. A third commit, `4f828f3d01`, beside one commit for each point. The review found that an older browser may know `Europe/Kiev` and not yet `Europe/Kyiv`. There the old name stays, because the new one would throw.
2. `normalizeTimezone` and `resolveEffectiveTimezone` translate too. The brief names only `canonicalizeTimezone`, but the organization's zone reaches the portal's SQL through `resolveEffectiveTimezone` alone.
3. Choosing the zone that is already shown reports the new name to the form. A form that holds `Asia/Calcutta` then counts as changed, and saving stores `Asia/Kolkata`. Opening and closing the list, or a click outside, changes nothing.

## Every caller, and what changes for it

`canonicalizeTimezone`

| Caller | Change |
|---|---|
| `A/services/portal/timezone.ts` | portal, report and approval zones come out with the name of today |
| `A/services/reportScheduleZone.ts` | the report list shows the name of today; the null check is as before |
| `A/services/businessReports/period.ts` | the zone printed on a report is the name of today; the periods are the same |
| `A/services/featureConfigResolver.ts` (`partnerTimezoneFrom`) | a partner zone from the column is the name of today; from the settings key it is raw here and translated by `resolveEffectiveTimezone` after it |
| `A/jobs/patchSchedulerWorker.ts` | devices with the old and the new name now share one patch job; see A2 |
| `A/services/oemUpdates/candidates.ts` | name of today on both sides of its keys |
| `A/services/aiAgents/scheduleService.ts` | create and update store the name of today; see A1 and A3 |
| `packages/shared/src/validators/aiAgentSchedules.ts`, `validators/index.ts` (maintenance window) | a save stores the name of today |
| `A/routes/orgs.ts` (two places) | `partners.timezone` is stored with the name of today. `PATCH /partners/me` leaves the settings key as sent, see B4 |
| `A/routes/auth/schemas.ts` | a sign-up from such a browser stores the name of today |
| `L/lib/defaultTimezone.ts`, `W/flows/editor/useFlowPrefillEntry.ts` | a new schedule starts with the name of today |

`normalizeTimezone` of `@breeze/shared`: `A/routes/discovery.ts` (next run, same instant) and `A/services/partnerCalendarDay.ts` (same day). `A/services/zonedTime.ts` has its own function with this name. It does not translate and only feeds JavaScript, so nothing changes.

`resolveEffectiveTimezone`: `featureConfigResolver.ts`, `patchSchedulerWorker.ts`, `oemUpdates/candidates.ts`, `portal/timezone.ts`. Each now gets the name of today.

`listIanaTimezones`: `TimezoneSelect.tsx` (done) and `W/settings/AiAgentSchedulesSection.tsx` (see B3).

`isValidIanaTimezone` is unchanged and accepts both names. Nothing changes for `securityScanJobs.ts`, `partnerApi/provisioning.ts`, `configPolicyAutomationTriggers.ts`, `flowValidator.ts`, `convertAutomation.ts`, `orgImport/schemas.ts`, `scheduleTimeZone.ts`, `timeSuggestionService.ts`, `businessTime.ts`, `validators/businessCalendars.ts`, `AutomationForm.tsx`, `DeviceLogsTab.tsx`. Those that save store the name as sent.

**Stored zones in SQL:** only `patchReadModel.ts` and `serviceReadModel.ts` of the portal do this, and both get their zone from `resolveOrgTimezone`. I found no stored zone that reaches SQL without the function. The other `AT TIME ZONE` uses are `'UTC'` or the zone of the database session.

The Windows names (`windowsZones.json`) hold both names of all 18 zones with the same Windows zone.

## Checks

| Check | Result |
|---|---|
| `packages/shared`, the whole suite, on the final code | 437 of 437 files, 10,360 tests, 1 skipped |
| Web: every test that reads the source from disk (220 files), every test about time zones (219), and the folders `W/shared`, `L/lib`, `L/hooks` | 830 of 830 files, 15,367 tests. Run before the third commit; 19 of 19 time zone files (409 tests) ran again after it |
| API unit: every test that touches a caller or the services behind it | 434 of 434 files, 16,478 tests. Run before the third commit |
| API integration: portal, patch and security scan schedules, business calendars, reports, time suggestions, AI schedules, registration, the new file | 36 of 36 files on PostgreSQL 16, on the final code (35 in one run, one in a second run, see the next line) |
| `registerPartnerMfaPolicy.integration.test.ts` | red in the first run, also with the old code: the shell of this session sets `ANTHROPIC_BASE_URL`, which the config check refuses. Green without that variable |
| `npx astro check` in `apps/web` | 7,099 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 73 passed, 0 failed, 0 skipped (ESLint, the script contracts, type checks of API with its tests, web, portal, viewer, docs and shared) |

Not run: the contract suites for RLS, cascade and export (no table, column or query changed), the full API and web suites, PostgreSQL 17 and 18, and a browser.

By mistake, a second `pre-pr` ran beside `astro check` for a short time. It ended early, and its result is not used here.

### Seen red

- Unit, the 18 names: `expected 'Asia/Calcutta' to be 'Asia/Kolkata'`, 18 of 18 cases.
- Integration, against the code before: `time zone "Asia/Calcutta" not recognized` in the patch read, and the two name checks listed all 18 names.
- The service read uses the zone only when there is a delivery, so the test has one. With `Asia/Calcutta` given directly, that read failed with the same message. This control is not in the test, because other PostgreSQL images may still know the old names.
- The list: `expected [ 'UTC', 'Africa/Abidjan', … ] to not include 'Africa/Asmera'`, and a list that held both names.
- `TimezoneSelect`: 4 cases (shown as the new name, found by three searches).
- The older runtime: `expected 'Europe/Kyiv' to be 'Europe/Kiev'`.

## To look at in a browser

1. Partner settings, regional tab, a partner without a zone: open the time zone list and type `calcutta`. One row, `Asia/Kolkata`. Enter takes it. Save and reload: it stays.
2. The same list without a search: `Asia/Kolkata` stands between `Asia/Khandyga` and `Asia/Krasnoyarsk`, and there is no `Asia/Calcutta`.
3. A site whose stored `timezone` is `Asia/Calcutta` (set it in the database): the site form shows `Asia/Kolkata` with its offset and no warning. Open the list: the cursor is on that row. Escape: the form does not count as changed.
4. The same with the keyboard only and a screen reader: the button reads "Timezone: Asia/Kolkata", and the arrows move from that row.
5. The same at a width of 375 px: `America/Argentina/Buenos_Aires` is cut with an ellipsis and its offset stays visible.
6. Customer portal, a partner with the stored zone `Asia/Calcutta`, an organization with the service page switched on and one delivered item: the dashboard shows the patch tile and the service tile.

## Decisions for the owner

1. **Other old aliases.** `isValidIanaTimezone` also accepts names that JavaScript does not list, such as `US/Mountain`. The same image refuses that one, so a zone set through the API as `US/Mountain` still breaks the portal. The web never offers such a name. *Recommendation:* extend `CURRENT_ZONE_NAMES` with the `backward` links of the IANA data in a change of its own.
2. **Stored old names stay** until somebody saves. *Recommendation:* leave them, every read translates.

## Lines for files of others

### A. Together with this branch

**A1. `A/services/aiAgents/scheduleService.ts`, about line 733.** The web sends the zone with every save, and the key of an occurrence ends in the zone (`sweepOccurrence.ts:86`). A baseline stored as `Asia/Calcutta` becomes `Asia/Kolkata` on a save of something else, and the next tick finds the last occurrence of the past 24 hours under a new key and runs it again. Keep the stored name when it is the same zone:

```ts
    if (input.timezone !== undefined) {
      const zone = canonicalTimezoneOrThrow(input.timezone);
      if (zone !== canonicalizeTimezone(existing.timezone)) patch.timezone = zone;
    }
```

The `else if` after it stays as it is.

**A2. `A/jobs/patchSchedulerWorker.ts`, about line 584.** An occurrence that the version before created under the old name, and that is read again right after the update, gets a second job:

```ts
      canonicalizeTimezone(targets.resolvedTimezone) === timezone
```

`timezone` is already the name of today there. The unique index compares the text, so two processes of different versions at the same minute are not covered.

**A3. `A/services/aiAgents/scheduleService.ts`, about line 683.** For an armed schedule, the same zone under its old name is refused as a change of the zone:

```ts
    if (timezone !== null && timezone !== (canonicalizeTimezone(locked.timezone) ?? locked.timezone)) refuseArmedWidening('timezone');
```

### B. Can follow

**B1. `A/services/businessCalendars/service.ts:122`. Fails today, also without this branch.** `resolvedOptions().timeZone` turns `Asia/Kolkata` back into `Asia/Calcutta`, and the trigger of the table refuses that name. Business hours cannot be saved for any of the 18 zones:

```ts
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone;
  return canonicalizeTimezone(zone) ?? zone;
```

**B2. `W/devices/DeviceLogsTab.tsx:230-231`.** A browser in India says "other zone" for a device in `Asia/Kolkata`. With `browserTimezone as readBrowserTimezone` from `@/lib/defaultTimezone` and `canonicalizeTimezone` from `@breeze/shared`:

```ts
  const browserTimezone = readBrowserTimezone();
  const effectiveTimezone = canonicalizeTimezone(timezone) ?? browserTimezone;
```

**B3. `W/settings/AiAgentSchedulesSection.tsx:539`.** A stored old name stands beside the new one in this list:

```ts
      timezone: canonicalizeTimezone(schedule.timezone) ?? schedule.timezone,
```

**B4. Saves that keep the old name.** Not needed for the reads. In `A/routes/orgs.ts` (lines 425, 431, 755), `A/routes/partnerApi/provisioning.ts:154`, `A/services/orgImport/schemas.ts:34` and `packages/shared/src/validators/businessCalendars.ts:22`, after the `.refine(isValidIanaTimezone, …)`:

```ts
.transform((zone) => canonicalizeTimezone(zone) ?? zone)
```

**B5. `W/setup/RegionalSetupStep.tsx:93-99`.** The setup step sends the raw name of the browser. Replace `detectTimezone` with `browserTimezone` from `@/lib/defaultTimezone`.

**B6. Comparisons of two stored triggers:** `A/services/configPolicyAutomationTriggers.ts:144`, `A/services/configPolicyAutomationTriggerReads.ts:95`, `A/services/flows/triggerIds.ts:35`, and `W/settings/BusinessHoursForm.tsx:60`. Both sides are raw, so they differ only after somebody chooses the zone again. Then the trigger counts as a new one. For `configPolicyAutomationTriggers.ts:144`, and in the same way for the others:

```ts
return a.cron === b.cron && (canonicalizeTimezone(a.timezone) ?? a.timezone) === (canonicalizeTimezone(b.timezone) ?? b.timezone);
```

**Documentation:** no page names one of the 18 zones, so no line has to change.

## Release note

Time zones that were renamed, such as Asia/Calcutta (now Asia/Kolkata) or Europe/Kiev (now Europe/Kyiv), work everywhere. The customer portal no longer fails for a company in such a zone, and the time zone list shows the name of today. The old name still finds it.

## Pull request text

fix(timezone): time zones are read and shown under the name that is valid today

```markdown
## Summary

- A browser in India reports `Asia/Calcutta`. JavaScript knows that name and PostgreSQL does not, so the customer portal failed for such a company. `canonicalizeTimezone` now translates the 18 renamed zones, in any letter case. A value that was stored before is right too, without a migration.
- The time zone list shows each renamed zone once, under its name of today. A search for the old name still finds it.
- An integration test runs the whole list of JavaScript against the database and names the next zone it does not know.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** every stored time zone of the 18 renamed zones

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests

UI: no new page, table, overlay, tab strip, search box or formatter. The change is in the shared `TimezoneSelect`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCcaXX4XuBjDygHrGA
```

## Round 2

This part replaces "Release note" and "Pull request text" above, and lines A1, A2, A3, B1, B2, B3 and B5 are done. B4 and B6 are left out, as decided.

| Point | Result | Commit and file |
|---|---|---|
| 1. A1: the same zone under today's name keeps the stored name | fixed now | `0974fabed6`, `A/services/aiAgents/scheduleService.ts` |
| 2. A3: the same zone is no change of an armed schedule | fixed now | `0974fabed6`, the same file |
| 3. A2: no second patch job for an occurrence under the old name | fixed now | `877505e16f`, `A/jobs/patchSchedulerWorker.ts` |
| 4. B1: business hours can be saved for each of the 18 zones | fixed now | `e7224ba160`, `A/services/businessCalendars/service.ts` |
| 5. B3: the list of an AI schedule shows the zone once | fixed now | `66206c934a`, `W/settings/AiAgentSchedulesSection.tsx` |
| 6. B5: the setup step takes the browser's zone through `browserTimezone` | fixed now | `03a4eef8f0`, `W/setup/RegionalSetupStep.tsx` |
| 7. B2: the event log does not call the old name another zone | fixed now | `56bc0224e8`, `W/devices/DeviceLogsTab.tsx`; the import of `isValidIanaTimezone` is gone |

Points 1 and 2 share one commit, because they are the same file and the same rule.

### What stays as it is

- A2 covers a scan that comes after the old job was stored. Two processes of different versions that insert in the same minute are not covered: the unique index compares the text.
- A schedule stored as `Asia/Calcutta` keeps that name (point 1), so its row in the list of schedules still shows it. Only the editor shows `Asia/Kolkata`.
- In the setup step only the browser's zone is translated. A partner zone that is stored under the old name is sent back as stored.
- The commits of this round have no link to a session. The three commits of round 1 have one; I did not rewrite pushed history.

### Seen red

- A1: `expected { timezone: 'Asia/Kolkata', … } to not have property "timezone"`.
- A3: `armed_widening_refused` for a schedule stored as `Asia/Calcutta`.
- A2: a second job was created (`expected 1 to be +0`). A job of another zone still does not count, which is the control.
- B1: 18 unit cases, and in the real database all 36 names (18 old, 18 new) were refused with `Invalid IANA time zone`.
- B3: the editor had `Asia/Calcutta` selected. B5: `{ timezone: 'Asia/Calcutta' }` was sent. B2: the note about the other zone was shown, in both directions.

### Checks

| Check | Result |
|---|---|
| Web: `W/settings`, `W/setup`, `W/devices`, and the time zone tests of `W/shared` and `L/hooks` | 781 of 781 files, 13,761 tests |
| API unit: `A/jobs`, `A/services/aiAgents`, `A/services/businessCalendars` | 568 of 569 files, 11,985 tests; 1 file (5 tests) skips itself |
| API: the database tests inside `A/jobs`, and `contractRenewal` | 18 of 18 files, 128 tests |
| API contract tests: every file with `contract` in its name that the unit run takes | 278 of 278 files, 9,168 tests |
| RLS coverage | 1 of 1 file, 117 tests |
| RLS session context (`test:rls`) | 2 of 2 files, 26 tests, 5 skipped |
| Site scope coverage | 1 of 1 file, 15 tests |
| Integration suite coverage | 1 of 1 file, 5 tests |
| Integration: `timezoneNames` (6 tests), business calendars, patch schedules, AI agents, portal reads | 40 of 40 files, 378 tests, PostgreSQL 16 |
| API type check, runtime: `tsc --build tsconfig.src.json` | 0 errors |
| API type check, tests: `tsc --build tsconfig.tests.json` | 0 errors |
| `npx astro check` in `apps/web` | 7,099 files, 0 errors, 0 warnings |

`tsc --noEmit -p apps/api/tsconfig.json`, the whole API in one program, ran out of memory twice (8 GB and 12 GB) and gave no result. The two `--build` commands are the ones that CI uses.

Not run in this round: `pnpm pre-pr`, a second review, PostgreSQL 17 and 18, and a browser.

### To look at in a browser

7. AI agents, a schedule whose stored zone is `Asia/Calcutta`: Edit shows `Asia/Kolkata`, once, in the group Asia. Change only the checks and save: the schedule does not run again at the next tick.
8. Settings, business hours: save hours in `Asia/Kolkata`, close and open again. The zone is there.
9. Setup, regional step, with a browser in India and a partner on UTC: `Asia/Kolkata` is filled in.
10. Event log of a device in `Asia/Kolkata`, with a browser in India: no line about the time zone of the device.

### Release note

Time zones that were renamed, such as Asia/Calcutta (now Asia/Kolkata) or Europe/Kiev (now Europe/Kyiv), no longer break the customer portal, and business hours can be saved in them. The time zone lists offer the name of today. In the searchable list, the old name still finds it.

### Pull request text

fix(timezone): renamed time zones are read and offered under the name of today

```markdown
## Summary

- A browser in India reports `Asia/Calcutta`. JavaScript knows that name, and the PostgreSQL of the image `pgvector/pgvector:pg16` does not (the list of names differs from build to build). The customer portal failed for such a company. `canonicalizeTimezone` now translates the 18 renamed zones that this image refuses, in any letter case. A value that was stored before is right where it is read through the shared function. No migration.
- The time zone lists offer each renamed zone once, under its name of today. In the searchable list, the old name still finds it.
- Business hours can be saved in these zones. Before, the database refused them under either name.
- The same zone under its other name no longer counts as a change: an AI schedule keeps its stored name on a save, so its last occurrence does not run again, and a patch job that was created under the old name counts for its occurrence. The event log of a device does not call it another zone.
- An integration test runs the whole list of JavaScript against the database of the tests and names the next zone that it does not know.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** stored time zones of the 18 renamed zones

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests

UI: no new page, table, overlay, tab strip, search box or formatter. The setting of the time zone keeps its homes and levels; the count of places is the same before and after.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

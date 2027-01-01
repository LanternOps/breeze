| Point | Result |
|---|---|
| The record says why the device waits, since when and what it means | **Fixed now, in part.** What it means shows now. Reason and time are drawn and tested, but they **appear only after the lines for `deviceRecordRead.ts` and `deviceTypes.ts` below are applied**: the server sends both, the page drops them. |
| Approve and Deny on the record, same requests, questions, permissions and words | Fixed now |
| The action in one shared file | Was fixed already: `admin/quarantineActions.tsx` held both requests and the Deny question. The record now uses it too. |
| After Approve, the header shows the new state without loading the page again | Fixed now |
| A decision that somebody else took meanwhile is said and not repeated | Fixed now, on the list page too |
| After Deny, the record says so | Fixed now: the record is read again and its state is "Removed" |
| A person who may not decide reads who can | Fixed now |
| Column Organization by default for a person with several organizations | Fixed now |
| The palette finds the page | "approve device" and "blocked device": fixed now. "quarantine": was fixed already (it matched the page's name); it is now one of the page's own words and ranks first. |

## Deviations

1. Reason and time depend on two files of others (first row above). I did not read the device a second time only to get around that.
2. The stored reason `mtls_cert_expired` is shown in words ("mTLS certificate expired") on the record **and** in the Reason column of the list, so both use the same words. A reason without words is shown as stored. The CSV export still has the stored value, because the server writes it.
3. On the list page, an answer "no longer quarantined" or "not found" now also closes the Deny question and reads the list again. Before, the server's English text was shown and the row stayed.
4. If the device leaves quarantine while the Deny question is open on the record, the question closes and a message says so.
5. A person who has already saved settings for the list (a column, the sort order or the page size) keeps their columns, so Organization stays hidden for them until they choose it or reset the columns.
6. When the organizations are read after the list is drawn, the list is mounted again and asks the server a second time, because it keeps the default columns it began with.
7. If the read after a successful Approve fails, the buttons stay away and a line says to reload. If an event for the same device (new agent version, desktop access) then arrives before a read succeeds, the buttons come back; the server refuses a second decision and the page says so.
8. This branch is based on `fix/shared-parts-joined-25`. The handoff branch has the same base and one commit with only this file, because the pre-push hook refuses a branch without shared history.

## Checks

- `npx astro check` in `apps/web`: 0 errors in 7,002 files.
- Web tests: 943 of 943 files passed (16,933 tests, 1 todo), of 3,536 test files in `apps/web`. These are all files of `components/devices`, `components/admin`, `lib` and `locales` (851), and every web test file that reads the source from disk (216, partly the same ones).
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped.
- The lines for `deviceTypes.ts` and `deviceRecordRead.ts` below were applied for a trial and then taken out again: all 19 tests of the notice passed, one of them a trial test that reads reason and time through the whole page.
- No API, contract or integration tests: nothing under `apps/api` changed. Nothing was looked at in a browser.
- One reviewer read the difference, one round. Fixed: the late organizations, "not found", the open Deny question, the icon's colour. Left: deviation 7.
- No text is equal to English, so no count in `translationCoverage.test.ts` changed. The translations were not read by a native speaker.
- Node here was 22.24.0; the repository pins 22.23.4.

## Seen red

- First run, before any code: 18 of the new or changed tests failed: no notice on the record (12), "approve device" and "blocked device" not found in the palette (2), no reading again after somebody else's decision (2), no Organization column (1), the stored reason instead of words (1).
- After the review, before the fix: 3 failed: Organization when the organizations arrive late, reading again after "not found", and the open Deny question.
- These passed from the start and only guard against a regression: "quarantine" in the palette, no Organization column with one organization, a person's own columns are kept, and no notice for a device in another state.

## To look at in a browser

Data: an organization with the policy for expired certificates set to quarantine, and devices with `status = 'quarantined'`, `quarantined_at` set and `quarantined_reason = 'mtls_cert_expired'`.

1. With `devices:write` and a second factor, open the record of a quarantined device. The notice stands under the header with Approve and Deny. With the lines below applied, it also has the reason and the time.
2. Press Approve. The state in the header changes, the notice goes, the open tab stays, and the keyboard focus is on the device's name. Needs a device whose agent can connect.
3. On a second quarantined device press Deny, then Cancel, then Deny and confirm. The state becomes "Removed".
4. Open a third quarantined device in two windows. Approve in one, then press Approve in the other. The message says that it is no longer in quarantine, and the header shows the new state.
5. With a role that has `devices:read` but not `devices:write`, open a quarantined device. The notice says who can decide and has no buttons.
6. Look at steps 1 and 5 at 360 px width, in dark mode, and in German and Turkish.
7. Open `/admin/quarantined` by its address, with two or more organizations and no saved columns: the Organization column is there. Repeat with one organization: it is not.
8. Open the palette and type "quarantine", "approve device" and "blocked device", with and without `devices:write`.

## Decisions for the owner

1. **Should the record wait for the reason and the time?** Recommendation: apply the lines below in the same merge. Without them the record offers the decision but not the reason for it.
2. **Should the two refusals get a machine code?** The page recognizes them by their English text. Recommendation: yes, with the lines for the server below.

One private note for the orchestrator: `apps/api/src/routes/agents/mtls.ts`

## Lines for files of others

**`apps/web/src/components/devices/deviceTypes.ts`**, in `Device`, after `maintenanceReason`:

```ts
  /** When and why the device was quarantined (`GET /devices/:id` only). Read them only while `status` is `quarantined`. */
  quarantinedAt?: string | null;
  quarantinedReason?: string | null;
```

**`apps/web/src/components/devices/deviceRecordRead.ts`**, in `toRecordDevice`, after `maintenanceReason`:

```ts
    // The reason and the time in QuarantineNotice.
    quarantinedAt: typeof data.quarantinedAt === "string" ? data.quarantinedAt : null,
    quarantinedReason: typeof data.quarantinedReason === "string" ? data.quarantinedReason : null,
```

Then `QuarantineFacts` in `devices/QuarantineNotice.tsx` can go. The server needs no line for this: `quarantinedAt` and `quarantinedReason` are in `PUBLIC_DEVICE_FIELDS` (`apps/api/src/routes/devices/helpers.ts`).

**`apps/api/src/routes/agents/mtls.ts`** (optional, decision 2), in `/:id/approve` and `/:id/deny`:

```ts
    return c.json({ error: 'Device is not quarantined', code: 'DEVICE_NOT_QUARANTINED' }, 400);
    return c.json({ error: 'Device quarantine state changed', code: 'DEVICE_QUARANTINE_CHANGED' }, 409);
```

`quarantineActions.tsx` must learn the codes in the same change: `runAction` passes the code to `friendly` instead of the text once there is one.

**`apps/web/src/locales/es-419/admin.json` and `tr-TR/admin.json`**, `admin.quarantinedDevices.denyDialog.descriptionPrefix` (older texts, now also seen on the record). Both end in "?" and the device's name with another "?" follows:

```json
"descriptionPrefix": "¿Está seguro de que desea denegar",
```
```json
"descriptionPrefix": "Bu cihazı reddetmek istediğinizden emin misiniz:",
```

**`apps/docs/src/content/docs/security/mtls.mdx`**, under "Quarantine", after the commands:

```md
In the console, open the device's record: a notice says that it is quarantined, and a user who can edit devices can choose **Approve** or **Deny** there. **Quarantined Devices** lists all of them.
```

**`CHANGELOG.md`**, under "Unreleased": the release note below.

## Release note

- **Quarantined devices**: the record of a device in quarantine now says what that means, why it waits and since when, and a user who can edit devices can approve or deny it there. If somebody else has decided meanwhile, the page says so and shows the current state. **Quarantined Devices** shows the organization by default when you have several, and the search (Cmd/Ctrl+K) also finds the page by "approve device" and "blocked device". ("why it waits and since when" holds once the lines above are applied.)

## Pull request text

**feat(web): approve or refuse a quarantined device on its own record**

Refs #14905

A device that waits in quarantine said only that on its record. The person who installed it had to know that the page Quarantined Devices exists.

- The record now has a notice that says what quarantine means, with the reason and the time when the device as read carries them. A user with `devices:write` can approve or deny there. Others read who can.
- Requests, question, permission and words are the ones of `/admin/quarantined`, from the shared `quarantineActions.tsx`.
- After a decision the device is read again in place: the header shows the new state, the open tab stays, and the focus goes to the device's name.
- When the device is no longer quarantined, both places say so and read again.
- `/admin/quarantined` shows the Organization column by default with several organizations, and the reason in words.
- The palette finds the page by "quarantine", "approve device" and "blocked device".

UI statement: a record page and an existing list page. Shared parts: `RecordPage` banners, `ConfirmDialog`, `DeviceListView`, `runAction`, `useFocusAfterAction`. Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. New nouns: none.

Tests: new tests for the notice on the record, and more for the list and the palette. Web type check: 0 errors. 943 web test files passed. `pnpm pre-pr`: 71 of 71.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

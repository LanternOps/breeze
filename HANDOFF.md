# HANDOFF: small leftovers of the page reviews

Branch `fix/small-leftovers-of-the-reviews`, on top of `fix/shared-parts-joined-20` (`ffb669ee`). Tip: `1e4edd21fd`. No pull request was opened, as asked; its text is below.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/fleet`, findings | L1, the question closes and the reason is lost | fixed | `FindingsFeed.tsx`, `DismissFindingsDialog.tsx` |
| 2 | `/fleet`, findings | L1, the name `canNote` | fixed | now `severalOrganizations`, and `gone` is new |
| 3 | device record, Event log | L2, the two time fields and the time of the device | fixed in the tab; left: the record does not tell the tab the zone | `DeviceDetailPage.tsx` and `deviceRecordRead.ts` are not in this package; lines below |
| 4 | device record, Alerts | L2, named as the example | left | looked at, nothing changed: it gets the same zone from the record as the Event log |
| 5 | `/devices/groups` | L3, review counts link to a shorter list | left: one line in the page | `GroupReviewCounts` can show plain text (`linked={false}`), tested; `DeviceGroupsPage.tsx` is not in this package; patch below |
| 6 | quote editor, image section | L4, file field without a label | fixed | "Image file", new text in 8 languages |
| 7 | quote editor, cover page | L4, file field without a label | fixed | "Cover image", the text that stands above it, already in 8 languages |
| 8 | `apps/web` | L5, form that is mounted nowhere | fixed: deleted | proof below |
| 9 | portal, reset password | L5, own copy of the rule, no upper limit | fixed | `apps/portal/src/lib/passwordRule.ts` |
| 10 | portal, accept invite | L5, the same | fixed | the same file |
| 11 | portal, profile | L5, the same | fixed | the same file |
| 12 | `no-silent-mutations.test.ts` | L6, comment about restoring an organization | fixed | names `organizations/restoreOrganization.ts` |

None of the points was fixed already on this base.

## Each point in one word

- **L1: closed**
- **L2: open.** The tab reads and shows its fields in the zone it is given, but the record gives every tab the zone of the browser, because nothing reads `siteTimezone` of the device.
- **L3: open.** The page must pass `linked={listShowsAll}` to `GroupReviewCounts`; until then the links are as before.
- **L4: closed**
- **L5: closed**
- **L6: closed**

## Lines for files outside this package

### L3: one line in `DeviceGroupsPage.tsx`, and its test

I applied this patch here, ran `DeviceGroupsPage.review.test.tsx` (10 of 10 passed), and took it back. With only the test part applied, the new test fails.

```diff
diff --git a/apps/web/src/components/devices/DeviceGroupsPage.review.test.tsx b/apps/web/src/components/devices/DeviceGroupsPage.review.test.tsx
index 32d586c52f..7d79c56c55 100644
--- a/apps/web/src/components/devices/DeviceGroupsPage.review.test.tsx
+++ b/apps/web/src/components/devices/DeviceGroupsPage.review.test.tsx
@@ -84,13 +84,22 @@ describe('device group review counts', () => {
     expect(screen.queryByTestId('group-review-count-g-members')).not.toBeInTheDocument();
   });
 
-  it('links partner-wide counts to their sets too', async () => {
+  it('links partner-wide counts to their sets with all organizations selected', async () => {
+    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
     serve([partnerReviewed]); render(<DeviceGroupsPage />);
     const proposed = await screen.findByTestId('group-proposed-count-g-partner');
     expect(referencedGroupId(decodeFilterFromHash(hashOf(proposed)))).toBe('g-partner');
     expect(readAdmissionStateFromHash(hashOf(proposed))).toBe('proposed');
     expect(screen.getByTestId('group-review-count-g-partner')).toHaveAttribute('href');
   });
+
+  it('shows partner-wide counts as plain text while one organization is selected', async () => {
+    serve([partnerReviewed]); render(<DeviceGroupsPage />);
+    expect(await screen.findByTestId('group-proposed-count-g-partner')).toHaveTextContent('2 proposed');
+    for (const count of ['admitted', 'proposed', 'review']) {
+      expect(screen.getByTestId(`group-${count}-count-g-partner`)).not.toHaveAttribute('href');
+    }
+  });
 });
 
 describe('Needs review filter', () => {
diff --git a/apps/web/src/components/devices/DeviceGroupsPage.tsx b/apps/web/src/components/devices/DeviceGroupsPage.tsx
index 1cea548794..4ca8f3316f 100644
--- a/apps/web/src/components/devices/DeviceGroupsPage.tsx
+++ b/apps/web/src/components/devices/DeviceGroupsPage.tsx
@@ -973,7 +973,7 @@ export default function DeviceGroupsPage() {
                         </div>
                         <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
                           {reviewSummary ? (
-                            <GroupReviewCounts groupId={group.id} execution={group.execution} />
+                            <GroupReviewCounts groupId={group.id} execution={group.execution} linked={listShowsAll} />
                           ) : !listShowsAll ? (
                             <span data-testid={`group-device-count-${group.id}`}>
                               {t("deviceGroupsPage.deviceCount", { count: deviceCount })}
```

### L2: the zone of the device in the record

What I found: `DeviceDetails` takes `timezone`, but `DeviceDetailPage.tsx` (its only caller) does not pass it, so `DeviceDetails` falls back to the zone of the browser and hands that to every tab, the Alerts tab included. The rows and the fields therefore agree today, in the browser's time. The server sends the zone of the device's site as `siteTimezone`, and `UTC` when the site has none. Proposed, **not tried here**:

```ts
// deviceTypes.ts, type Device
siteTimezone?: string;
// deviceRecordRead.ts, beside siteName. UTC is also the default of a site nobody set, so it counts as not known.
siteTimezone: data.siteTimezone && data.siteTimezone !== "UTC" ? data.siteTimezone : undefined,
// DeviceDetailPage.tsx, at <DeviceDetails
timezone={device.siteTimezone}
```

This changes the times on every tab of the record, not only on the Event log. See the decisions.

### L6: the guard does not list the helper

`TARGET_GLOBS` in `no-silent-mutations.test.ts` lists the page but not the helper that sends the restore now. Only the comment was mine to change. Line to add below the page (not tried): `'src/components/organizations/restoreOrganization.ts',`

## Deviations and choices

- **L2, "the same helper":** the conversion in `DeviceAlertHistory.tsx` is private to that file, reads whole days only, and the file is not in this package. The Event log uses `wallClockIn` and `isValidIanaTimezone` of `@breeze/shared` and converts beside its fields. One shared function for both tabs would be better later.
- **L2, clock changes:** of an hour that comes twice the first one is taken; a time in a skipped hour moves on by that hour (02:30 becomes 03:30). Browsers do the same for their own zone.
- **L1:** a finding that somebody only acknowledged stays in the question. Another filter or another organization still closes the question without a message, as before.
- **L5:** the server accepts 128 characters although its own message says "less than 128". The portal says "at most 128".
- **L5:** three entries of the deleted texts also left `humanizedKeyBaseline.json`, because its test refuses entries without a text.

## Proof that nothing mounts the deleted form

A search for `PasswordResetForm` in `apps`, `packages`, `ee`, `docs`, `e2e-tests` and `scripts` finds only the file itself. No page or glob in `apps/web/src` loads `components/portal/`. `passwordReset` was used only by that file, the eight `portal.json` and the baseline. It had no test of its own.

## What to look at in a browser

Nothing was looked at in a browser.

1. `/fleet`, as a technician who may change devices, with at least three open findings. Tick three, choose Dismiss, type a reason. The list has to be read again while the question is open: start Refresh on a slow connection (throttled in the browser's tools) just before Dismiss, and dismiss one of the three in a second window before the answer comes. The question stays, counts two, keeps the reason and says that one is gone.
2. The same with all ticked findings dismissed in the second window: the question closes and a message says why.
3. A device, Event log: set both time fields, reload, and send the link to a browser in another time zone. Both show the same rows. The line about the time zone of the device appears only once the record passes a zone (L2, open).
4. The Event log filters at 390, 1024 and 1280 px, with that line, after L2 is complete.
5. `/devices/groups`, after the L3 line is in: a reviewed group for all organizations with devices to review. With one organization selected the three counts are plain text; with all organizations they are links.
6. A draft quote, with a screen reader or the accessibility tree: add an image section, and switch the cover page on. The file fields are called "Image file" and "Cover image".
7. Portal, each of reset password, accept invite and profile: a password of 129 characters is refused in the form with "Password must be at most 128 characters".

## Review

Review run: in-session reviewer subagent, one round, by reading.

| Finding | What was done |
|---|---|
| The record never passes a zone to the Event log | confirmed; outside this package, so L2 is open |
| The end field threw for 31 December 9999, the last day it allows; the first commit of this branch brought that in | fixed, with a test for two zones, seen red |
| No test for a read that answers while findings are being dismissed | test added; it fails when the guard is taken out |

## Checks

All on the last commit of the branch.

| Check | Result |
|---|---|
| Web tests: `components/{fleet,devices,billing/quotes,portal,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads the source from disk | 903 of 903 files passed (of 3499 web test files), 15447 tests passed, 1 todo |
| Portal tests, all | 162 of 162 files, 1840 tests passed |
| ESLint on the changed web files | clean |
| `pnpm pre-pr`, with the type checks of web and portal (`astro check`), API, docs and shared | 70 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | nothing to change |

**Seen red first:** the question that stays, the one that closes with a message, the closed finding that stays in the list, the acknowledged one; the fields in another zone, on both days of a clock change, the last day; the plain counts; both file fields; 129 characters in each of the three portal forms.

**Not verified:** nothing was run in a browser. No Playwright spec names a control that changed, so none was adapted and none was run. The rest of the web suite, the API and integration suites are left to CI. The translations were checked by reading only.

**Refused calls:** none.

## Decisions for the owner

1. **Should the device record show its times in the zone of the device's site?** It shows the browser's today, on every tab. Recommendation: yes, with the lines above, as its own small package, because every tab changes. The line on the Event log says "the time zone of the device" while the value is the zone of its site; "of the device's site" would then be exact.
2. **A site left on UTC:** recommendation: treat it as not known and keep the browser's time, as the discovery profile form does.

## For the next waves

- `DismissFindingsDialog` takes `gone` and `severalOrganizations` in place of `canNote`.
- `GroupReviewCounts` takes `linked`, which is true when it is left out.
- A portal form that sets a password uses `passwordRule` from `@/lib/passwordRule`.

## Release note

When you dismiss several fleet findings and some of them change meanwhile, the question now stays open with your reason for the ones that are left. In the customer portal, a password longer than 128 characters is now refused in the form, before it is sent.

## Pull request text

fix(web,portal): small leftovers of the page reviews

````markdown
Refs #14905

Small points that were left after the page reviews.

- **Fleet findings:** the question before several findings are dismissed stays open when the list is read again. It keeps the typed reason, asks about the findings that are left and says how many are gone. When none is left it closes with a message.
- **Event log of a device:** the two time fields are read and shown in the zone in which the rows are written, also on days on which the clock changes, and name that zone when it is not the browser's. The address keeps moments. The device record does not pass the device's zone yet, so people see no difference until it does.
- **Device groups:** the review counts can be shown as plain text. The page does not use this yet.
- **Quote editor:** both file fields have a name for screen readers.
- **Passwords:** the three forms of the customer portal share one rule, with the limit of 128 characters. The password reset form in `apps/web`, which nothing mounted, is removed with its texts in 8 languages.
- The comment in `no-silent-mutations.test.ts` names the helper that restores an organization.

No new page, table, list, filter, overlay, setting or noun.

## Evidence

All on the last commit of the branch.

| Check | Result |
|---|---|
| Web tests: `components/{fleet,devices,billing/quotes,portal,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every web test that reads the source from disk | 903 of 903 files passed (of 3499 web test files), 15447 tests passed, 1 todo |
| Portal tests, all | 162 of 162 files, 1840 tests passed |
| ESLint on the changed web files | clean |
| `pnpm pre-pr`, with the type checks of web and portal (`astro check`), API, docs and shared | 70 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | nothing to change |

## Not verified

- Nothing was run in a browser, and no Playwright spec was run.
- The rest of the web suite, the API suites and the integration suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
````

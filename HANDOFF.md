# DNS policies name their customer, a schedule warns about mixed systems, the version filter starts at "is"

Branch: `fix/dns-schedule-and-version-filter`, from `origin/fix/shared-parts-joined-40`.

| Point | Result |
|---|---|
| 3. "New policy" in DNS does not name the customer | fixed now (`26b54ccd07`, `5fca6ddc70`, `0fc4b8e8e7`) |
| 10. DNS help texts lead to a key that does not work | fixed now (`15034f20fe`), both texts in 8 languages |
| 21. DNS coverage counts an integration that does not work | fixed now (`c9eba59e57`) |
| 5. A weekly script on mixed systems fails every week | fixed now in the dialog (`ebb837fed9`, `5fca6ddc70`, `0fc4b8e8e7`). **The question with names and the two answers appears only after the lines for `useScriptRun.tsx` below are in.** Until then the dialog shows the one sentence without a number. |
| 16. The Software Version filter must be known by heart | fixed now (`304fd90e9e`, `5fca6ddc70`) |

## Deviations

1. One commit for each point, plus two: `5fca6ddc70` holds the fixes from the review, `0fc4b8e8e7` corrects two mistakes of my own (a type break in a file of somebody else, and a wait in the DNS dialog where it does not belong).
2. New file `C/filters/SoftwareNameInput.tsx`. It uses the name search that is there (`useSoftwareNameOptions`) in a text field with suggestions. `ValueInput.tsx` changes by an import and a tag. `FilterValueEditor.tsx` and `AddDnsIntegrationModal.tsx` needed no change.
3. The name stays free text: a program that is not in the inventory yet can still be typed.
4. New placeholder "e.g., Google Chrome". The old one named a word that finds nothing.
5. When the list of organizations cannot be read, the DNS policy dialog shows the integrations with "Unknown" as the organization, and nothing is chosen first.
6. Devices whose system is not known to the page are counted apart and stay in the schedule; the dialog says that they can fail as well.
7. The names of the Cloudflare permissions stay English in all languages.
8. What the server does with a device of an unsupported system is unchanged.

## Checks

All on `0fc4b8e8e7`, the last commit of the branch, unless it says otherwise.

- **Web tests:** 743 of 3655 test files ran, all passed (14103 tests, 1 todo). These are all files in `components/dnsSecurity`, `components/devices`, `components/scripts/schedule`, `components/filters`, `components/shared/filter`, `locales` and `lib/i18n`, and the 228 web test files that read the source from disk. The other web tests did not run here.
- **`pnpm pre-pr`:** 77 of 78 steps passed, type check of `@breeze/web` included. The one that failed was `golangci-lint`: a C header (`pcap.h`) was missing where it ran. After installing it, that step alone ran again with the same arguments: 0 issues. This branch changes no Go file; the step runs because the base branch differs from `main` there.
- **`npx astro check`**, with the lines for `useScriptRun.tsx` from below applied: 7177 files, 0 errors, 0 warnings, 532 hints. Without them the same check ran as a step of `pre-pr` and passed.
- **The lines for `useScriptRun.tsx`:** with them applied, the tests of `ScriptPickerModal`, `useScriptRun` and `AddDnsPolicyModal` passed (5 files, 139 tests).
- **API, contract and integration tests:** not run; no route and no service changed.
- **Review:** one reviewer, one round. Nothing serious; what was right is fixed or is listed below.


## Seen red first

- Point 3: 3 tests (an integration was chosen first; the option had no organization).
- Point 10: 16 tests (2 texts in 8 languages), run against the old texts.
- Point 21: 1 test ("2 of 2" without the failed sync).
- Point 5: 13 tests (no question, no names, no answers, no sentence).
- Point 16: 5 tests ("below" came first; no suggestions).
- Some of the added tests are guards for what must stay as it is (one organization in view, saved filters, a script that supports every system). They were green from the start.

## To look at in a browser

Nothing here was looked at in a browser.

1. DNS security → Policies → New policy. Data: two organizations with one integration each, "All organizations" in the header. Nothing is chosen; each option names its organization. Then with one organization in the header: as before.
2. The same dialog with exactly one integration in all organizations: it is chosen and names its organization.
3. DNS security → Integrations → Add. Choose Cloudflare Gateway, then Pi-hole. The longer help texts must not push the form apart; also in German and at 375 px.
4. DNS security → Integrations. Data: two organizations with an active integration, one with a failed last sync. The line reads "2 of 2, 1 with a failed sync".
5. (After the lines for `useScriptRun.tsx`.) Devices → tick six Macs and one Windows device → Run script → "Schedule…" on a script for Windows only. The question counts 6, names 5 and says "and 1 more". Try both answers, Escape, and a fast double click on "Schedule…". After Escape the focus is back in the script dialog. Also at 375 px.
6. Device group with Windows and Mac devices → Run script: one sentence without a number, no question.
7. Devices → filter → Software Version. Data: a device with "Google Chrome". The comparison starts at "is". Type "chrome", take the suggestion with the mouse and with the arrow keys and Enter, in Chrome and in Firefox, and on a phone. Enter on a suggestion must not close or submit the filter.
8. Open a saved filter with "below": it still says "below" and finds the same devices.

## Decisions for the owner

1. **The example addresses in the DNS form contradict the help.** The fields for Pi-hole and AdGuard Home show `http://pihole.local` and `https://adguard.client.local`, which hosted Breeze refuses. *Recommendation:* public examples under `example.com`, and for AdGuard Home the same sentence as for Pi-hole. Left alone, because the brief names two texts.
2. **The sentence for a device group** shows only when the group holds an unsupported system now. A group can gain one later. *Recommendation:* leave it; a sentence that is always there is not read.

## Lines for files of others

### `C/devices/useScriptRun.tsx` and `useScriptRun.schedule.test.tsx` (needed for point 5)

```diff
diff --git a/apps/web/src/components/devices/useScriptRun.schedule.test.tsx b/apps/web/src/components/devices/useScriptRun.schedule.test.tsx
index 00f1b75e04..4021d31add 100644
--- a/apps/web/src/components/devices/useScriptRun.schedule.test.tsx
+++ b/apps/web/src/components/devices/useScriptRun.schedule.test.tsx
@@ -120,6 +120,19 @@ describe('useScriptRun: Schedule…', () => {
     expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
   });
 
+  it.each([
+    ['Leave them out of the schedule', ['d1']],
+    ['Keep them', ['d1', 'd2']],
+  ])('a device whose system the script does not support: %s', async (answer, ids) => {
+    render(<Host devices={[device('d1'), device('d2', { os: 'macos' })]} />);
+    openPicker();
+    await pressSchedule();
+    nothingOpened();
+    expect(screen.getByTestId('script-schedule-systems')).toHaveTextContent('pc-d2');
+    await act(async () => { fireEvent.click(screen.getByRole('button', { name: answer })); });
+    expect(stored().target.items.map(({ id }) => id)).toEqual(ids);
+  });
+
   it('a click on a row asks and runs as before', async () => {
     render(<Host />);
     openPicker();
diff --git a/apps/web/src/components/devices/useScriptRun.tsx b/apps/web/src/components/devices/useScriptRun.tsx
index ec86b887ec..039b2814ed 100644
--- a/apps/web/src/components/devices/useScriptRun.tsx
+++ b/apps/web/src/components/devices/useScriptRun.tsx
@@ -29,15 +29,16 @@ export type ScriptTarget = Pick<Device, 'id' | 'hostname' | 'os' | 'orgId'>
  * its organization and name are read on the press, so a flow is never made for
  * an organization that nobody saw the device in.
  */
-const toScheduleTarget = (devices: ScriptTarget[]): ScheduleTarget => ({
+const toScheduleTarget = (devices: ScriptTarget[]): Extract<ScheduleTarget, { type: 'devices' }> => ({
   type: 'devices',
-  devices: devices.map(({ id, hostname, displayName, orgId, siteId }) => (hostname === id
+  devices: devices.map(({ id, hostname, displayName, orgId, siteId, os }) => (hostname === id
     ? { id, name: id }
     : {
         id,
         name: deviceDisplayLabel(displayName, hostname, id),
         orgId: orgId || undefined,
         siteId: siteId || undefined,
+        os: os || undefined,
       })),
 });
 
@@ -139,7 +140,7 @@ export function useScriptRun({ scopeKey, orgId, canAct = () => true, busy, setBu
     setPending({ script, runAs, parameters, devices: picking });
   };
 
-  const handleSchedule = async (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>) => {
+  const handleSchedule = async (script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>, leaveOut: string[] = []) => {
     const devices = picking;
     if (!devices) return;
     const isOpen = () => onScreen.current.devices === devices;
@@ -152,7 +153,7 @@ export function useScriptRun({ scopeKey, orgId, canAct = () => true, busy, setBu
       console.warn('[useScriptRun] the list did not give its selection', err);
     }
     const left = mayAct() && await scheduling.schedule(
-      { script, runAs, parameters, target: scheduleTarget },
+      { script, runAs, parameters, target: { ...scheduleTarget, devices: scheduleTarget.devices.filter(({ id }) => !leaveOut.includes(id)) } },
       { isCurrent: () => isOpen() && mayAct(), listSelection, keepKey: leaving?.keepKey },
     );
     // Back shows the page without the dialog. It also closes, as for a run, when
@@ -244,6 +245,10 @@ export function useScriptRun({ scopeKey, orgId, canAct = () => true, busy, setBu
         deviceCount={picking?.length}
         deviceOs={os}
         schedule={scheduling.available ? {
+          chosen: {
+            devices: scheduleTarget.devices,
+            onScheduleWithout: (leaveOut, script, runAs, parameters) => void handleSchedule(script, runAs, parameters, leaveOut),
+          },
           blockFor: (script) => scheduling.blockFor(script, scheduleTarget),
           onSchedule: (...choice) => void handleSchedule(...choice),
           busy: scheduling.busy,
```

### `C/scripts/ScriptExecutionModal.tsx` (Scripts page, device groups as the target)

The dialog there does not say it yet. After the `limitPerOrganization` line in the block `script-run-schedule-notices`:

```tsx
{!scheduleBlock && groupMode && script.osTypes.length < 3
  && <p>{t('scriptSchedule:osMismatch.notice')}</p>}
```

With chosen devices that dialog lists only devices that fit, so it needs no question.

### Name suggestions in a list that is pinned to one organization

`SoftwareNameInput` searches in the organization of the header. Where a list or a group form belongs to another organization (`DeviceFilterToolbar.tsx`, `DeviceGroupFormDialog`), pass the `readInit` of that list through to `useSoftwareNameOptions(readInit)`, as `DevicesPage.tsx:524` does. Until then the suggestions can be those of the organization in the header; the filter itself is right.

### Documentation (`apps/docs/src/content/docs/features/`)

- `dns-security.mdx:12`, after "lists the ones without.": `If the last sync of an active integration failed, the line also says for how many organizations, for example "2 of 2, 1 with a failed sync".`
- `dns-security.mdx:93`, as a new paragraph after it: `Hosted Breeze needs an address that can be reached from the internet. It refuses names and addresses of the local network; only a self-hosted Breeze can use those.`
- `dns-security.mdx:281`, after "click **Create policy**.": `With **All organizations** selected and several integrations, none is chosen for you; each option names its organization.`
- `scripts.mdx:162`, at the end: `If some of the chosen devices have a system that the script does not support, Breeze names them first and asks whether to leave them out of the schedule or keep them. Each run is marked as failed for the devices that you keep.` (Only together with the lines for `useScriptRun.tsx`.)
- `device-groups.mdx:452`, the operators in the new order: `` `equals`, `atLeast`, `below` ``.

## Release note

- **DNS security:** With all organizations in view, a new DNS policy names the organization of each integration, and nothing is chosen for you when there are several. The coverage line says how many organizations have a failed sync. The help for Cloudflare Gateway and Pi-hole names the permissions and the address that work.
- **Scripts:** Before a schedule is made, Breeze tells you about devices whose system the script does not support, and lets you leave them out.
- **Filters:** Software Version suggests program names as you type, and a new condition starts at "is". Saved filters keep their meaning.

## Pull request text

**Title:** fix(web): DNS policies name their organization, schedules warn about unsupported systems, the version filter starts at "is"

## Summary

- **DNS security:** "New policy" names the organization of each integration and chooses none when there are several. The coverage line counts organizations with a failed sync. The Cloudflare and Pi-hole help texts name permissions and an address that work, in all 8 languages.
- **Scripts:** the script dialog says before a schedule is made which chosen devices have a system that the script does not support, and offers to leave them out or keep them. For a device group it says it in one sentence.
- **Filters:** Software Version uses the existing software name search, and a new condition starts at "is". Saved filters, groups and links keep their comparison.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the DNS security page, the script dialog and the Software Version filter in the web app

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests

Page types: dialogs and a filter field that exist already. Shared parts used: `Dialog`, `useOrgScope`, `useSoftwareNameOptions`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

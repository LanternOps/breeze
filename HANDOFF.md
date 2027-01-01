# Handoff: alerts, channels and monitors: what a click changes is said before

Branch `fix/alert-delivery-and-monitors`, made from `origin/fix/shared-parts-joined-16`. No PR opened (by order).

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/alerts/delivery`, Channels, delete question | W7: escalation policies are not named | fixed | Names rules and policies, with the organization when several are in view; policies the person may not see are counted |
| 2 | `/alerts/delivery`, Escalation policies, list | W7: a step with a deleted channel is not marked | fixed, except inherited policies | "Deleted channel in step n". An inherited policy comes with only a number of steps: needs the API |
| 3 | `/alerts/delivery`, policy drawer | W7: a deleted channel is named only when read only | fixed | Ticked box "Deleted channel" that can be taken out |
| 4 | `/alerts`, list row | W14: no PSA ticket with an external PSA | fixed, label left | The action runs; the row still says "Create ticket", because `AlertList.tsx` is not ours (lines below) |
| 5 | `/alerts`, side panel | W14: no PSA ticket with an external PSA | fixed | "Create PSA ticket", for an active or acknowledged alert |
| 6 | `/alerts/:id` | W14: the action to share | left | Works already; still has its own copy of the code, because the file is not ours (lines below) |
| 7 | `/devices/:id#alerts` | W14: no PSA ticket with an external PSA | left | Somebody else's file; exact lines below |
| 8 | `/alerts/monitors/:id`, Save | W20: the filtered list is lost | fixed | Back to the list with view, filter, search and page |
| 9 | `/alerts/monitors/:id`, Delete | W20: the filtered list is lost | fixed | Same address |
| 10 | `/alerts/monitors/:id`, Cancel | W20: the filtered list is lost | fixed | There was no Cancel; there is one now, which asks about unsaved text as every link does |
| 11 | `/alerts/monitors/:id`, breadcrumb | W20: the filtered list is lost | fixed | Also in the "could not be loaded" state |
| 12 | scripts and jobs | W20 | left | Belongs to somebody else |
| 13 | `/alerts/monitors/:id`, header | W21: on or off is not shown and cannot be changed | fixed | State in words and a switch that saves at once |
| 14 | `/alerts/monitors`, switch of a row | W21: acts at once although policies use the monitor | fixed | Asks only when attached, with the words of the page |
| 15 | `/alerts/monitors`, bulk Disable | W21: asks always | fixed | Same question; asks only when one of the ticked monitors is attached |

- W7: **open**. An inherited escalation policy cannot be marked until the API sends its deleted channels, and the routing section still calls a live channel of one organization deleted in the view of all organizations (`RoutingSection.tsx`, not ours).
- W14: **open**. The device's Alerts tab and the label of the list row wait for the lines below.
- W20: **closed**
- W21: **closed**

## What was asked and where it stands

- W7, the question names rules and policies, and deleted channels are marked: done, except for the rest above.
- W14, the action of the alert's own page in the list and the side panel: done through one hook, `usePsaTicket`. Device tab: lines below.
- W20, the monitor leads back to the list as it was: done.
- W21, state and switch on the page, one question in both places: done.
- None of the findings was fixed already on the base.

## Deviations

1. New files that the list of files does not name: `components/alerts/usePsaTicket.ts`, `components/alerts/delivery/useUnlistedChannels.ts`, `components/monitoring/monitorsListAddress.ts`, with tests. Each holds what two places share.
2. `routes/alerts/channels.ts` was changed: the read `GET /alerts/channels/:id/routing-impact` also answers `escalation: { policies, hidden }`, and its rules carry `orgId` and `orgName`. Only added fields.
3. A policy of the whole partner can name a channel of one organization, which the view of all organizations does not list. Before such a channel is called deleted, it is read by its id. Its name is shown when it is live; "Unknown" when that cannot be said.
4. Save no longer sends `enabled` for an existing monitor: the switch writes it at once, so an older form cannot switch the monitor back.
5. Save of an existing monitor leaves the page, so the block "could not be loaded again" and its text `editor.load.reloadFailed` had no use any more and were removed.
6. The title of the question for one monitor names it now ("Disable monitor …?").
7. Bulk Disable asked always. By the words of the decision it now asks only when a ticked monitor is attached to a policy.
8. The base got one more commit meanwhile (a test only). It was not merged; the branch merges with it without a conflict.

## What to look at in a browser

Nothing was looked at in a browser.

1. Two organizations, one partner-wide channel, a routing rule and an escalation policy in each that use it. All organizations selected, `/alerts/delivery`, delete the channel: every rule and policy is named with its organization. Cancel.
2. The same as a person who reaches only one of the two organizations, with a channel they may delete and a policy they may not see: a number, no name.
3. Delete a channel that step 2 of a policy uses: the list says "Deleted channel in step 2". Edit the policy: the ticked box "Deleted channel" can be taken out and saved.
4. A partner-wide policy with a channel of one organization (set through the API), all organizations selected: the drawer shows that channel's name, not "Deleted channel".
5. Partner with an external PSA connected, one active and one resolved alert. `/alerts`: the row menu of the active one requests the ticket; the resolved one says why not. The side panel shows "Create PSA ticket" only for the active one.
6. At least 60 monitors, one attached to two policies, one to none. Filter and search the list, go to page 2, open a monitor, then Save, Cancel, breadcrumb and Delete in turn: each leads back to the same list.
7. Type in the editor, press Cancel: the question about unsaved text.
8. Switch off the monitor with two policies, in the list and on its page: the same question with "2". Switch off the one without: no question.
9. Change organization after step 6 and open a monitor: the breadcrumb leads to the plain list.
10. The head and the foot of the monitor page, the delete question and the policy list at 390, 1024 and 1280 px.

## What the next waves must know

- `asksBeforeDisable` and `DisableMonitorsQuestion` in `monitorListActions.tsx` are the one place for the question before a monitor is switched off.
- `monitorsListAddress(userId, orgId)` gives the list as it was left. It is kept per person and organization in the session and cleared at sign-out.
- `usePsaTicket(mode)` and `offersPsaTicket(mode, status)` are the one place for "Create PSA ticket".
- `GET /alerts/channels/:id/routing-impact` leaves out routing rules out of reach, as before, and counts such policies, as decided.
- The shared `Switch` uses a raw emerald colour instead of a design token.

## Lines for files that are not ours

**`components/alerts/AlertList.tsx`** (label and offer per row)

```tsx
// props, after onCreateTicket
  /** Given when tickets are kept in the PSA: which alerts it takes, and the action. */
  psaTicket?: { offered: (alert: Alert) => boolean; onCreate: (alert: Alert) => void };
// parameters, after onCreateTicket
  psaTicket,
// menuItems: in place of the last `: [];` of `ticket`
      : psaTicket?.offered(alert)
        ? [{ id: 'create-psa-ticket', label: t('alertDetailPage.createPsaTicket'), onSelect: () => psaTicket.onCreate(alert) }]
        : [];
```

and with it in `AlertsPage.tsx`: remove `requestPsaTicket`, `rowTicketAction` and the key `alertDetailPage.psaTicketOnlyOpen` (8 locales), and pass

```tsx
onCreateTicket={serviceManagementMode === 'native' && can('tickets', 'write') ? (alert) => void requestRowTicket(alert) : undefined}
psaTicket={psaTicket.mayCreate ? {
  offered: (alert) => offersPsaTicket(serviceManagementMode, alert.status),
  onCreate: (alert) => void psaTicket.create(alert.id),
} : undefined}
```

**`components/devices/DeviceAlertHistory.tsx`**

```tsx
// imports
import { offersPsaTicket, usePsaTicket } from "../alerts/usePsaTicket";
// after canCreateTicket
  const psaTicket = usePsaTicket(serviceManagementMode);
  const canCreatePsaTicket = (status: string) => psaTicket.mayCreate && offersPsaTicket(serviceManagementMode, status);
// the condition of the row's buttons
{actionable && (canAck || canWrite || canCreateTicket || canCreatePsaTicket(status)) && (
// after the block {canCreateTicket && ( … )}
{canCreatePsaTicket(status) && (
  <button
    type="button"
    data-testid={`device-alert-create-psa-ticket-${actionable.id}`}
    onClick={() => void psaTicket.create(actionable.id)}
    disabled={psaTicket.pendingIds.has(actionable.id)}
    className={ROW_BUTTON}
  >
    <Ticket className="h-3.5 w-3.5" aria-hidden="true" />
    {ta("alertDetailPage.createPsaTicket")}
  </button>
)}
```

**`components/alerts/AlertDetailPage.tsx`** (optional, one copy less). In `usePsaTicket.ts` let `create` return `true` after success and after a 409, else `false`. Then remove `psaTicketPending`, its setter and the body of `handleCreatePsaTicket`:

```tsx
const psaTicket = usePsaTicket(serviceManagementMode);
const handleCreatePsaTicket = async () => { if (await psaTicket.create(alertId)) void fetchExternalTickets(); };
// header
psaTicketPending: psaTicket.pendingIds.has(alertId),
```

**`components/alerts/delivery/deliveryActions.ts`** (then the local types `Owned` and `ChannelUse` in `ChannelsSection.tsx` go)

```ts
type Owned = { id: string; name: string; orgId: string | null; orgName: string | null };
type AffectedRoutingRule = Owned & { isDefault: boolean };
export type ChannelRoutingImpact = {
  emptied: AffectedRoutingRule[]; reduced: AffectedRoutingRule[];
  escalation: { policies: Owned[]; hidden: number };
};
```

**`components/alerts/delivery/RoutingSection.tsx`** (a live channel of one organization is called deleted)

```tsx
import { useUnlistedChannels } from './useUnlistedChannels';
const lookUp = useUnlistedChannels(rules.filter((r) => isEditableRoutingRule(r) && r.orgId === null)
  .flatMap((r) => r.channelIds).filter((id) => !channels.some((c) => c.id === id)));
```

In `channelName` and `channelList`, take `lookUp(id)` for a rule with `orgId === null`: its name, "Deleted channel" only for `'deleted'`, and `MissingValue reason="unknown"` for `'unknown'`.

**API, delivery rails read**: add `missingChannelSteps: number[]` to an inherited escalation policy, so that the list can mark it.

One private note for the orchestrator: `apps/api/src/routes/alerts/policies.ts`

One private note for the orchestrator: `apps/web/src/components/monitoring/MonitorsListPage.tsx`

## Decisions for the owner

1. Bulk Disable without any attached monitor acts at once now. Recommendation: keep, it is the rule of the switch.
2. Saving a new monitor still opens its own page (or the policy it was made for), because the next step is to attach it. Recommendation: keep.
3. Cancel is shown to everybody, also to a person who can only read, as the way back. Recommendation: keep.
4. A person of an organization gets a number for partner-wide policies that use the channel, not their names. Recommendation: keep.
5. Routing rules out of reach are left out, while policies are counted. Recommendation: count the rules too, in a wave of its own.
6. After a channel is deleted, a policy step keeps its entry, marked, until a person takes it out. Recommendation: keep; the mark shows that the step needs attention.

## Release note

Before a notification channel is deleted, Breeze now names the escalation policies that use it as well as the routing rules, and marks policy steps whose channel is gone. A monitor can be switched on and off on its own page, Breeze asks first when configuration policies use it, and you return to the monitor list as you left it. With tickets in an external PSA, you can create the PSA ticket from the alert list and the side panel.

## Pull request text

Title: `fix(web): alerts, channels and monitors say what a click changes`

````markdown
## Summary

- Deleting a notification channel names the routing rules and the escalation policies that use it, with the organization when several are in view. Policies the person may not see are counted. A step whose channel is gone is marked in the policy list and in the drawer.
- With an external PSA, the alert list and the side panel create the PSA ticket, as the alert's own page does.
- A monitor's page shows whether it is on and has the switch. Switching off asks when a configuration policy uses the monitor, with the same question on the page, in the list and in the bulk bar.
- Save, Delete, Cancel and the breadcrumb of a monitor lead back to the list as it was.

## Linked Issues

Refs #14905

Not in here: the PSA ticket in the device's Alerts tab, the label of the action in the alert list row ("Create ticket"), and the mark on inherited escalation policies, which needs the API.

## Merge Danger

**Door:** two-way

**Blast radius:** alert delivery settings, the alert list and the monitor pages

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [ ] Manual testing (describe below)

Evidence:

- `vitest run contract` in `apps/api`: 296 files, 9716 tests passed, 3 skipped.
- API unit tests beside the changed files (`src/routes/alerts/channels src/services/delivery src/services/aiToolsAlerts`): 19 files, 220 tests passed.
- API integration with a test database (`notificationChannelImpact`, which is new and has two organizations, `notificationChannelById`, `approverAudience`, `deliveryResolution`, `notificationRailsPartnerRls`): 5 files, 54 tests passed.
- API typecheck in two halves (`tsconfig.src.json`, `tsconfig.tests.json`): both passed.
- Web tests of `components/alerts`, `components/monitoring`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads source files: 509 of 903 files. 8885 tests passed and 1 failed (`no-bare-hash-anchor`, the new Cancel link). After the fix that test and the `MonitorEditor` tests were run again: 15 files, 212 tests passed. The other files were not run again after that one-line fix.
- `pnpm pre-pr` after the last code change: 68 passed, 0 failed, 0 skipped (with ESLint on the changed files, `astro check` and all typechecks).

Left to CI: the full API and web unit suites, the other integration shards, Playwright.

Not verified:

- Nothing was looked at in a browser, at any width.
- No Playwright spec was run. No spec uses a changed control in a way that needed a change.
- No request was sent to a real PSA.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added. Whether a monitor is on is edited in two places that write the same field: the list and, new, the monitor's page (before: 1, after: 2).
- [x] UI: changes one list-and-drawer page, two lists and one editor. Shared parts: `ConfirmDialog`, `Drawer`, `Switch`, `Breadcrumbs`, `MissingValue`, `PageHeader`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- [x] No table that tracks an operation on several devices.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbut6iYx2bZt76Z3XZMp
````

## Review summary

Review run: in-session reviewer subagent, one round, on the whole diff as it was then. It ran nothing. Commits `e2437e2b41` and `c8150178b2` came after it and were not reviewed by a second reader.

- Medium: a live channel of one organization was shown as "Deleted channel" in a partner-wide policy, and could be taken out by mistake. Fixed (`useUnlistedChannels.ts`), with the missing tests.
- Low: switching off right after an attach skipped the question. Fixed: it asks while the number is being read again.
- Low: the hook's return value had no use. Removed.
- Nit: the keyboard focus was lost when a deleted channel was taken out. Fixed.
- Low: the row's label and offer with an external PSA. Left, `AlertList.tsx` is not ours; lines above.
- Nits left: the type in `deliveryActions.ts` (lines above); the test panel of a monitor says "Save to test your changes", and Save now leaves the page.

## Checks

- `vitest run contract` in `apps/api`: 296 files, 9716 tests passed, 3 skipped.
- API unit tests beside the changed files (`src/routes/alerts/channels src/services/delivery src/services/aiToolsAlerts`): 19 files, 220 tests passed.
- API integration with a test database (`notificationChannelImpact`, which is new and has two organizations, `notificationChannelById`, `approverAudience`, `deliveryResolution`, `notificationRailsPartnerRls`): 5 files, 54 tests passed.
- API typecheck in two halves (`tsconfig.src.json`, `tsconfig.tests.json`): both passed.
- Web tests of `components/alerts`, `components/monitoring`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads source files: 509 of 903 files. 8885 tests passed and 1 failed (`no-bare-hash-anchor`, the new Cancel link). After the fix that test and the `MonitorEditor` tests were run again: 15 files, 212 tests passed. The other files were not run again after that one-line fix.
- `pnpm pre-pr` after the last code change: 68 passed, 0 failed, 0 skipped (with ESLint on the changed files, `astro check` and all typechecks).

- Docs: searched `apps/docs/src/content/docs` for the changed controls; no text became wrong, nothing changed.

Seen red first, each for the missing behaviour:

- API integration test without the implementation: 4 of 4.
- Channel question, policy list and drawer: 6. PSA ticket in list and panel: 6. Monitor switch, question and way back: 20.
- After the review: 5 (unlisted channels 4, switch after an attach 1). The last one failed at first because of its own store mock; with the mock repaired and the code taken out it failed for the missing question.
- `no-bare-hash-anchor.test.ts` found the new Cancel link; fixed with the shared click handler.

The first API typecheck ran out of memory with Node's default heap and checked nothing. The result above is from a second run with the heap size that CI uses.

## Refused calls

None.

## Not verified

- No browser, no screenshot at 390, 1024 or 1280 px.
- No Playwright spec. `e2e-tests/tests/monitor-clears-when.spec.ts` is the only one on a changed page; it creates a monitor, and that way is unchanged. Not run.
- No real PSA, no real notification.
- Full API and web unit suites and the other integration tests: left to CI.
- The translations were written here and not read by native speakers.

## Round 2

All six points were true in the code. All are fixed, each with a test that failed first.

| point | where | what changed |
|---|---|---|
| 1 | monitor page and service | Save is off while the switch is being written, and a submit by keyboard waits too. The service no longer writes a field that the request does not name |
| 2 | monitors list | After an attach, the number of the monitor counts as not known until the list has answered, and the switch, bulk Disable and Delete say so |
| 3 | escalation rail, list and drawer | The server names the missing channels. The page marks only those, also on inherited policies |
| 4 | delete question of a channel | Policies are named only to a person with `alerts:read`; for anybody else they count in `hidden` |
| 5 | policy drawer | A save sends only the part that was changed: the name, the steps, or both |
| 6 | "Create PSA ticket" in the list and the side panel | "PSA ticket requested" only for a request that was placed. Otherwise the state of the earlier request, or the number of the ticket that exists |

W7 is now **closed**: the mark on inherited policies was its open part here. The routing section still calls a live channel of one organization deleted (`RoutingSection.tsx`, lines above). This replaces the word **open** for W7 above, and the line "API, delivery rails read" among the lines for files that are not ours is done.

### Details for each point

1. In the service this was no large change. Fields that are checked as one are still written as one, because two requests could otherwise leave a pair that neither could save alone: `kind` with `condition`; `responses`, `recurrenceActions` and `aiAgentId`; `rearmMode` with `rearmDelayMinutes`; `deliveryMode` with `deliveryChannelIds`; `recurrenceThreshold` with `recurrenceWindowHours`. So a request that names one field of a group writes the whole group.
2. Only the monitors of that attach lose their number. After the recommended monitors were attached or rules were converted, it is not known which monitors changed, so every row does. When the read after it fails, the list hides its rows, so nothing can be pressed.
3. New file `services/delivery/missingPolicyChannels.ts`. `missingChannelIds` is sent only to a person whose save of that policy the server would take. Therefore a person who can only read sees the mark in the list, and "Unknown" for that channel in the drawer. An entry in a step that is no id at all counts as a channel that does not exist.
4. The route hands the permission in; the rule itself is in `escalationPoliciesUsingChannel`.
5. What counts as changed is measured against the policy as the form was opened, so a name that another person changed meanwhile is not sent back either. A save without a change closes the form and sends nothing, without a message. Steps in an old format, which the form adjusts and says so, are still sent with any save, also with a rename. When two people change steps, the later save still wins, because the steps are stored as one list.
6. The state uses the words of the PSA ticket activity. The alert's own page keeps its copy, as ordered.

### Deviations

- Files touched beyond those of round 1, each named in a point: `services/monitors/monitorService.ts`, `routes/alerts/deliveryRails.ts`, `services/delivery/missingPolicyChannels.ts` (new), `deliveryActions.ts`. The types `missingChannelSteps` and `missingChannelIds` are in `deliveryActions.ts`; the lines above for `ChannelRoutingImpact` in the same file are still to do.
- Four unit tests of the monitor service expected the stored value to be written back. They now expect that it is not written.

### Seen red first

- Point 1: two requests at the same time on a real database, the switch-off was lost; the unit test found 21 fields written for `{ enabled: false }`; in the page Save stayed on.
- Point 2: no question. The test failed at first because of its own setup; after that was repaired, it failed for the missing question.
- Point 3: 3 integration tests (fields missing), and in the page: inherited policy not marked, deleted said for an older server and for a 404.
- Point 4: the integration test with a role that has `alerts:write` only got two names.
- Point 5: 4 tests, all steps or an unchanged name were sent.
- Point 6: 7 tests, one for each state, all said "PSA ticket requested".

### What to look at in a browser

1. Switch a monitor off on its page and press Save at once: Save is off until the switch is written.
2. Attach a monitor without a policy from the list and press its switch at once: the question comes.
3. A partner-wide policy with a deleted channel, seen from one organization: the inherited row says "Deleted channel in step n".
4. A partner-wide policy with a channel of a suspended organization: no mark, "Unknown" in the drawer.
5. Two people open one policy. One takes out a step and saves, the other renames it and saves: the step stays out.
6. External PSA, an alert whose earlier request was rejected: the message names the state.

### Checks of round 2

- Web tests of `components/alerts`, `components/monitoring` and every test that reads source files: 352 of the 3484 web test files, 6664 tests passed.
- API unit tests of `src/routes/alerts`, `src/services/delivery`, `src/services/monitor*`: 109 files, 1587 tests passed.
- `vitest run contract` in `apps/api`: 296 files, 9715 tests passed, 3 skipped, 1 failed. The failure was `singleReader.contract.test.ts`, which asked to drop its exemption for the monitor service, because that no longer reads the stored lifecycle fields. The exemption was dropped and that file passed (3 tests). The other files were not run again after it.
- API integration with a test database: 15 files, 181 tests passed. These are the suites of round 1, the new `escalationMissingChannels` (3 tests) and `monitorConcurrentPatch` (1 test), and the suites that save monitors.
- API typecheck, both halves: passed.
- `pnpm pre-pr` after the last change: 68 passed, 0 failed, 0 skipped. A run before it found one type error in `deliveryActions.test.ts`, which was fixed; its 22 tests passed again.

Correction to round 1: "509 of 903 files", above in the checks and in the pull request text, had a wrong total. It was 509 of 3484 files.

No second reviewer was run in this round. Nothing was looked at in a browser, no Playwright spec and no real PSA was used. Docs: no text became wrong.

One private note for the orchestrator: `apps/api/src/routes/alerts/channels.ts`

### Corrected sentences for the pull request text

Summary, first and third point, and two new ones:

````markdown
- Deleting a notification channel names the routing rules and the escalation policies that use it, with the organization when several are in view. Policies that the person may not see or read are counted. A step whose channel no longer exists is marked in the policy list, also on inherited policies, and in the drawer. The server says which channels are missing.
- A monitor's page shows whether it is on and has the switch. Switching off asks when a configuration policy uses the monitor, or when that is not known, with the same question on the page, in the list and in the bulk bar. Saving a monitor writes only the fields that the request names, so a save and a switch at the same time both stay.
- Saving an escalation policy sends only what was changed.
- With an external PSA, the alert list and the side panel create the PSA ticket. When the alert had a request before, they say what became of it.
````

"Not in here" now reads:

````markdown
Not in here: the PSA ticket in the device's Alerts tab, and the label and the offer of the action in the alert list row ("Create ticket").
````

"Blast radius" now reads:

````markdown
**Blast radius:** alert delivery settings, the alert list, the monitor pages and every update of a monitor through the API
````

"Evidence" is replaced by the checks of round 2 above. The integration tests with two organizations are `notificationChannelImpact` and `escalationMissingChannels`.

### Corrected release note

Before a notification channel is deleted, Breeze now names the escalation policies that use it as well as the routing rules, and it marks policy steps whose channel no longer exists, also in policies inherited from the partner. A monitor can be switched on and off on its own page, Breeze asks first when configuration policies use it, and you return to the monitor list as you left it. With tickets in an external PSA, you can create the PSA ticket from the alert list and the side panel, and Breeze says so when an earlier request was refused.

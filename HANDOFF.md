# Handoff: alerts, the PSA ticket everywhere, deleted channels, the names of a removal

| # | page | finding | result | note |
|---|---|---|---|---|
| A1 | /alerts, menu of a row | "Create ticket" in external mode, also for a resolved alert | fixed | `AlertList` has its own property `psaTicket`; the entry says "Create PSA ticket" and only open alerts have it |
| A1 | /alerts, side panel | wording and condition to follow | was fixed already | `components/alerts/AlertDetails.tsx` uses `usePsaTicket` and `offersPsaTicket`; nothing changed there |
| A2 | device, Alerts tab | no PSA ticket at all | fixed | stands where "Create ticket" stands; both are disabled while they are sent |
| A3 | /alerts/:id | its own copy of the action | fixed | uses `usePsaTicket`; `create` answers whether to read the tickets again |
| A4 | /alerts/delivery, Routing | live channel of one organization called "Deleted channel" | fixed | rows, the default row, the search and the question "use the partner's default" |
| A5 | the same, answer `rail=routing` | nothing says which channels are gone | fixed | `missingChannelIds` on every rule |
| A6 | /alerts/delivery, Channels, delete question | rules out of sight left out without a word | fixed | `hiddenRules` in the answer, a sentence of its own in the question |
| A7 | Action approvals, card | devices as plain text | fixed | `DeviceName` |
| A7 | chat, approval card | devices as plain text | fixed | the same part |
| A8 | chip of an alert, everywhere it stands | opens the top of /backup | fixed | `/backup#overview&health.source=provider`, written by `writeHealthFilters` |
| A8 | `e2e-tests/tests/org-subject-alerts.spec.ts` | expects the old address | fixed | changed, **not run** |

Branch: `fix/alerts-finish-psa-and-channels`, from `origin/fix/shared-parts-joined-35`. `origin/main` is not merged. No pull request was opened, as asked.

## What was asked, where it stands

- A1, A2: one hook and one condition on the list, in the tab of the device, in the panel and on the page. Done.
- A3: the page has no copy any more; it reads its external tickets after a request and after the answer that there is one already. Done.
- A4, A5: the server says what is deleted; a name that the list does not hold is read; what cannot be read is "Unknown". Done.
- A6: the number of rules out of sight, in a sentence of its own. Done.
- A7: each name is a link for a person who may open devices. Done.
- A8: the chip opens the health list with the rows of the providers. Done.
- The text `alertDetailPage.psaTicketOnlyOpen` is gone from all 8 languages.

## Deviations

1. A3, "what the page shows and says stays": when the PSA has the ticket already, the page said "PSA ticket requested". It now says what the list and the panel say: "This alert already has a PSA ticket: …", or the state of the earlier request.
2. A3: `create` answers true after a 409 as well, because a 409 can follow a request that was taken. The page read its tickets again in that case before, and an existing test asks for it.
3. `usePsaTicket` sends through `useRecordFetch`, so that the tab of a device sends for the organization of the device. Outside of a device's record nothing changes.
4. A6: for an organization's channel the number is always 0. That delete changes only the rules that the person may edit; a rule of the whole partner keeps the id and then shows "Deleted channel". See "Decisions for the owner".
5. Three expectations of the chip's address stand in tests outside the named files, and were changed with it: `CorrelatedAlertGroups.test.tsx`, `dashboard/AlertsFeed.links.test.tsx`, `organizations/record/OrgOverviewTab.test.tsx`.
6. `AlertDetailPage.psaTicket.test.tsx` mocked an answer that the route does not give (`status`); it has the real one now (`result`, `data`).
7. `EscalationPoliciesSection.tsx` needed no change.
8. While a request for a PSA ticket of a row is being sent, the other actions of that row wait too, as for every other action of a row. In the tab of the device only the ticket button waits.

## What to look at in a browser

Nothing was looked at in a browser here.

1. Tickets in the PSA (external mode), a person with `tickets:write`, one active and one resolved alert. /alerts, menu of each row: the active one has "Create PSA ticket", the resolved one has no ticket entry, neither says "Create ticket".
2. The same, press it on the active one: the row waits, then "PSA ticket requested". Press it again: it says that there is a ticket or what state the earlier request has.
3. Native mode: the menu of a row says "Create ticket" and opens the form, as before.
4. External mode, device page, Alerts tab, a device with an active, an acknowledged and a resolved alert: "Create PSA ticket" on the first two. At 390, 1024 and 1280 px the buttons wrap and nothing is pushed sideways.
5. Native mode, the same tab: "Create ticket" greys out between the press and the form.
6. /alerts/:id of an active alert in external mode: after the request the external ticket stands on the page without a reload.
7. Two organizations, a partner-wide rule that sends to the channel of one of them. /alerts/delivery with "All organizations": the rule names the channel, not "Deleted channel". The search finds the rule by that name.
8. Delete a channel of an organization that a partner-wide rule names: the rule then says "Deleted channel", and "No live channels" when it was its only one.
9. An organization with its own "Everything else" row and a partner default with such channels: "Use partner default" names them the same way.
10. A partner's channel used by a rule of a suspended organization. Delete question: "1 routing rule that you cannot see loses this channel."
11. An assistant's request to remove software from 12 devices, on Action approvals and in the chat: 10 names as links, "and 2 more", "Show all". A long name wraps and is whole.
12. An alert about a SaaS workload of a third-party backup provider: the chip opens the health list with the source set to the provider.

## What the next waves must know

- `rail=routing` answers `missingChannelIds` on every rule, inherited ones too. `GET /alerts/channels/:id/routing-impact` answers `hiddenRules`.
- `useUnlistedChannels` serves rules and policies. All names arrive together; until then, and when one cannot be read, it says "unknown". A live channel can therefore read "Unknown" for a moment.
- The form of a routing rule (`components/alerts/delivery/RoutingRuleDrawer.tsx`, not in this package) has boxes only for the channels in the list. A channel of the rule that the list does not hold is kept when the form is saved, but is not shown. To show it, as the form of a policy does:
  - `RoutingRuleDrawer`: a property `unlisted?: (id: string) => UnlistedChannel`, and after `{channels.map(…)}` the block that `EscalationPolicyDrawer.tsx` has after its own, over `values.channelIds` that are not in `channels`, with `toggle('channelIds', id)`.
  - `RoutingSection`: `const drawerRule = drawer.kind === 'rule' ? drawer.rule : drawer.kind === 'default' ? drawer.row ?? drawer.prefillFrom : null;` and `unlisted={(id) => (drawerRule && isDeleted(drawerRule, id) ? 'deleted' : unlistedName(id))}`.

## Release note

**Create PSA ticket** now stands on a device's Alerts tab too, and the alert list offers it under that name and for open alerts only, as the alert's page does. Routing rules now call a channel deleted only when it is, and deleting a channel tells you how many rules out of your sight lose it. Devices in a software removal request are links, and an alert about a SaaS backup opens the provider's rows in backup health.

## Decisions for the owner

1. **Should deleting an organization's channel say that partner-wide rules still name it?** Today the delete leaves those rules as they are, and they show "Deleted channel" afterwards. Recommended: a sentence in the question with their number, and no change to the rules.
2. **Should the question warn when a rule out of sight is left with no channel at all?** It now says only that the rule loses the channel. Recommended: yes, a second number later; the rules in sight already have this warning.
3. **Should the form of a routing rule show the channels that the list does not hold?** Recommended: yes, with the lines above.

## Checks

| Check | Result |
|---|---|
| `cd apps/api && npx vitest run src/routes/alerts src/services/delivery` | 52 files, 679 tests passed |
| `npx vitest run contract` in `apps/api` | 296 files passed; 9,716 tests passed, 3 skipped |
| Integration, with a database: `routingMissingChannels`, `notificationChannelImpact`, `escalationMissingChannels`, `deliveryResolution` | 4 files, 33 tests passed |
| `npx tsc --build tsconfig.src.json`, then `npx tsc --build tsconfig.tests.json` in `apps/api` | both clean |
| Web: every test of the changed folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads the source from disk | 1,070 of 1,070 files passed (the web has 3,602); 18,833 tests passed, 1 todo |
| `pnpm pre-pr` (lint of the changed files and `astro check` are part of it) | 73 passed, 0 failed, 0 skipped |

After the integration, contract and first API unit runs, one type in `services/delivery/inheritedRails.ts` was widened (no change at run time), because the first typecheck refused it. After that the two changed unit files (33 tests), both halves of the typecheck and `pnpm pre-pr` were run again; the integration and contract tests were not.

### Seen red first

- API unit: 2 tests, without `missingChannelIds` and `hiddenRules` in the answer. Integration: 4 tests, for the same reason (two organizations of one partner, one of them suspended, and a second partner).
- A1, A2, A3: 20 tests; the menu said "Create ticket", the tab had no PSA button, the page said "requested" for a ticket that was there already, the native button did not wait.
- A4, A5, A6 in the web: 10 tests; "Deleted channel" for live and for unknown channels, no sentence about rules out of sight.
- A7, A8: 10 tests; no links on the names, the address `/backup`.
- Green from the start, as a guard only: no second read of the tickets after a failed request; no ticket in native or "off" mode or without the permission; names as text without `devices:read`; no sentence when the number is 0 or missing.

### Refused calls

None.

### Not verified

- Nothing was looked at in a browser, and no PSA was asked for a ticket.
- `e2e-tests/tests/org-subject-alerts.spec.ts` was changed, not run. No other spec uses a changed control.
- The whole API unit suite, the other web tests and the full integration shards: left to CI.
- The translations were written here and not read by native speakers.

## Review

Review run: in-session reviewer subagent

Four findings, none of high severity. Fixed: a sentence in the docs that promised more than the delete question says; two tests of "Unknown" that could pass before the answer was in; the sentence about rules out of sight, which began with "Also" even when it stood alone. Not changed: a rule out of sight that is left empty has no warning of its own (decision 2), and "Unknown" for a moment while names are read (as with policies).

## Pull request text

Title: `fix(alerts): the PSA ticket everywhere an alert stands, channels called deleted only when they are, and links in a removal request`

~~~markdown
## Summary

- **PSA ticket:** with tickets in the PSA, an alert offers **Create PSA ticket** in the menu of its row, in the side panel, on its own page and, new, on the **Alerts** tab of its device. One hook and one condition decide everywhere: active and acknowledged alerts only. The alert's page also shows the ticket after the answer that there is one already.
- **Deleted channels:** a routing rule says "Deleted channel" only for a channel that no longer exists. The live channel of one organization, which the view of all organizations does not list, shows its name; one that cannot be read shows "Unknown". `GET /alerts/delivery/rails?rail=routing` carries `missingChannelIds` on each rule.
- **Deleting a channel:** the question says how many routing rules out of sight lose the channel (`hiddenRules` in the answer of `routing-impact`).
- **Removal requests:** each device in a request to remove software is a link to its page, in Action approvals and in the chat.
- **SaaS backup alerts:** the chip of such an alert opens the health list of Backup with the rows of the providers.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration; the two API fields are additions, and the web reads an answer without them.

**Blast radius:** alert ticket actions, the Routing and Channels sections of Alerts > Delivery, the device list of a removal request.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, each seen failing first
- [x] Existing tests pass (the sets below; the rest is left to CI)
- [ ] Manual testing

| Check | Result |
|---|---|
| `cd apps/api && npx vitest run src/routes/alerts src/services/delivery` | 52 files, 679 tests passed |
| `npx vitest run contract` in `apps/api` | 296 files passed; 9,716 tests passed, 3 skipped |
| Integration, with a database: `routingMissingChannels`, `notificationChannelImpact`, `escalationMissingChannels`, `deliveryResolution` | 4 files, 33 tests passed |
| `npx tsc --build tsconfig.src.json`, then `npx tsc --build tsconfig.tests.json` in `apps/api` | both clean |
| Web: every test of the changed folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads the source from disk | 1,070 of 1,070 files passed (the web has 3,602); 18,833 tests passed, 1 todo |
| `pnpm pre-pr` (lint of the changed files and `astro check` are part of it) | 73 passed, 0 failed, 0 skipped |

### Not verified

- Nothing was looked at in a browser; no PSA was asked for a ticket.
- `e2e-tests/tests/org-subject-alerts.spec.ts` has the new address of the chip and was not run.
- The whole API unit suite, the rest of the web suite and the full integration shards were not run; CI does.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] `docs/agents/ui-coherence.md`, section 6: list, record and settings pages that exist already. Shared parts: `ActionMenu`, `DeviceName`/`EntityLink`, `MissingValue`, `ConfirmDialog`, `runAction`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mi4AabGSnyhzickGtk
~~~

## Per point

- A1: closed
- A2: closed
- A3: closed
- A4: closed
- A5: closed
- A6: closed
- A7: closed
- A8: closed

# `/alerts/delivery`: Delivery

- Component: `components/alerts/DeliveryPage.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: The real test message of each channel type; the per-type fields of the channel form beyond the address fields; phone width. Roles: read in code only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: no device, network asset, ticket or alert rows | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Every save, delete or test replaces all three lists with "Loading", and the search, type filter and page of the channel list start over.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/delivery/useDeliveryResource.ts:14` drops the rows on each reload, `components/alerts/DeliveryPage.tsx:27` reloads all three lists, and the sections are mounted only after success (`components/alerts/DeliveryPage.tsx:38`, `components/alerts/DeliveryPage.tsx:54`), so `components/alerts/NotificationChannelList.tsx:176` loses its state. Verified in code.
- Cost: B. Size: S.
- Fix: Keep the last rows while a reload runs. Filed: . Fixed: .

### F2. A Slack, Teams, webhook or PagerDuty channel can be submitted without its address or key; the form says nothing, and only the server refuses it.
- Rule: 9. Mark: Partial.
- Evidence: `components/alerts/NotificationChannelForm.tsx:70` to `components/alerts/NotificationChannelForm.tsx:125` (the checks) and `components/alerts/NotificationChannelForm.tsx:371` and `components/alerts/NotificationChannelForm.tsx:434` (two of the fields, without an error text). Verified in code.
- Cost: B. Size: S.
- Fix: Check the address or key in the form and say it at the field. Filed: . Fixed: .

### F3. Save in the routing and escalation drawers is disabled without a word on what is missing.
- Rule: 9. Mark: Partial.
- Evidence: `components/alerts/delivery/RoutingRuleDrawer.tsx:58`, `components/alerts/delivery/RoutingRuleDrawer.tsx:145`, `components/alerts/delivery/EscalationPolicyDrawer.tsx:70`, `components/alerts/delivery/EscalationPolicyDrawer.tsx:150`. The steps of an escalation policy do show their errors; the empty name does not. Verified in code.
- Cost: B. Size: S.
- Fix: Leave Save enabled and show the missing fields, or name them in the title. Filed: . Fixed: .

### F4. A routing rule for certain sites shows only how many, not which.
- Rule: 5. Mark: Partial.
- Evidence: `components/alerts/delivery/RoutingSection.tsx:211`. Verified in code.
- Cost: B. Size: S.
- Fix: The site names as links. Filed: . Fixed: .

### F5. The preview names a skipped channel by its id.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/delivery/DeliveryPreview.tsx:65`. Verified in code.
- Cost: B. Size: S.
- Fix: Resolve the name; the API returns only the id and the reason, so it comes from the loaded channels. Filed: . Fixed: .

### F6. A person without access sees a general load error, not the no-permission state.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/delivery/useDeliveryResource.ts:17`. Verified in code.
- Cost: B. Size: S.
- Fix: The forbidden state of S1 (`shared/list/ListStates.tsx` has one, `shared/AccessDenied.tsx`). Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a refused part shows the no-access state under its own heading with no Retry, and one state for the page when all three are refused.

### F7. The palette does not find this page by its name, and "channels" leads to a different page.
- Rule: 11. Mark: Fail.
- Evidence: `components/layout/Sidebar.tsx:308` has only `/alerts`; `lib/__tests__/baselines/no-orphan-pages.txt:16`. A search for `delivery` in `lib/paletteIndex.ts` found nothing; "channels" is a word for the Notifications tab of Partner Settings (`lib/paletteIndex.ts:97`). Verified in code.
- Cost: B. Size: M.
- Fix: `lib/paletteIndex.ts` lists sidebar pages and Partner Settings tabs only; it needs entries for the tabs of a page. Filed: . Fixed: .

### F8. The open rule, policy or channel and the channel filters are not in the URL.
- Rule: 12. Mark: Fail.
- Evidence: `components/alerts/delivery/RoutingSection.tsx:29`, `components/alerts/delivery/EscalationPoliciesSection.tsx:16`, `components/alerts/NotificationChannelList.tsx:176`. Only the preview writes the hash, and it writes all of it (`components/alerts/delivery/DeliveryRuleSetPreview.tsx:31`). Verified in code.
- Cost: B. Size: M.
- Fix: `lib/hashParams.ts` with one key per open record. Filed: . Fixed: .

### F9. Severities in a rule are raw values, and the breadcrumb is in English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/alerts/delivery/RoutingSection.tsx:209`, `pages/alerts/delivery.astro:9`. Verified in code.
- Cost: C. Size: S.
- Fix: The severity labels that the drawer uses (`components/alerts/delivery/RoutingRuleDrawer.tsx:90`); a translated breadcrumb. Filed: . Fixed: .

### F10. The badge for "all organizations" is written by hand in four places.
- Rule: 10. Mark: Partial.
- Evidence: `components/alerts/DeliveryPage.tsx:46`, `components/alerts/delivery/RoutingSection.tsx:110`, `components/alerts/delivery/EscalationPoliciesSection.tsx:57`, `components/alerts/NotificationChannelList.tsx:336`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/ScopeBadge.tsx`. Filed: . Fixed: .

### F11. The page heading is drawn by hand, not with `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/alerts/DeliveryPage.tsx:36`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/PageHeader.tsx`. Filed: . Fixed: .

### F12. A channel is edited and deleted in hand-written panels, while a rule on the same page uses `Drawer` and `ConfirmDialog`.
- Rule: 14. Mark: Partial.
- Evidence: `components/alerts/delivery/ChannelsSection.tsx:308`, `components/alerts/delivery/ChannelsSection.tsx:361`, `lib/__tests__/baselines/no-fixed-inset-overlay.txt:13`; the rule: `components/alerts/delivery/RoutingSection.tsx:172`, `components/alerts/delivery/RoutingSection.tsx:185`. Verified in code.
- Cost: C. Size: S.
- Fix: `Dialog` for the form and `ConfirmDialog` for the delete. Filed: . Fixed: .

### F13. The empty list of escalation policies does not say what to do next.
- Rule: 15. Mark: Partial.
- Evidence: `components/alerts/delivery/EscalationPoliciesSection.tsx:46`. Verified in code.
- Cost: C. Size: S.
- Fix: `shared/EmptyState.tsx` with a next step. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: `EmptyState` with the "New escalation policy" action.

### F14. Channels and escalation policies named in a rule are plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/alerts/delivery/RoutingSection.tsx:42`, `components/alerts/delivery/RoutingSection.tsx:45`, `components/alerts/delivery/RoutingSection.tsx:126`. Verified in code.
- Cost: C. Size: M.
- Fix: A link that opens the record on this page. Needs the open record in the URL. Filed: . Fixed: .

### F15. Channels have a search and a type filter of their own; routing rules and escalation policies have none.
- Rule: 6. Mark: Partial.
- Evidence: `components/alerts/NotificationChannelList.tsx:176`; a search for `<input` and `filter` in `components/alerts/delivery/RoutingSection.tsx` and `components/alerts/delivery/EscalationPoliciesSection.tsx` found no control. Verified in code.
- Cost: C. Size: M.
- Fix: The generic filter bar (F1a). No wave mounts it here. Filed: . Fixed: .

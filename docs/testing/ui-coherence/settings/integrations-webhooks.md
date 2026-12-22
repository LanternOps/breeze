# `/integrations/webhooks`: Webhooks

- Component: `components/webhooks/WebhooksPage.tsx`, `components/webhooks/WebhookList.tsx`, `components/webhooks/WebhookDeliveryHistory.tsx`, `components/webhooks/WebhookForm.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real delivery, where the names of the events come from, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | n/a (one search field and one status filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). On its own route; inside `/integrations` it has the panel header. `components/webhooks/WebhooksPage.tsx:473-479`.
- 9, state that is not in the address (rule 12). Only the owner filter is in the address, not the open webhook, the search or the status. `components/webhooks/WebhooksPage.tsx:65-78`; `components/webhooks/WebhookList.tsx:96-99`.
- 10, rows without their organization (rule 10). `components/webhooks/WebhookList.tsx:190-201`; `apps/api/src/routes/webhooks.ts:184-200`.
- 11, names that are plain text (rule 2). `components/webhooks/WebhookList.tsx:190-201`.
- 12, no sorting, no pages (rule 13). `components/webhooks/WebhookList.tsx:191-222`; `components/webhooks/WebhookDeliveryHistory.tsx:128-150`.
- 14, not found by common words (rule 11). "webhooks" opens the notifications of Partner Settings. The page also has a second home, as a tab of `/integrations`. `lib/paletteIndex.ts:97`; `lib/settingsCatalog.ts:128`; `components/integrations/IntegrationsPage.tsx:829-830`.
- 15, "This organization only" without a picker (rule 10). It is also the choice the form starts with. `components/webhooks/WebhookForm.tsx:128-134,218-236`; `components/webhooks/WebhooksPage.tsx:322-330`; `apps/api/src/routes/webhooks.ts:624-634`.

## Findings

### F1. The help says a test "sends a sample payload for the selected event", but every test sends the same fixed message, so a receiver built against it breaks on the first real event.

- Rule: 9. Mark: Fail.
- Evidence: `components/webhooks/WebhooksPage.tsx:187-196,550-556`; `apps/api/src/routes/webhooks.ts:964-980`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: correct the text; a real sample per event can follow. Filed: . Fixed: .

### F2. For a webhook that covers all organizations, the Organization column of the history shows a raw ID.

- Rule: 2. Mark: Partial.
- Evidence: `components/webhooks/WebhookDeliveryHistory.tsx:158-161`; `apps/api/src/routes/webhooks.ts:250-287`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: return the name and use `EntityLink`. Filed: . Fixed: .

### F3. Deliveries older than 90 days (by default) are deleted; the page then says "No delivery attempts yet" while the row still counts successes and failures.

- Rule: 15. Mark: Partial.
- Evidence: `components/webhooks/WebhookDeliveryHistory.tsx:141-146`; `components/webhooks/WebhookList.tsx:295-303`; `apps/api/src/jobs/webhookDeliveryRetention.ts:54-57`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the period in the empty text. Filed: . Fixed: .

### F4. Only the first 50 webhooks load; the page says "x of 50 webhooks" and the search does not look further.

- Rule: 13. Mark: Partial.
- Evidence: `components/webhooks/WebhooksPage.tsx:95-101`; `components/webhooks/WebhookList.tsx:103-117`; `apps/api/src/routes/webhooks.ts:50-57,565-592`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: search and pages on the server. Filed: . Fixed: .

### F5. Only the newest 50 deliveries load, and the count line does not say there may be more.

- Rule: 13. Mark: Partial.
- Evidence: `components/webhooks/WebhooksPage.tsx:113-119`; `components/webhooks/WebhookDeliveryHistory.tsx:120-126`; `apps/api/src/routes/webhooks.ts:900-940`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: "Load more" and the real total. Filed: . Fixed: .

### F6. A delivery that waits for another try is shown as plain "Pending", without the number of tries or the next one, though the API returns both.

- Rule: 15. Mark: Partial.
- Evidence: `components/webhooks/WebhookDeliveryHistory.tsx:26-50`; `apps/api/src/routes/webhooks.ts:278-287`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the try and the next time. Filed: . Fixed: .

### F7. Test and Retry are offered on a disabled webhook and are always refused.

- Rule: 9. Mark: Fail.
- Evidence: `components/webhooks/WebhookList.tsx:310-327`; `components/webhooks/WebhookDeliveryHistory.tsx:179-187`; `apps/api/src/routes/webhooks.ts:964-970,1058-1064`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: disable both and give the reason. Filed: . Fixed: .

### F8. A refused Retry replaces the whole delivery history with an error panel.

- Rule: 15. Mark: Partial.
- Evidence: `components/webhooks/WebhooksPage.tsx:409-413,579-589`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message only. Filed: . Fixed: .

### F9. Testing a webhook reloads the page and clears the search and the status filter.

- Rule: 12. Mark: Fail.
- Evidence: `components/webhooks/WebhooksPage.tsx:198-203,416-425`; `components/webhooks/WebhookList.tsx:96-99`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: refresh quietly. Filed: . Fixed: .

### F10. Events read "Device online" in the form but `device.online` in the list and the history.

- Rule: 4. Mark: Partial.
- Evidence: `components/webhooks/WebhookList.tsx:244-254`; `components/webhooks/WebhookDeliveryHistory.tsx:157`; `components/webhooks/WebhooksPage.tsx:158-164`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one label map. Filed: . Fixed: .

### F11. The empty list says "No webhooks found." for none and for no match, with no next step.

- Rule: 15. Mark: Partial.
- Evidence: `components/webhooks/WebhookList.tsx:204-209`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with "New webhook". Filed: . Fixed: .

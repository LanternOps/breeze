## State
Finished

# What a person who does not work in English is told when the server says no

Read at `82465f199d` (`origin/fix/shared-parts-joined-69`). No product code is changed. `W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`.

## In short

- A press in the web can meet about **3,370 refusals** with a fixed status (401 and 403 left out). About **2,830 of them (84 %) reach a German in English.**
- About 1,070 carry a fixed code. Only 152 are translated by `errors.json`; for 339 the caller has words of its own. 635 carry a code and still come in English.
- Most pages already have a good translated sentence ("Die Zahlung konnte nicht erfasst werden."). `L/lib/apiErrorMessage.ts` uses it only when the server says nothing. The server's English always wins over it.
- **Smallest first step:** one web file and one change in `runAction`. If nothing is translated, the page's own sentence is the headline and the server's English the small second line. Zod's default words are translated by pattern. I tried it: every English case I ran again led with German, and 3,572 of 3,574 tests passed. The two failures are the language guards, because I had written the words in German only.
- That step makes the headline German but does not give the reason in German. The reason needs a code and words (packages 2 to 4).

## How this was measured, and how sure it is

- **List:** a script read the syntax tree of the API and the web, joined refusals with routes, and routes with the web's calls (2,004 of 2,056 calls matched). The link from route to service follows calls four deep, so it **counts too many** rather than too few. It missed the alert buttons (`W/alerts/useAlertActions.ts:79` builds its address from a variable). Read the totals as "about". I read a random 30 rows for plausibility and did not open each in the code.
- **Browser:** the built web in German, real pages, real buttons, and **an answer put in by the test**. It shows what the web does with an answer; that the API sends it is from reading the code. No API was running.
- Checking those answers against the code showed four wrong ones. They are corrected below: "Ticket not found" and "User not found" do carry a code on the usual path; the patch scan has no rate limit; the 503 I used on policy delete is not one that route sends itself.
- "How often a person meets it" is my judgement. There are no usage numbers in the repository.

---

# Part 1. The way of a refusal

| Way | What wins, in this order | Changing calls |
|---|---|---|
| `runAction` (`L/lib/runAction.ts:174-220`) | 1. the caller's `friendly()`; 2. `errors:<code>`; 3. **the server's text with its details**; 4. the page's `errorFallback` | 760 of 1,024, 243 of them with `friendly` |
| Helper functions in `L/lib/api` | mostly wrapped by the caller's `runAction`, so the same | 91 |
| `body.error` read by hand | the server's text, else the page's sentence; codes are never translated | 41 |
| `extractApiError` directly | the server's text; codes are never translated | 35 |
| The page's own sentence only | the page; the reason is lost | 30 |
| `apiErrorMessage` directly | as steps 2 to 4 of `runAction` | 3 |
| Other (streams, uploads, background) | differs | 64 |

All uses, reading included: `runAction` 1,016 calls in 509 files, `handleActionError` 510, `extractApiError` 100, `friendlyFetchError` 63, `reportActionError` 18, `apiErrorMessage` 9, `failedAnswerText` 7.

Special cases inside `runAction`:
- `CONFLICT` has a translation, but it is skipped when the server's text looks like a sentence (`L/lib/apiErrorMessage.ts:15`). So **every `CONFLICT` with a proper sentence is English by design.**
- A 400 from zod without a code: the English field text is the strong line, and the translated "Korrigieren Sie die ungültigen Werte…" is the small one.
- The API never reads the person's language, so it cannot translate by itself.

About 81 % of the English refusals pass only through `runAction` or a helper. One change there reaches them.

# Part 2. The list in numbers

| | Count |
|---|---|
| Refusals in the API, all kinds | 13,749 |
| Reachable by a press, fixed status, without 401/403 | 3,374 |
| … with a fixed code / code set at run time / no code | 1,070 / 305 / 1,999 |
| … translated by `errors.json` | 152 |
| … the calling page has words for the code | 339 |
| … the page shows its own sentence | 49 |
| **… reach a person in English** | **2,834** |
| English ones with fixed text / different sentences | 2,294 / 1,352 |
| English ones that are a bare word (`not_found`, `above_partner_ceiling`, `not_running`) | 73 |
| Also: thrown errors whose status is set where they are caught | 1,029 (523 with a code) |

- **English ones by status:** 400: 973, 404: 769, 409: 568, 500: 197, 422: 107, 503: 106, 429: 34, 502: 29, 413: 13, 410: 10, 415: 9.
- **Codes:** 545 different ones are reachable, 53 are in `errors.json`, 322 are known somewhere in the web. **133 are known to the web, but not at the button that meets them.**
- **One code for many reasons:** `INVALID_STATE` 67 sentences, `NOT_FOUND` 26, `INVALID_INPUT` 10, `CONFLICT` 9, `CURRENCY_MISMATCH` 9, `CONCURRENT_MODIFICATION` 6. A translation of such a code cannot say what to do.
- **Most refusals by page:** integrations 188, quote 149, ticket 128, invoice 118, organization settings 109, alerts 106, backup 105, device 101.
- **Most refusals without a code by API file:** `routes/backup` 139, `routes/devices` 91, `services/ticketService.ts` 55, `routes/configurationPolicies` 53, `routes/softwareUploads.ts` 53, `routes/discovery.ts` 51.

---

# Part 3. The forty that matter

Most frequent first. "Seen" = looked at in German in the browser. Helps = does the English sentence say what to do. New codes are proposals, in *italics*.

| # | Page, button | Said today | Code | Seen in German | Helps | Better English |
|---|---|---|---|---|---|---|
| 1 | Any, e.g. ticket, priority | Internal Server Error | none | English | no | (the page's own sentence) "The priority was not changed. Try again." |
| 2 | Organization, Contacts, Save | Email: Invalid email address | none | English, German only small | half | At the field: "This is not a valid email address." |
| 3 | Contacts, Import, Preview | Email: Invalid email address (for rows 1 and 4, no row named) | none | English | no | "Row 1, Email: this is not a valid email address." |
| 4 | Ticket, any change | Ticket was modified concurrently | CONCURRENT_MODIFICATION | English | no | "Someone else changed this ticket. Reload it and try again." |
| 5 | Ticket, status | Cannot transition ticket from closed to pending | INVALID_TRANSITION | English | no | "A closed ticket cannot be set to Pending. Reopen it first." |
| 6 | Ticket, assignee | Assignee is not eligible for this ticket | ASSIGNEE_NOT_ELIGIBLE | English | no | "This person cannot work on this ticket. Choose someone else." |
| 7 | Alert, Acknowledge | Alert is already acknowledged | none → *ALERT_ALREADY_ACKNOWLEDGED* | English | half | "Someone has already acknowledged this alert. Reload to see who." |
| 8 | Alert, Resolve | Alert is already resolved | none → *ALERT_ALREADY_RESOLVED* | English | half | "This alert is already resolved. Nothing more to do." |
| 9 | Device, Connect desktop | Device is not online | none → DEVICE_OFFLINE (has words) | English | half | "This device is offline. Try again when it is online." |
| 10 | Device, Connect desktop | Maximum concurrent sessions reached for this user | none → *SESSION_LIMIT_USER* | English | no | "You have 5 remote sessions open, which is the limit. Close one first." |
| 11 | Ticket, Send reply, ticket gone | Ticket not found | NOT_FOUND | "Nicht gefunden" (from reading) | no | "This ticket no longer exists. It may have been deleted or merged." |
| 12 | Team, Remove | User not found | NOT_FOUND | "Nicht gefunden" (from reading) | no | "This person is no longer on your team. Reload the list." |
| 13 | Any, server under load | Server busy; retry later | DB_POOL_SATURATED | from reading; another 503 text was English | yes | "Breeze is busy right now. Wait a moment and try again." |
| 14 | Ticket, delete comment | Comment not found or already deleted | none → *COMMENT_GONE* | English | half | "This comment was already deleted." |
| 15 | Ticket, send AI draft | Draft was already consumed or discarded | none → *DRAFT_GONE* | English | no | "This draft was already sent or discarded. Reload the ticket." |
| 16 | Quote, edit or delete | Quote is not a draft | NOT_A_DRAFT | English | no | "This quote was already sent, so it cannot be changed. Use Revise to make a new version." |
| 17 | Quote, Send | Add at least one item before sending | QUOTE_EMPTY | English | yes | keep |
| 18 | Quote, Accept on behalf | This quote has expired and can no longer be accepted | QUOTE_EXPIRED | English | half | "This quote has expired. Use Revise to make a new version." |
| 19 | Invoice, Record payment | Payment exceeds balance | OVERPAYMENT | English | half | "The payment is more than what is still open. Someone may have recorded one already. Reload the invoice." |
| 20 | Invoice, Void | This invoice has 120.00 EUR of payments applied to it. Remove those payments first… | INVOICE_HAS_PAYMENTS | English | yes | keep; needs amount and currency as values |
| 21 | Invoice, Reverse payment | This payment came from QuickBooks; reverse it in QuickBooks instead | PROVIDER_OWNED_PAYMENT | English | yes | keep; needs the provider's name as a value |
| 22 | Invoice, due date | Due date can only be changed on an open issued invoice | INVALID_STATE → *DUE_DATE_NOT_CHANGEABLE* | English | half | "The due date can be changed only while the invoice is sent and not fully paid." |
| 23 | Contract, Save | auto-renew requires an end date and renewal term | none → *RENEWAL_NEEDS_TERM* | English | half | "To renew automatically, enter an end date and a renewal term." |
| 24 | Organizations, Add | That organization slug is already in use | CONFLICT → *ORG_SLUG_TAKEN* | English | half | "Another organization already uses this short name. Choose a different one." |
| 25 | Team, Invite | User already exists in this scope | CONFLICT → *USER_ALREADY_MEMBER* | English | no | "This person is already on your team." |
| 26 | Catalog, Save item | An item with this SKU already exists | DUPLICATE_SKU | English | yes | "Another item already has this SKU. Use a different one." |
| 27 | Custom fields, Save | A custom field with key "asset_tag" already exists for this owner | field-key-duplicate | English | half | "There is already a field with the key asset_tag. Choose another key." |
| 28 | Devices, Add network asset | An asset with this IP already exists in this organization | none → *ASSET_IP_TAKEN* | English | yes | "This organization already has an asset with this IP address." |
| 29 | Site, Policies, Assign | This policy is already assigned to this target at this level | none → *POLICY_ALREADY_ASSIGNED* | English | half | "This policy is already assigned to this site." |
| 30 | Device groups, Delete | Cannot delete group with child groups | none → *GROUP_HAS_CHILDREN* | English | half | "This group contains other groups. Move or delete them first." |
| 31 | Scripts, Delete | Cannot delete script with active executions | ACTIVE_EXECUTIONS | English, after the 20 s undo time | half | "This script is running on 2 devices. Wait until it is done, then delete it." |
| 32 | Script, Save | Cannot narrow this script's scope while it is referenced by automation, patch, or configuration policies… | none → *SCRIPT_IN_USE_BY_POLICIES* | English | half | "Policies for other organizations use this script. Remove it from them first, or keep it for all organizations." |
| 33 | Script, Save | Name: Too big: expected string to have <=255 characters | none | English | no | At the field: "At most 255 characters." |
| 34 | Device, Decommission | Device is already decommissioned | none → *DEVICE_ALREADY_DECOMMISSIONED* | English | half | "This device was already decommissioned. Reload the page." |
| 35 | Device, cancel waiting action | Command is not pending | none → *COMMAND_NOT_WAITING* | English | no | "This action already started or is done, so it cannot be cancelled." |
| 36 | Device, Restore or Delete | Device is busy: another operation is currently modifying it. Try again in a moment. | none → *DEVICE_BUSY* | from reading | yes | keep the last sentence only: "This device is being changed right now. Try again in a moment." |
| 37 | Enrollment keys, Create | Rate limit exceeded | none → RATE_LIMITED (has words) | English | no | "Too many requests. Try again in a minute." |
| 38 | Catalog, item picture | Image too large (max 5 MB) | none → *IMAGE_TOO_LARGE* | English | yes | "This picture is larger than 5 MB. Choose a smaller one." |
| 39 | API keys, Revoke | API key is already revoked | none → *API_KEY_ALREADY_REVOKED* | English | half | "This key was already revoked. Nothing more to do." |
| 40 | Ticket categories, Save | Parent category not found | none → *PARENT_CATEGORY_GONE* | English | half | "The category above this one no longer exists. Choose another." |

**Sources, by row.**
1 `A/index.ts:1454` · 2 `A/services/contacts/schemas.ts` · 3 `A/routes/orgContacts.ts:269,285` · 4, 5, 6 `A/services/ticketService.ts:779,2002,723` · 7, 8 `A/routes/alerts/alerts.ts:1169,1218` · 9, 10 `A/routes/remote/sessions.ts:250,306` · 11 `A/routes/tickets/tickets.ts:967` · 12 `A/routes/userMembers/manage.ts:252` · 13 `A/middleware/dbSaturationResponse.ts:41` · 14, 15 `A/services/ticketService.ts:4284,3973` · 16 `A/services/quoteService.ts:460` · 17 `A/services/quoteLifecycle.ts:444` · 18 `A/services/quoteAcceptService.ts:264` · 19 `A/services/autopay/reservation.ts:92` · 20, 21, 22 `A/services/invoiceService.ts:2984,2706,1045` · 23 `A/services/contractService.ts:1285` · 24 `A/routes/orgs.ts:2448` · 25 `A/routes/userMembers/invite.ts:679` · 26 `A/services/catalogService.ts:216` · 27 `A/services/customFields/writeErrors.ts:54` · 28 `A/routes/devices/network.ts:441` · 29 `A/routes/configurationPolicies/assignments.ts:165` · 30 `A/routes/groups.ts:998` · 31 `A/services/scriptWrite.ts:510` · 32, 33 `A/routes/scripts.ts:949,228` · 34, 36 `A/routes/devices/core.ts:2311,2486` · 35 `A/routes/devices/commands.ts:1349` · 37 `A/middleware/userRateLimit.ts:37` · 38 `A/routes/catalog/catalog.ts:96,108` · 39 `A/routes/apiKeys.ts:805` · 40 `A/routes/ticketCategories.ts:227`.

**Already good in German, seen:** time entry already billed, time entry changed by someone else, ticket status name taken, backup of an offline device, restart already waiting, invoice mail refused. All of them have a code for exactly one reason, and words. That is the pattern to copy.

**Stopped by the web with a German reason before the API is asked, seen:** role that still has users, site that still has devices, ticket attachment over 10 MB.

---

# Part 4. Field errors

What happens when the API refuses a field the form let pass:

1. **No field is marked, as a rule.** The text comes as a toast; on the contact form it even covers the email field it complains about. Only about seven places put the server's answer on the field: `W/settings/ChangeEmailDialog.tsx:171`, `W/settings/OrgAiBudgetSettings.tsx:56`, `W/settings/partnerSettings/usePartnersMeUnit.ts:252`, `W/settings/portalAccess/PortalAccessPolicyForm.tsx:161`, `W/settings/aiAgents/agentErrors.ts:95`, `W/billing/billingDefaultsValidation.ts:31`, `W/contracts/manualQuantity.ts:13`.
2. **The words are zod's own English:** "Too big: expected string to have <=255 characters", "Too small: expected number to be >0", "Invalid input: expected string, received undefined", "Invalid option: expected one of "a"|"b"". About 9,900 rules rely on them (approximate count); only about 720 have a sentence of ours, in English too. (`String must contain at least 1 character(s)` from the brief is the wording of the older zod and no longer comes.)
3. **The field name is the name in the code, made readable, in English** (`L/lib/apiError.ts`, `humanizeFieldPath`): `dueDate` → "Due date", `timeoutSeconds` → "Timeout seconds". The form beside it says "E-Mail-Adresse", the toast says "Email".
4. **Raw names do come through** when a sentence of ours contains them: "subject is required unless a formId is provided" (`packages/shared/src/validators/tickets.ts:121`), "defaultAssigneeUserId must be an active member of your partner…" (`A/routes/orgs.ts:1365`).
5. **Row numbers are dropped.** `rows.0.email` and `rows.3.email` become one "Email: Invalid email address".

Forms that let pass what the API refuses, confirmed in the code:
- **Contact** (`W/settings/ContactsCard.tsx:763-800`): the email field is `type="email"`, but Save is a plain button (`:873`), so the browser never checks it. Phone and mobile have no length limit; the API allows 64 characters.
- **Script** (`W/scripts/ScriptFormSchema.ts:39`): the name has no upper limit; the API allows 255.
- **Contact import** (`W/organizations/BulkContactImport.tsx:210`): rows are sent unchecked.
- In the other direction, the ticket subject is limited in the web (`W/tickets/ticketDraft.tsx:98`), so that refusal is not met there.

610 components have inputs; 207 files use `maxLength` at all.

---

# Part 5. Faults by cause, worst for a person's day first

### A. The server's English beats the page's translated sentence
- **Where:** `L/lib/apiErrorMessage.ts:12-20`, used at `L/lib/runAction.ts:177`.
- **See it:** German, invoice, record a payment that is refused: "Payment exceeds balance", although the page has "Die Zahlung konnte nicht erfasst werden."
- **How sure:** certain, seen on over 30 buttons.
- **Smallest repair (tried):** if the language is not English and nothing is translated, headline = the page's sentence, `detail` = the server's text. The toast already has a second line (`W/shared/Toast.tsx:18`).
- **Risk:** `friendly()` receives the message as its second argument, and some pages show `ActionError.message` inside the page. Both would then get the page's sentence without the reason. Hand on `detail` in `ActionError` as well.

### B. "Internal Server Error" is shown as a message
- **Where:** `L/lib/apiErrorMessage.ts` does not filter it, `L/lib/failedAnswerText.ts:7` does.
- **See it:** any 500, in English too. 197 of the English refusals are 500s.
- **How sure:** certain, seen.
- **Smallest repair (tried):** use `textForPeople` from `failedAnswerText.ts`. After it: "Das Prioritätsupdate ist fehlgeschlagen. Wiederholen."

### C. A refused field is told in zod's words, without the field and without the row
- **Where:** `A/lib/validation.ts:136` sends only text, although it knows rule and limit; `L/lib/apiError.ts` (`humanizeFieldPath`) drops the row.
- **See it:** contact form with email `eva`; contact import with two bad rows. One bad row refuses the whole file (`A/routes/orgContacts.ts:269,285`).
- **How sure:** certain, seen.
- **Smallest repair (tried):** a table of 12 patterns in the web for zod's default words, translated field labels, "Zeile 4" for `rows.3`. After it: "Zeile 1, E-Mail-Adresse: Das ist keine gültige E-Mail-Adresse. Zeile 4, …". Not covered by my patterns yet: "expected int", "exactly N characters", "Unrecognized key".

### D. The reason has no code
- **Where:** 1,999 of 3,374. In the forty: rows 7 to 10, 14, 15, 23, 28 to 30, 32, 34 to 40, and the zod rows.
- **How sure:** certain for the forty, approximate for the total.
- **Two need no new words:** `A/middleware/userRateLimit.ts:37` without `RATE_LIMITED`, `A/routes/remote/sessions.ts:250` without `DEVICE_OFFLINE`. One line each.

### E. The code is there, its words sit in one page's own table
- **Where:** about 95 tables. `W/tickets/ticketBulkOutcome.ts:28,31,34` knows `INVALID_TRANSITION`, `CONCURRENT_MODIFICATION`, `ASSIGNEE_NOT_ELIGIBLE`; the single ticket does not. `W/scripts/deleteScripts.tsx:29` knows `ACTIVE_EXECUTIONS` for many scripts, not for one. `W/billing/quotes/AcceptOnBehalfDialog.tsx:197` knows `QUOTE_EMPTY`, Send does not.
- **See it:** change the status of one ticket (English) and of two together.
- **How sure:** single press seen; the bulk side from reading.
- **Smallest repair:** move the words to `errors.json`.

### F. One code for many reasons
- **Where:** `INVALID_STATE` (67 sentences), `CONFLICT` (always English, see part 1), `NOT_FOUND` ("Nicht gefunden", without saying what).
- **Smallest repair:** a new code per reason. First check who compares the old one: `INVALID_STATE` in `W/trustCenter/TrustAccessSection.tsx:23`, `W/billing/autopayReason.ts:51,87`, `W/contracts/ContractEditor.tsx:1147`; `CONFLICT` in `W/settings/moveToOrg.ts:50`. `NOT_A_DRAFT` is compared nowhere.

### G. Pages that read `body.error` past `runAction`
- **Where:** 41 raw and 35 through `extractApiError`. Most in `W/settings/ProfilePage.tsx` (13 places), then `W/remote/RemoteTerminal.tsx:360,393`, `W/devices/AddDeviceModal.tsx:603,713,743,1000`, `W/integrations/HuntressIntegration.tsx:547,635`, `W/integrations/GoogleWorkspaceIntegration.tsx:169,212`, `W/setup/*`.
- **Effect:** repairs A to F do not reach them; even codes with words stay English.
- **How sure:** from reading, not seen in the browser.

### H. The page's own sentence is English
- **Where:** seven `errorFallback` are fixed English text: `W/dr/DRPlanEditor.tsx:533,634,645,705,735`, `W/ticketImport/RunReport.tsx:293`, `W/wisp/wispHome.ts:62`.
- **Why it matters:** repair A would show exactly these.

### I. Nothing stops new ones
- No check fails for a new refusal without a code. Five `ERROR_CODES` have no words today: `GROUP_REFERENCE_EVALUATION_FAILED`, `GROUP_REFERENCE_LIMIT`, `GROUP_SAVE_RETRY`, `GROUP_CHANGED`, `SAVED_FILTER_CONVERTED`. The comment in `packages/shared/src/constants/errorCodes.ts` still asks for two languages; there are eight.

---

# Part 6. The way to go

**Extend `L/lib/apiErrorMessage.ts`. No second mechanism.** It already does the right thing (code → words); it lacks a good answer for the case without words.

| Question | Answer |
|---|---|
| Where do the words live? | `L/locales/<language>/errors.json`, one entry per code. A page keeps a table only when it says something only that page can say. |
| How does the API name a reason? | `code`, one per reason, in `ERROR_CODES`, sent with `jsonError`. Add optional `params` (`{ "limit": 5 }`) for values in the sentence; today nothing passes values on. English `error` stays. |
| And a refused field? | Keep `details.fieldErrors`; add `details.issues: [{ path, rule, limit }]`. Words under `errors:field.*`, labels under `errors:fieldName.*`. |
| A code the web does not know? | The page's translated sentence, the server's English as the second line. In English: the server's text, as today. |
| Older web, newer API? | It ignores what it does not know and shows the English text, as today. |
| Newer web, older API? | No code comes, so the same page sentence plus English. The zod patterns work with the older API too. |

**CI guard, in three parts:**
1. Every `ERROR_CODES` value has words in `errors.json`; the five above as a list that may only shrink. The existing language check then forces all eight languages.
2. The number of `c.json({ error … }, 4xx/5xx)` and thrown service errors without a code, per API file, as a baseline that may only shrink. It needs only the file itself, not my slow link to the pages (23 s).
3. `errorFallback` must not be fixed text.

**Cost**

| Step | Covers | Work |
|---|---|---|
| 1. `runAction` and zod words (package 1) | all forty get a headline in the person's language; 9, 37 once their line of code is set, and the field rows, also the reason | 1 day, about 60 lines and 8 languages |
| 2. Codes for the forty (packages 2 to 4) | the reason of the forty | 3 × 1 day |
| 3. Fields, import, other ways, guard (packages 5 to 8) | the rest of the way | 4 × 1 day |
| Later, area by area | the remaining ~1,300 sentences | the baseline shrinks with normal work |

### What the trial showed

Changed for the trial and taken back: one new file of 50 lines, 5 lines in `L/lib/runAction.ts`, German words in `errors.json`. The web was built and the same buttons pressed.

| Case | Before | After |
|---|---|---|
| Ticket priority, 500 | Internal Server Error | Das Prioritätsupdate ist fehlgeschlagen. Wiederholen. |
| Ticket status | Cannot transition ticket from closed to pending | Die Statusaktualisierung ist fehlgeschlagen. Wiederholen. *(small: the English)* |
| Payment | Payment exceeds balance | Die Zahlung konnte nicht erfasst werden. *(small: the English)* |
| Connect desktop | Device is not online | Die Desktop-Sitzung konnte nicht erstellt werden *(small: the English)* |
| 429 without code | Rate limit exceeded | Zu viele Anfragen – versuchen Sie es in Kürze erneut |
| Contact | Email: Invalid email address … | E-Mail-Adresse: Das ist keine gültige E-Mail-Adresse. |
| Import | Email: Invalid email address | Zeile 1, E-Mail-Adresse: … Zeile 4, E-Mail-Adresse: … |
| Script | Name: Too big: expected string … | Name: Höchstens 255 Zeichen. |
| Mail refused, time entry billed | German | unchanged |

Tests: 132 files that touch `runAction`, tickets, billing, organizations and languages. 3,572 passed, 2 failed (`localeParity`, `keyUsage`: words only in German). The whole web suite was not run.

Note on "Wiederholen." and similar: some page sentences are clumsy in German. Once they are the headline, they deserve a reading.

---

# Part 7. Wrong or useless in English too

| Said today | Where | Better |
|---|---|---|
| Internal Server Error | `A/index.ts:1454` | the page's own sentence |
| Status is not updatable via PATCH — use POST /tickets/:id/status | `A/routes/tickets/tickets.ts:837` | "The status cannot be changed here. Use the status menu." |
| Assignee is not updatable via PATCH — use POST /tickets/:id/assign | `A/routes/tickets/tickets.ts:840` | "The assignee cannot be changed here. Use the assignee menu." |
| Quote has 3 line(s) priced in EUR — pass clearLines to remove them, or delete the draft | `A/services/quoteService.ts:1481`, invoices `A/services/invoiceService.ts:985,1006` | "This quote has 3 lines in EUR. Remove them before you change the currency." |
| 100.5 is not representable in JPY — this currency has 0 decimal place(s) | `A/services/quoteService.ts:1704`, `invoiceService.ts:356`, `timeEntryService.ts:308` | "JPY has no decimals. Enter a whole amount." |
| actions[0] run_script requires scriptId | `A/services/automationRuntime.ts:666` | "Choose a script for action 1." |
| graceSeconds must be an integer between 0 and … | `A/routes/automations.ts:1138` | "Enter a waiting time between 0 and … seconds." |
| defaultAssigneeUserId must be an active member of your partner who can be assigned tickets | `A/routes/orgs.ts:1365` | "The default assignee can no longer be assigned tickets. Choose someone else." |
| endedAt must be after startedAt | `A/services/timeEntryService.ts:871` | "The end must be after the start." |
| No devices resolved for the selected target scope | `A/services/softwareDeploymentOps.ts:102` | "Your selection contains no devices. Choose other targets." |
| Delete drafts instead of voiding / Already void | `A/services/invoiceService.ts:2951,2952` | "A draft cannot be voided. Delete it instead." / "This invoice is already void." |
| Lines editable only on draft/active contracts | `A/services/contractService.ts:351` | "Lines can be changed only while the contract is a draft or active." |
| Cannot delete: device still has related records in … A related table may be missing from the cascade delete list. | `A/routes/devices/core.ts:2653` | "This device could not be deleted. Contact support." (the rest belongs in the log) |
| Background job service unavailable. Redis is required for scan dispatch. | `A/routes/discovery.ts:1197` | "The scan could not be started. Try again in a few minutes." |
| No backup config available | `A/routes/backup/jobs.ts:321` | "This device has no backup set up. Assign a backup policy first." |
| Cannot trigger disabled automation | `A/routes/automations.ts:2044` | "This automation is turned off. Turn it on first." |
| orgId is required (and its variants, over 90 places) | e.g. `A/routes/ai/dataPolicy.ts:40` | "Choose an organization first." |
| No updates provided | 15 places | "Nothing was changed." |
| `not_found`, `above_partner_ceiling`, `not_running`, `run_in_progress`, `system_managed_report`, … | 73 places, e.g. `A/routes/actionIntents.ts:62`, `A/routes/ai/dataPolicy.ts:106` | a code for the web, and a sentence in `error` |
| BITLOCKER_CHOICE_MISPLACED: "Send bitLockerChoice at the top level of the request…" | `L/locales/en/errors.json` | "The BitLocker choice could not be used. Reload the page and try again." |

Some of these (PATCH, `orgId`) should be met only when the web sends something wrong. They are still the text a person would see then.

---

# Packages

Each is one worker's day. No file is in two packages. Package 1 comes first, because it holds all words and codes; 2 to 8 can then run side by side.

| # | Package | Files |
|---|---|---|
| 1 | Words and order: repairs A, B, C (web side); all codes of the forty with words in 8 languages; guard 1 | `L/lib/apiErrorMessage.ts`, `runAction.ts`, `apiError.ts`, `failedAnswerText.ts` and their tests; `L/locales/*/errors.json`; `packages/shared/src/constants/errorCodes.ts` |
| 2 | Tickets and alerts send codes and the better English | `A/services/ticketService.ts`, `A/routes/tickets/tickets.ts`, `A/routes/alerts/alerts.ts`, `A/routes/ticketCategories.ts`, `W/tickets/ticketBulkOutcome.ts` |
| 3 | Money sends codes and values | `A/services/invoiceService.ts`, `quoteService.ts`, `quoteLifecycle.ts`, `quoteAcceptService.ts`, `contractService.ts`, `catalogService.ts`, `timeEntryService.ts`, `autopay/reservation.ts`, `A/routes/catalog/catalog.ts` |
| 4 | Devices, people, scripts send codes | `A/routes/remote/sessions.ts`, `A/routes/devices/{core,commands,network}.ts`, `A/routes/{groups,scripts,orgs,apiKeys,automations,discovery}.ts`, `A/routes/userMembers/{invite,manage}.ts`, `A/routes/configurationPolicies/assignments.ts`, `A/routes/backup/jobs.ts`, `A/services/{scriptWrite,softwareDeploymentOps,automationRuntime}.ts`, `A/services/customFields/writeErrors.ts`, `A/middleware/userRateLimit.ts` |
| 5 | Refused field at its field: `details.issues`, one shared helper, contact and script forms | `A/lib/validation.ts`, a new `L/lib/serverFieldErrors.ts`, `W/settings/ContactsCard.tsx`, `W/scripts/ScriptForm.tsx`, `ScriptFormSchema.ts`, `ScriptEditPage.tsx` |
| 6 | Import with bad rows: a bad row is listed in the preview, the good ones go on | `A/routes/orgContacts.ts`, `A/services/contacts/schemas.ts`, `W/organizations/BulkContactImport.tsx` |
| 7 | Pages past `runAction`, and English page sentences (G, H) | `W/settings/ProfilePage.tsx`, `W/remote/RemoteTerminal.tsx`, `W/devices/AddDeviceModal.tsx`, `W/integrations/{Huntress,GoogleWorkspace,M365}Integration.tsx`, `W/setup/*`, `W/dr/DRPlanEditor.tsx`, `W/ticketImport/RunReport.tsx`, `W/wisp/wispHome.ts` |
| 8 | Guards 2 and 3 with baselines | new test files and baselines only |

Merge package 8 last, or its baselines must be counted again. New sentences outside `errors.json` (7) go to the page's own language files.

# What was not reached

- **No running API.** That each answer really comes in that form is from reading.
- **Not seen in the browser:** rows 11, 12, 13 and 36 of the forty with the exact answer the API sends; profile picture too large (my test did not reach the upload); backup profile in use; discovery already running; software deployment without devices; disabled automation; the pages of cause G.
- **Only German was looked at.** The cause is the same for the other six languages; their wording was not read.
- **1,029 thrown errors** whose status is set where they are caught are counted, not followed to the page.
- **Not in the count:** the customer portal, the phone app, the helper, the Office add-ins, and messages that arrive later through the live connection.
- Reading refusals (a list that does not load) were not the subject and are not in the numbers.

# Decisions taken without asking

- The handoff branch has several plain commits instead of one, because one commit would have needed a force-push. Every commit touches only this file, so the difference to the base is this one file.
- Sign-in and questions of access (401, 403) are left out of all numbers.
- The trial's words were written in German only; the other languages belong to package 1.
- The trial code, the scripts and the browser test are not committed.

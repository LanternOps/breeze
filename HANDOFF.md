# Lost answers on people, lists and other pages that make something

Branch `fix/lost-answers-other-pages`, from `origin/fix/shared-parts-joined-63`. No pull request was opened.

| Point | State |
|---|---|
| 1. Adding a person | **fixed now** |
| 2. A page of a list that cannot be read | **fixed now**, in all three lists |
| 2b. Added later: "Next" of the device logs after a change of a filter | **fixed now**; no other pager needs it (see below) |
| 3. Long mail addresses | **fixed now** |
| 4. Other pages that make something | **fixed now**: 7 of at most 8 repairs. The others stand as lines below |

## Point 4: what every page does after a lost answer (before this branch)

| What is made | The page said | A second press | Doubles? | Now |
|---|---|---|---|---|
| Deliverable (`W/deliverables/DeliverableForm.tsx`) | "Could not save the deliverable." | refused: the name is taken | no, but the refusal is untrue | **repaired** |
| Site (`W/settings/useSiteCrud.ts`: Sites page, Sites tab of an organization) | "Failed to save site" | makes a second one | **yes** | **repaired** |
| Catalog item (`W/settings/CatalogItemEditorDrawer.tsx`) | "Item creation failed. Retry." | without SKU a second one; with SKU "already taken" | **yes** | **repaired** |
| Webhook (`W/webhooks/WebhooksPage.tsx`) | "Failed to save webhook", twice (toast and window) | makes a second one; each event would go out twice (inferred) | **yes** | **repaired** |
| API key (`W/settings/ApiKeysPage.tsx`) | "Failed to create API key" | makes a second one; the value of the first was never seen | **yes** | **repaired** |
| Enrollment key (`W/settings/EnrollmentKeyManager.tsx`) | "Failed to create enrollment key" | as for the API key | **yes** | **repaired** |
| Maintenance window of a device (`W/devices/MaintenanceModeDialog.tsx`) | the raw text of the browser, in English | the end moves; with two-factor sign-in a new code is asked for | no | **repaired** |
| Organization (`W/organizations/board/OrganizationsBoardPage.tsx` about 460) | "Failed to save organization" | refused: the short name is taken | no, but the refusal is untrue | line: not in the list of the brief |
| Contact (`W/settings/ContactsCard.tsx` about 445; the brief has the folder `W/organizations/`) | "Could not add the contact." | makes a second one; a ticked portal invitation is never sent | **yes** | line: left out by the brief |
| Contacts from a file (`W/organizations/BulkContactImport.tsx`) | "Could not import the selected contacts." | most rows are refused one by one (inferred) | mostly no | line |
| Monitor (`W/monitoring/MonitorEditor.tsx`) | "Failed to save monitor" | the unique name probably ends in a 500 (inferred, not run) | no | line: left out by the brief |
| Report series (`W/reports/**`) | its own notice when nothing came back | after 502 or 504 it makes a second one; `CombineDialog` has no handling at all | **yes** | line: left out by the brief |
| Script (`W/scripts/ScriptEditPage.tsx`) | a failure | makes a second one (inferred) | yes | line |
| Deploy key (`W/devices/deployKeys/DeployKeyIssueDialog.tsx`) | a failure | makes a second one (inferred) | yes | line |
| "Save to catalog" in the quote editor (`W/billing/quotes/QuoteEditor.tsx` about 1894) | "Line added, but saving it to the catalog failed." | a second item if it is made again | yes | line: not ours |
| Setup wizard (`W/setup/OrganizationSetupStep.tsx`) | "We could not confirm that this was saved" | handled | no | was right already |
| Script folder | there is none: a script has a category in free text | | | nothing to do |
| `W/backup/**` | not walked | | | left out by the brief |

How it works now in the seven places and for a person: "no answer", a time limit and an uncoded 5xx count as "nobody knows". The page says so, keeps what was typed, holds the button (`aria-disabled`, with the reason) and reads the list. An entry counts as the one of this press only when it has the same name **and** was made since the press by the clock of the server. Found: the page says it and closes as after a success. Not found: it looks once more after 3 seconds, then the person decides. Not readable: it reads again on `online`, when the window comes back, and with "Retry".

## Deviations

- **`watchOutcome` was not moved.** The brief says both "move it if others need it" and "NOT `billingWrite.ts`". The new code uses the same test for "nobody knows" (`isUnknownOutcome` in `L/lib/unknownOutcome.ts`) and adds `L/lib/useLostAnswer.ts`, `L/lib/findMade.ts` and `W/shared/LostAnswerNotice.tsx`.
- **Paths:** `PsaAlertTicketingActivity.tsx` is in `W/psa/`, `ContactsCard.tsx` in `W/settings/`.
- **The button of the invitation is held, but does not look so.** `UserInviteForm.tsx` is not in "Yours". A press does nothing while the list is read, and the reason stands above the button. The lines are below.
- **An uncoded 500 on a create now means "not known"**, as elsewhere in the house. Two older tests used a 500 as an example of a refusal and now use 422 (`useSiteCrud.test.ts`, `ApiKeysPage.test.tsx`).
- **API key and enrollment key:** the value is shown only once and was in the lost answer. The page says that the key exists and asks to rotate it, or to delete it and make a new one.
- **A catalog bundle that was saved stays open:** its components go in a request of their own, which was never sent. The next press edits the saved item.
- **Maintenance:** the code of the second factor works once, so it is asked for again after a lost answer.
- **A person who was in the list before the press** is no proof of this invitation. The page says so and keeps the form.
- Only making is covered, not editing in the same forms.
- Five older tests in other folders expected the break before the `@` only; their expectation was changed for point 3.
- "Next" after a change of a filter: the other lists with a pager of their own are right. The vulnerabilities page and the contacts card count with the old total for a moment, but walk back from a page past the end, so no empty page stays.

## Checks

| Check | Result |
|---|---|
| Vitest: the changed folders with everything below them, `src/lib`, and every web test that reads the source from disk (250 files, the language tests among them) | 1421 of the 3845 test files of `apps/web` ran: 1420 green, 1 red. That one expected the old break of mail addresses; it is corrected |
| After that correction: the folders that show mail addresses, and `findMade` | 50 of 50 files, 725 tests green |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 of 81 passed. The Go lint failed because the header `pcap.h` was missing on the machine; with it installed, the same lint run alone has 0 issues |
| API, contract and integration tests | not run: no route, service or table was changed |
| Browser | not run, see the list below |

The other 2424 web test files were not run.

## What was seen red

Every new test ran against the code of `fix/shared-parts-joined-63`. The refusal and the slow answer passed there already: they guard what must stay.

| Point | Red on the old code |
|---|---|
| 1 Person | 6 of 8 |
| 2 Lists | 4 of 54 |
| 2b "Next" after a filter | the new test |
| 3 Mail address | 2 of 5 |
| 4 Deliverable / site | 3 of 5 / 4 of 6 |
| 4 Catalog item / webhook | 4 of 6 / 4 of 6 |
| 4 API key / enrollment key | 4 of 5 / 4 of 5 (one each is not about the lost answer: Cancel while sending; Enter sent it twice) |
| 4 Maintenance | 6 of 8 |
| After the review | 4 new tests, red with the fixes taken out |

## The review

One reviewer, one round, eight findings. Fixed: a deliverable form closed while sending; the second look for a slow server; a person who was in the list before; a catalog name longer than the search allows. Lines below: the button of the invitation, the `Date` header. For the owner: changes typed while the page waits. The last one is at the end of the lines below.

## To look at in a browser

To lose an answer: let the request through and abort its response (a route handler that fetches and then aborts). "Offline" in the developer tools loses it before the server.

1. Users, invite `new.person@example.com`, answer lost: the window closes, one message says that the person was added and what is known of the mail.
2. The same with an address that is in the list already, request lost before the server: the form stays and says that the person was in the list before.
3. Device logs with more than one page, page 3 answers 500: the rows of page 2 and the pager stay, the error with "Retry" stands above, the focus stays on "Next". The same in the event log of a device and in the alert ticketing activity of a PSA connection.
4. Device logs, change a filter with a slow answer: "Next" is off and keeps the focus.
5. Portal users of an organization on a phone (360 px), address `firstname.lastname@subdomain.example.com`: it breaks before a dot or the `@`. Search and copy find it whole.
6. New site, deliverable, catalog item and webhook, each once lost after and once lost before the server: one entry, one message; or the notice and the text still there.
7. A new catalog bundle with two components, answer lost: the drawer stays; save again; one item with both components.
8. A new API key and a new enrollment key, answer lost: the message stays until it is closed and says that the value is lost.
9. Maintenance for one and for three devices, answer lost, also with a second factor.
10. Any of these offline with a screen reader: the button can be reached and reads its reason; back online, the page reads again by itself.
11. The notices in German at 360 px: the longest texts.

## Decisions for the owner

1. **Changes typed while the page waits.** If the person goes on typing while the list is read and the entry is then found, the form closes, and those changes are gone. **Recommendation:** keep the form open when it differs from what was sent, in a small follow-up. The brief asks to clear it as after a success, so it does that today.
2. **Idempotency keys.** None of these routes has one. A key for each press would end the guess by name and time. **Recommendation:** yes, for webhooks, API keys and catalog items first.
3. **The next pages.** **Recommendation:** contact, report series, organization, deploy key, in this order; all can use `useLostAnswer` and `findMade`.

## Lines for files of others

- **`W/settings/UserInviteForm.tsx`**: a prop `heldBy?: string` ("id of the reason while the press must wait"), `id="invite-error"` on the box with `data-testid="invite-error"`, and on the button `invite-submit`: `aria-disabled={heldBy ? true : undefined} aria-describedby={heldBy}` with the classes `aria-disabled:cursor-not-allowed aria-disabled:opacity-60`. Then in `W/settings/UsersPage.tsx`: `heldBy={lostInvite.waiting ? 'invite-error' : undefined}`.
- **`A/services/corsPolicy.ts`**, in `CORS_EXPOSE_HEADERS`: `'Date',`. Only for an API on another origin: the page cannot read the clock of the server there and uses the one of the computer.
- **`W/contracts/ContractDeliverablesSection.tsx`** about 88: the window can be closed with Escape while it saves. The person is told now; holding it open while saving would be better.
- **`W/settings/ContactsCard.tsx`, `W/reports/**`, `W/organizations/board/OrganizationsBoardPage.tsx`, `W/devices/deployKeys/DeployKeyIssueDialog.tsx`, `W/scripts/ScriptEditPage.tsx`, `W/billing/quotes/QuoteEditor.tsx`**: in the `catch` of the create, `if (isLostAnswer(err)) lost.begin(() => findMade({ pressedAt, read, fits }))`, with `suppressErrorToast: isUnknownOutcome` in its `runAction`. Model: `W/deliverables/DeliverableForm.tsx`.
- **Rotating** an API key or an enrollment key has the same gap: after a lost answer the old value no longer works and the page says "failed".
- **Documentation:** `D/agents/enrollment-keys.mdx`: "If the connection drops while a key is being created, Breeze tells you whether the key exists. Its value cannot be shown again: rotate the key, or delete it and create a new one." The same sentence fits the page on API keys.

one private note for the orchestrator: `apps/api/src/routes/orgs.ts`

## Release note

When the connection drops while you add a person, a site, a deliverable, a catalog item, a webhook, an API key, an enrollment key or start maintenance, Breeze no longer says that it failed. It checks whether the work was done, tells you, and keeps what you typed if it was not. Lists of device logs, device events and PSA ticket activity keep their rows when a page cannot be loaded. Long mail addresses break at dots on small screens.

## Pull request text

**fix(web): say what is known when the answer to a create is lost**

When the server did the work and its answer never reached the page, the page said "failed". The next press then made a second site, webhook, catalog item or key, or was refused with an untrue reason.

These forms now say that the result is not known, keep what was typed and read the list: people, sites, deliverables, catalog items, webhooks, API keys, enrollment keys and maintenance of devices. When the entry is there, the page says so and closes as after a success. When it is not, the person decides. While the list is read, a second press does nothing. A refusal is shown as before.

- `useLostAnswer` holds the state and repeats a failed read when the browser is online again or the window comes back.
- `findMade` takes an entry only when it has the same name and was made since the press, by the clock of the server.
- `LostAnswerNotice` shows the text and the "Retry" button.

Also: three lists keep their rows, pager and focus when a page cannot be read; "Next" in the device logs waits for the answer to a new filter; mail addresses can break before each dot.

No change of the API, no migration. New texts in all eight languages.

Each form is tested with an answer lost before the server, lost after it, a refusal and a slow answer.

Refs #14905

## Round 2

Eight points, ten commits, on the same branch. Where this section says something else than the text above, this section counts.

| Point | State | Commit |
|---|---|---|
| 1. A held button frees itself | **fixed now**: a read every 15 seconds while the list could not be read and the window is visible. It stops on closing and on leaving, never two at once. A repeat that fails changes nothing in the page, so a screen reader stays silent | `57fb73c35b` |
| 2. "Not in the list", then a second press | **fixed now**: the press looks once with the time of the first press. The texts say "not in the list yet" | `2cdb794221` |
| 3. Closed while it is not known | **fixed now** in the seven places and for the invitation: the message, and the list is read again | `6f232be9b9` |
| 4. The wrong entry | **fixed now**: `createdBy` for webhook, API key, enrollment key and deliverable; the organization of the webhook; SKU, type, billing, bundle and prices of a catalog item | `0a9b9b1871`, `99a54f281a`, `027158ba30` |
| 5. A person | **fixed now**: role and access to organizations are compared | `bfff3253fc` |
| 6. Typed text while the page waits | **fixed now** in the seven forms and the form of the invitation | `56e7d22b0a` |
| 7. The second invitation form | **fixed now** in `OrgUsersTab.tsx`: about 40 lines, no text of the file changed | `89306c470a` |
| 8. The start of an API key | **fixed now** | `fa0307b947` |

### What was seen red

Each test ran before its change and failed for the reason of its point.

| Point | Red first |
|---|---|
| 1 | 3: no repeat at all |
| 2 | 13: all eight pages sent a second POST; five of the hook |
| 3 | 12: no message, no read |
| 4 | 10: the entry of a colleague, or of another organization, was taken |
| 5 | 3: role, reach, organizations |
| 6 | 10: the fields stayed open, in all eight forms; two of the hook |
| 7 | 5 of 7; the refusal and the slow answer passed before |
| 8 | 1 |

### Deviations

- **Point 2, a second lost answer:** the page keeps looking for the first one as well, so an entry that comes late is still found.
- **Point 3, two places with words of their own:** `lostAnswer.closed` speaks of an entry with a name that was saved. For maintenance and for an invitation that would be wrong, so each has its own sentence.
- **Point 3, lines in the pages around a form:** the form of a deliverable and the maintenance dialog tell the page behind them to read again (`onUnknown`). That is one line each in `W/contracts/ContractDeliverablesSection.tsx`, `W/organizations/record/OrgServiceTab.tsx`, `W/devices/DevicesPage.tsx` and `W/devices/useDeviceRecordActions.tsx`.
- **Point 4, a deliverable as well:** its rows also have `createdBy`, so the same rule applies there.
- **Point 6, `W/settings/UserInviteForm.tsx` was changed:** both invitation forms use it. It locks its fields, and its button now looks held and names the reason. The line for this file under "Lines for files of others" is done, and so is decision 1 of the owner.
- **Point 6, no new indentation:** what stands inside the new `<fieldset>` was not indented, so that the changes of others in these files still fit.
- **Point 7:** an older test took a 500 without a code for a known failure. It now has a code. Without one it means "not known", as elsewhere.

### What stays open

1. **Text typed while the first request is still on its way.** The fields are locked from the moment the answer is lost, not before. **Recommendation:** leave it; locking while sending would move the focus at every save.
2. **Text changed after "not in the list yet".** The next press can then find the first entry. The form closes, the message names that entry, and the change is gone. This follows point 2 as written. **Recommendation:** keep the form open when it differs from what was sent, in the later package for the common parts.
3. **A site** has no `createdBy`, so only the organization, the name and the time tell it from the one of a colleague.

### To look at in a browser

1. A new webhook, answer lost, and the API down for a minute: the button is held. Within 15 seconds after the API is back it is free, or the window closes with "it was saved", without a press.
2. The same with a screen reader: the notice is read once, not every 15 seconds.
3. Press Enter in the name of a new site, answer lost: the fields turn grey and the focus is on "Retry". When the site is not there, the focus is in the name again.
4. "Cancel" while the list cannot be read, in each form: one message, and the list is read again.
5. Two people make a webhook of the same name at the same moment, one answer lost: the page does not take the one of the other person.
6. Users, and the Users tab of an organization: a colleague adds the same person with another role while the answer is lost. The form stays and says that the person was in the list.
7. The spacing of the eight forms, at 360 px and on a wide screen: the fields now stand in one more box.

### Pull request text, corrected sentences

- "While the list is read, a second press does nothing." becomes: "While the list is read, the button and the fields are held. A press after that looks once more before it sends."
- "`useLostAnswer` holds the state and repeats a failed read when the browser is online again or the window comes back." becomes: "`useLostAnswer` holds the state. It repeats a failed read every 15 seconds while the window is visible, when the browser is online again and when the window comes back."
- "`findMade` takes an entry only when it has the same name and was made since the press, by the clock of the server." gets: "Where the row says who made it, that must be the person who is signed in. A catalog item must also have the SKU, type, billing and prices that were sent."
- New: "A window that is closed before the result is known says so, and the list behind it is read again."
- New: "Both forms that invite a person compare the role and the access with what was sent."
- "these forms: people, sites, …" gets: "and people in the record of an organization".

### Release note, corrected

When the connection drops while you add a person, a site, a deliverable, a catalog item, a webhook, an API key, an enrollment key or start maintenance, Breeze no longer says that it failed. It checks whether the work was done, keeps checking until the server answers, and tells you. What you typed stays if it was not done. If you close the window first, Breeze tells you that the result is not known. For an API key, the message names the start of the key. Lists of device logs, device events and PSA ticket activity keep their rows when a page cannot be loaded. Long mail addresses break at dots on small screens.

### Checks

| Check | Result |
|---|---|
| Vitest: `settings`, `devices`, `shared`, `deliverables`, `webhooks`, `organizations` and `contracts` with everything below them, `src/lib`, `src/locales`, and every web test that reads the source from disk (250 files) | 1579 of the 3846 test files of `apps/web` ran: 1578 green, 1 red; 27700 tests green, 1 red. The red one reads the source and keeps a list of every `.toFixed(`; the comparison of prices had a new one |
| After that correction (`027158ba30`): that test and the catalog tests | 8 of 8 files, 158 tests green. The whole run was not repeated |
| `npx astro check` in `apps/web`, on the last commit | 0 errors, 0 warnings |
| `pnpm pre-pr`, API suites | not run in this round: not asked for, and nothing of the API was changed |
| Browser | not run, see the list above |
| Second reader | none in this round |

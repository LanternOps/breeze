# Handoff: a question closes as soon as its change is done

Branch `fix/questions-close-after-the-change`, made from `origin/fix/shared-parts-joined-4`. No pull request was opened; its text is at the end.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Approvals (`approvals/ApprovalsInbox`) | "Always allow" waits for the list | fixed | closes after both of its requests, no longer after the read between them |
| 2 | Asset circuit (`devices/AssetCircuitCard`) | question waits for the read | was fixed already | right as is: closes on the press and never waits for a read |
| 3 | Device groups (`devices/DeviceGroupsPage`) | delete waits for the list | fixed | |
| 4 | Linked profiles (`devices/DeviceLinkedProfilesTab`) | unlink and remove link leave the panel waiting | fixed | a refusal now keeps the question open |
| 5 | Physical placement (`devices/PhysicalPlacementCard`) | question waits for the read | was fixed already | right as is: closes on the press and uses the answer of the change, no second read |
| 6 | Deploy keys (`devices/deployKeys/DeployKeysPanel`) | revoke waits for the list | fixed | a failed second read is now shown, with Retry |
| 7 | Accounting (`integrations/AccountingConnectionPanel`) | Disconnect still offered after the change when the read fails | fixed | the question itself closed on the press already |
| 8 | PSA connections (`psa/PsaConnectionsPage`) | delete waits for the list | fixed | |
| 9 | Business hours, apply (`settings/BusinessHoursApplyDialog`) | held open by the new preview | fixed | stays open to show its result, and can be closed meanwhile |
| 10 | Business hours (`settings/BusinessHoursCard`) | delete waits for the list | fixed | a refusal now keeps the question open |
| 11 | Contacts (`settings/ContactsCard`) | delete waits for the list | fixed | a refusal now keeps the question open |
| 12 | Custom fields (`settings/CustomFieldsPage`) | delete waits for the list | fixed | |
| 13 | Enrollment keys (`settings/EnrollmentKeyManager`) | delete waits for the list | fixed | rotate no longer holds the other rows; purge left, see Deviations |
| 14 | Gmail mailboxes (`settings/GmailMailboxCard`) | other rows wait for the list | fixed | |
| 15 | IMAP mailbox (`settings/ImapMailboxCard`) | card waits for the list | fixed | |
| 16 | Microsoft 365 mailboxes (`settings/M365MailboxCard`) | other rows wait for the list | fixed | |
| 17 | Users (`settings/UsersPage`) | remove and reset MFA wait for the list | fixed | |
| 18 | Work types (`settings/WorkTypesCard`) | other rows wait for the list | fixed | |
| 19 | Microsoft tenant (`settings/portalAccess/EntraTenantPanel`) | a change that ends after an organization switch acts on the new one | fixed | focus target handed in by `OrgSignInRegistrationCard` |
| 20 | Requests for portal access (`settings/portalAccess/PortalAccessRequestsList`) | decided rows stay, with their buttons, until the read | fixed | |
| 21 | Provisioning tokens (`settings/portalAccess/ScimProvisioningPanel`) | revoked token stays until the read | fixed | |
| 22 | Policies of a site (`sites/record/SitePoliciesTab`) | remove waits for the list | fixed | a refusal now keeps the question open |
| 23 | Parts of a ticket (`tickets/TicketPartsCard`) | deleted part stays until the read | fixed | a refusal now keeps the question open, a part that is gone closes it |

On today's `main` none of the 21 changed files has this fixed in another way.

## What was asked, and where it stands

- The question closes when the server has confirmed the change: done in all 21 files that had the fault.
- The page then reads again quietly and says itself when that fails: done; on deploy keys this message was missing and was added.
- A refused change keeps the question, with the reason, and can be sent again: done. Exceptions are the questions that close on the press.
- (a) the deleted row leaves the list at once: done. (b) focus: done, one rest under "Not verified". (c) told once: done. (d) second press sends nothing: tested. (e) result inside the question: business hours, tested. (f) organization switch: tested for contacts, tokens, the Microsoft tenant and device groups.
- One small helper outside `components/shared`: `hooks/useDialogReturnFocus.ts` was there and was extended. `useDialogAction` was not used: it would have replaced each page's own handling of refusals and unknown outcomes.
- No pull request, no comment, nothing merged.

## What changed outside the listed files

- `hooks/useDialogReturnFocus.ts`: optional `home` element; takes `h1` too; falls back to the element that held the buttons; does not scroll.
- `settings/portalAccess/OrgSignInRegistrationCard.tsx`: gives its heading to the Microsoft tenant panel as the focus target, because that panel is built anew after a removal.
- Nothing under `apps/api`, `packages/` or `components/shared/**`. No shared part lacked anything. No string was added or removed in any locale.

## Deviations

- Enrollment keys, "purge expired": row actions still wait for the read, since the server may keep some of the expired keys and only the read says which.
- Forms (save a PSA connection, a custom field, invite or edit a user, add a linked device, apply a policy to groups) also wait for a read. They are forms and not questions, so they were left.
- An answer that says nothing about the outcome (a server error, or no answer) closes the question, warns, and reads again, where the page did that before.
- The tests are one table over 19 questions in `components/questionsCloseAfterTheChange.test.tsx`, with the special cases beside their components.
- Reviewer finding left: when the very last row of a list was deleted AND the read after it fails, some pages swap to a full-page error, and the focus can fall to the page. See "Decisions for the owner".

## Look at this in a browser

To see the wait, slow the network in the developer tools ("Slow 3G"); to see the failed read, go offline right after the toast. At 390, 1024 and 1280 px.

1. Settings > Users, two people: remove one. The question and the row go with the toast; the rest can be used at once. Reset MFA of a person who has it: the question goes.
2. Integrations > PSA, two connections: delete one, then open Edit of the other at once.
3. Settings > Custom fields, two fields: delete both quickly after each other. The first does not come back.
4. Settings > Enrollment keys, more than one page: delete the only key of the last page. It says that it loads, then shows the page before. Rotate a key and open Delete of another at once.
5. An organization with two contacts: delete one. Then delete another, and switch the organization before the answer: the new one shows nothing of it.
6. Devices > Groups: delete a group billed by a contract: refused, the question stays and names the contract. Delete one that is free: gone at once.
7. A device linked with others: Unlink this device, and Remove link. The panel says it is in no group, and the keyboard focus is on that text.
8. Unassigned devices > Deploy keys, a key with waiting devices: revoke. It is "Revoked" at once and the counts fall. With a failed read a red line with Retry stands above the list.
9. Settings > Ticketing, two calendars: delete one; apply business hours to open tickets while some are being edited: the question stays and says how many were left out; Escape closes it at once.
10. Same page, work types: archive one; mailboxes (Gmail, Microsoft 365, IMAP): disconnect one of two, and use the other at once.
11. An organization's Sign-in & registration card with a proven Microsoft tenant: remove it; focus is on the card's title. Revoke one of two provisioning tokens. Approve and deny requests for portal access, one and several.
12. A site with two policies: remove one. A ticket with two parts: delete one.
13. Integrations > accounting, connected: disconnect, go offline: no Disconnect is offered any more.
14. Approvals with an AI request that offers "Always allow": confirm. The card goes at once.

## What the next waves must know

- Close the question, patch the list and release the busy state in one step after the answer. Then the dialog can give the focus back.
- Every list whose read is no longer waited for needs the "an older answer never replaces a newer one" counter. All changed files have it.
- `useDialogReturnFocus` is now the usual way to keep the focus where a row goes; put its result on the element that holds the buttons.
- A new question can be added to the table in `questionsCloseAfterTheChange.test.tsx` and gets the same four tests.

## Review

Review run: in-session reviewer subagent

Six findings. Fixed: two rewritten tests were not committed yet; the failed second read on deploy keys was silent; the "could not be read" banner of device groups stayed after a good read; a refusal for a former organization could stand in a new question on device groups; the focus was lost after the Microsoft tenant was removed. Left: the focus when the last row is deleted and the read after it fails as well.

## Seen red on the old code

With the source files put back and the tests kept: 50 of the 85 tests in `questionsCloseAfterTheChange.test.tsx` failed, among them "the question is gone once the change is done" for all 19 questions of the table. Reasons: the dialog was still there, the row was still there with its buttons, the other rows were hidden or disabled, or nothing had the focus. Also red: always allow (1), PSA question before an edit (1), business hours apply (2). The focus test of the Microsoft tenant was seen red without its change.

## Checks

- Web tests of the changed folders (approvals, devices, integrations, psa, settings, sites, tickets), hooks, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 204 files that read source from disk: 1235 of the 3392 web test files ran, all passed: 22112 tests passed, 1 todo. After that run one line changed in `DeviceGroupsPage.tsx` (a type error that `astro check` found); its tests, the reassignment tests and the new table ran again: 17 files, 331 passed.
- `pnpm pre-pr` after the last code change: 67 passed, 0 failed, 0 skipped. An earlier run failed on that type error. It contains the lint of the changed files and `astro check`.
- Docs search (`apps/docs/src/content/docs`): nothing describes when these questions close, no control was renamed, nothing to change.
- API checks: not needed, no API file changed.

## Not verified

- No browser was used; layout at 390, 1024 and 1280 px was not looked at. The only new element is the red line on deploy keys, which wraps.
- Device groups: the toast for a reassignment that stops after the organization was switched has no test of its own.
- Playwright specs: none uses a changed control, none was adapted, none was run.
- The whole web suite and the API suites were not run. No API file changed.

## Refused calls

None.

## Release note

Confirmation questions now close as soon as the change is done, instead of waiting for the list to load again. If the list cannot be loaded afterwards, the page says so, and a refused change keeps its question open so that you can try again.

## Decisions for the owner

1. A refused delete now keeps its question open in linked profiles, business hours, contacts, site policies and ticket parts; these closed before. Taken from the rule in the brief; toasts stand above dialogs since an earlier change.
2. Questions that close on the press (asset circuit, physical placement, accounting, rotating a key, denying a portal request) were left so. A refusal there is told by the toast alone. Should they follow the same rule?
3. Should the forms named under Deviations close on success too?
4. When the last row is gone and the read fails, should pages keep their frame and show the error inside it? That also keeps the focus.
5. The question for disabling an IMAP mailbox does not name the mailbox. Not changed.


## Pull request text

Title: `fix(web): a question closes as soon as its change is done`

```markdown
## Summary

- A confirmation question closes the moment the server has confirmed the change. The page then reads again behind it, and the list says so itself when that read fails.
- The row the change was about leaves the list, or loses its action, in the same step. The keyboard focus goes back to the control that asked, or to the heading of its list when that control is gone.
- A refused change keeps its question open with the reason, and it can be sent again.
- An older answer never replaces a newer one in the lists that are now read in the background.

Covers 21 files: approvals, device groups, linked profiles, deploy keys, accounting, PSA connections, business hours (delete and apply), contacts, custom fields, enrollment keys, the three mailbox cards, users, work types, the three portal sign-in panels, site policies and ticket parts. `hooks/useDialogReturnFocus.ts` is the one shared helper and was extended.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** confirmation questions on the web pages named above

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests

`components/questionsCloseAfterTheChange.test.tsx` puts 19 questions through the same four steps: the read after the change does not answer, the read fails, the change is refused and sent again, the button is pressed twice. 50 of its 85 tests were red on the old code. Further cases stand beside their components (always allow, business hours apply, PSA, the sign-in card, the focus hook).

- Web tests of the changed folders, hooks, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads source from disk: 1235 files, 22112 tests passed; after one later line in `DeviceGroupsPage.tsx` its tests and the new ones again: 17 files, 331 passed
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped

Left to CI: the rest of the web suite, the API suites, the integration and end-to-end suites.

### Not verified

- Not looked at in a browser, at any width
- No Playwright spec uses a changed control; none was run
- When the last row of a list is deleted and the read after it fails as well, some pages swap to a full-page error; where the focus goes then was not checked

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings components touched: no setting is added, moved or removed; the count of places is unchanged
- [x] Pages touched: no page, table, overlay, tab strip, search box or formatter is added

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MgvTSk682QAys8Cvt3
```

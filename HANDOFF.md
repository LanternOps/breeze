# Outlook for technicians: the pane says what it did and keeps what was typed

Branch: `fix/addins-technician-pane`. No pull request was opened.

| Point | Result |
|---|---|
| 5 | **Fixed now.** The follow-up button belongs to the ticket whose conflict raised it. It goes when another ticket is chosen. |
| 7 | **Fixed now.** The result stays at the top of the pane, in the words of the server's answer. The ticket is marked "Linked to this email", stays chosen, and the list is read again. An answer that never comes is "not known … look at the ticket list". |
| 8 | **Fixed now.** Summary on top, whole email below, for a new ticket. Typed text is never replaced; the summary is then offered with a button. A follow-up carries the whole email; it has no summary, because none is asked for there. The form and the text say where a long email was cut. |
| 10 | **Fixed now**, except the contact without a login. The choice is marked and becomes the requester; a sole match is chosen and named. **Left:** a contact without a login cannot be sent, the API has no such requester (line 2 below). The form says what the ticket will carry. |
| 11 | **Fixed now**, except the lookup itself. "Change" beside the name, "No organization found", and "Tickets of this organization were not looked up" in place of a wrong "none". **Left:** the tickets of an organization picked by hand, because the API cannot be asked for them (line 1). |
| 16 | **Fixed now.** Ticket text and time entry wait per email while the pane is open, with "Draft restored". In memory only. |
| 18 | **Fixed now**, except hiding forms. Every code became a sentence; the raw code goes to the console. **Left:** hiding what the role does not allow, because the sign-in answer carries no permissions (line 4). |
| 19 | **Fixed now.** A failed read shows in the pane with "Try again". Messages do not follow to the next email. The timer says its error once, in its own box. |
| 20 | **Fixed now**, except the link to Breeze. Headings "Open" and "Recent", a mark on the chosen row, "From this sender", the web's status words, and "Open ticket" works. **Left:** the link, because the pane does not know the web address (line 5). |
| 23 | **Fixed now** for the time form: every field has a label. Nothing else was touched. |
| 24 | **Fixed now** for the time form: the two date fields stand below each other. At 320 px both are 270 px wide and nothing scrolls sideways. |

## Deviations

1. A login and a contact record with the same address **and** the same name are shown as one person. Otherwise "exactly one match" would almost never be true. Different names stay apart.
2. Typed text also survives Cancel and choosing a ticket, not only a change of email. "Start over" throws it away.
3. "Billable" is now a choice of three (Default, Billable, Not billable) in place of a checkbox. The checkbox could not go back to "default" once touched.
4. A linked email is cut at 98,000 characters with a line that says so. The server cuts the finished comment at 100,000 without a word.
5. When the technician has no permission for time entries, the time box is still hidden without a sentence, as before.
6. The link form is not offered for a ticket the email is already on.
7. When the email already had a ticket, text typed in the form stays there and the pane says that it was not added. The server returns the older ticket and takes nothing of the new text.
8. The form fields are locked while a ticket or time entry is on its way, so that nothing is typed that would be in neither.

## Checks

| Check | Result |
|---|---|
| Tests of `apps/outlook-addin` | 28 of 28 files, 260 of 260 tests passed |
| Type check of `apps/outlook-addin` | passed |
| Vite build of `apps/outlook-addin` | passed |
| `pnpm pre-pr` (`HEAVY_POOL=4 PRE_PR_JOBS=2`) | 61 passed, 0 failed, 0 skipped; includes the type check of the documentation |
| Chromium at 320 px, Office and API stubbed | create, switch and restore, both time modes, failed load and "Try again" went through; no sideways scroll; focus stayed in the pane |
| Real Outlook, real API | **not tried** |

No shared part was changed, so no other program's tests had to run. The container has Node 22.24.0, not the pinned 22.23.4.

One reviewer read the whole difference and named 10 defects. All 10 were fixed in one round; the fixes themselves had no second review.

### Seen red first

- Point 5: 1 test, the follow-up button stayed for the next ticket.
- All other points: 41 tests against the old components, each because the behaviour was missing.
- A follow-up sent a requester from another organization than the closed ticket's, after an organization was picked by hand: 1 test, found while writing and fixed.
- From the review: 12 tests in `TechPane.review.test.tsx`, all red before the fixes. Two of the defects were older than this branch: the Start button that vanished after the other timer was stopped, and a follow-up for an email without text or subject that could never succeed.
- Old tests adapted to the decided wording and behaviour: 15, in `TechPane`, `CreateTicketForm`, `LinkEmailAction`, `TimeWidget` and `TimeWidget.approval`. The tests in `paneHelpers.test.ts` were written after the code and were not seen red.

## To look at in a browser

The pane runs in a normal browser with Office and the API stubbed. Use a width of 320 px.

1. **Create.** Data: an email whose sender is known to one organization with one open ticket. Open "Create ticket from this email", then "Create ticket". Expect a green line with the new number, the ticket on top marked "Linked to this email" and "✓ Chosen".
2. **Two contacts.** Data: one address on two portal logins with different names in one organization. Choose the second. Expect the mark, and the same person under "Requester".
3. **Summary.** Data: an organization with the AI draft enabled. Expect the summary above the whole email. Repeat, and type into the description before the draft arrives: expect your text unchanged and "Put the AI summary on top".
4. **Organization by hand.** Data: two organizations. Use "Change" and pick the other. Expect "Tickets of this organization were not looked up". Search for a name that does not exist: "No organization found."
5. **Long email.** Data: a plain text email over 100,000 characters. Expect the note in the form, and the line in the ticket where it was cut.
6. **Time.** Data: any ticket. Log 30 minutes with Billing "Billable". Expect "30 minutes logged on …, billable." Choose "Start/end": two fields below each other, no sideways scroll.
7. **No answer.** Cut the connection just before "Create ticket". Expect "It is not known whether the ticket was created".

## To try on a real computer

On Windows (classic and new Outlook) and on Mac (new Outlook), with a technician account:

1. Open the pane on a received email and pin it. Start a ticket and change the subject.
2. Click another email, then the first one. Expect "Draft restored" and your subject.
3. Repeat with a time entry: choose a ticket, type a description, switch and return.
4. Press "Create ticket" and switch the email at once. Return. Expect the ticket marked as linked and no form that invites a second one.
5. Create a ticket, unpin, close and open the pane. Expect the text of other emails to be gone; that is meant.
6. Walk through the pane with the Tab key only, and once with the screen reader: Narrator on Windows, VoiceOver on Mac. Expect each result to be read out, and the focus to stay in the pane after "Create ticket".
7. Make the pane as narrow as Outlook allows. Expect nothing to scroll sideways.
8. Windows only: set the system text size to 150 % and repeat step 7.

## Decisions for the owner

1. **May a contact without a login be the requester from the add-in?** Recommended: yes. The ticket already has the column, and the technician has chosen the person by hand.
2. **Should forms be hidden or explained when the role does not allow them?** Recommended: hide the action and show one sentence in its place. Today the sentence comes after pressing.
3. **Should a follow-up get an AI summary too?** Recommended: no. The earlier ticket already holds the context, and the button stays quick.

## Lines for files of others

Not written or tested here; they are proposals that fit today's code.

**1. Tickets for an organization picked by hand (11).** `apps/api/src/routes/officeAddin/schemas.ts`, in `emailContextSchema`:

```ts
  /** An organization the technician picked by hand, in place of the match. */
  orgId: z.string().uuid().optional(),
```

`apps/api/src/services/officeAddin/emailContext.ts`, in `EmailContextInput`:

```ts
  orgId?: string;
```

and in `buildEmailContext`, in place of the first `if` that sets `orgId`:

```ts
  if (input.orgId !== undefined) {
    // Same answer as "no organization" for one this technician may not see.
    orgId = tech.canAccessOrg(input.orgId) ? input.orgId : null;
  } else if (distinctAddressOrgIds.length === 1) {
```

The pane then sends `orgId` from `onOrgSelected` in `TechPane.tsx` and reads the context again.

**2. A contact without a login as requester (10).** `schemas.ts`, in the `requester` union of `fromEmailSchema`:

```ts
    z.object({ kind: z.literal('contact'), id: z.string().uuid() }),
```

`apps/api/src/routes/officeAddin/tickets.ts`, after the `portal_user` branch (import `contacts`):

```ts
    } else if (input.requester.kind === 'contact') {
      const [contact] = await db
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(eq(contacts.id, input.requester.id), eq(contacts.orgId, input.orgId)))
        .limit(1);
      if (!contact) return c.json({ error: 'not_found' }, 404);
      requesterContactId = contact.id;
      contactLink = 'chosen';
```

**3. Name of the organization on each contact (10, 11).** When an address fits contacts of several organizations the pane can only ask for a search. In `findAddressMatches` (`emailContext.ts`) add `orgName: organizations.name` to both selects and to both mapped rows, and `orgName: string` to the candidate type in `packages/shared/src/types/officeAddin.ts`.

**4. Permissions (18).** `apps/api/src/routes/officeAddin/auth.ts`, in the `persona: 'tech'` answer, computed from the same grants as `CAPABILITY_PERMISSION` in `middleware/officeAddinTechAuth.ts`:

```ts
      capabilities: { ticketWrite, timeRead, timeWrite }, // booleans
```

`packages/office-addin-core/src/auth/session.ts`: in `TechPersonaSession`, in the `tech` branch of `parseExchangeResponse` and of `storeSession`:

```ts
  capabilities?: { ticketWrite: boolean; timeRead: boolean; timeWrite: boolean };
```

It stays optional, so that an older API keeps working. It only decides what is shown; the API still checks each request.

**5. Web address (20).** `packages/office-addin-core/src/config.ts`, in `RuntimeConfig`, in `FALLBACK` and in `loadRuntimeConfig`, which drops fields it does not know:

```ts
  /** Origin of the Breeze web app, no trailing slash. Empty = no links. */
  webBaseUrl: string;
```

```ts
        webBaseUrl: (typeof body.webBaseUrl === 'string' ? body.webBaseUrl : '').replace(/\/+$/, ''),
```

```ts
export function getWebBaseUrl(): string {
  return runtime.webBaseUrl;
}
```

`apps/outlook-addin/scripts/generate-config.mjs`: a flag `--web-base-url`, written as `webBaseUrl`. The pane then links to `/tickets/<id>` and `/organizations/<id>`.

**Documentation of others:** once line 1 is in, take "Tickets are looked up only for the organization Breeze matched …" out of `apps/docs/src/content/docs/features/ai-for-office.mdx`; once line 2 is in, "A contact without a portal login cannot be the requester directly".

## Release note

**Outlook add-in for technicians.** The pane now keeps the result of each step on the screen: which ticket was created, where the email was linked, how much time was logged. The ticket stays chosen and the list is up to date. A half-written ticket or time entry waits when you look at another email. An AI summary goes above the customer's email and no longer replaces it. The contact you choose becomes the requester. Errors are plain sentences, and a failed load has a "Try again" button.

## Pull request text

**fix(outlook-addin): the technician pane says what it did and keeps what was typed**

Refs #14905

A technician who works an email in Outlook now sees what each step came to, and loses no text on the way.

- **Result.** After creating, linking, following up or logging time, the pane says what happened, from the server's answer. The ticket is marked as linked and stays chosen, and the list is read again. When no answer arrives the pane says so and does not call it failed, and warns before a second ticket is created.
- **Right ticket.** The follow-up button for a closed ticket no longer stays when another ticket is chosen.
- **Text.** The AI summary goes above the whole email and never over typed text. Unfinished tickets and time entries are kept per email while the pane is open, in memory only. A long email says where it was cut.
- **Contact and organization.** The chosen contact becomes the requester, and a sole match is chosen and named. A wrong organization can be changed. For one picked by hand, the pane says that its tickets were not looked up.
- **Errors.** Sentences in place of codes, "Try again" where something did not load, and no message that follows to the next email.
- **List and time form.** Sections "Open" and "Recent", a mark on the chosen row, the web's status words. Labels on every time field, and date fields that fit a 320 px pane.

**How it works.** `TechPane` keeps one entry per email (`paneMemory.ts`). Each callback writes to the email it was rendered for, so a late answer lands on its own email.

**Tests.** 29 files with 268 tests in `apps/outlook-addin`, type check, build and `pnpm pre-pr` passed. The pane was also walked through in Chromium at 320 px with Office and the API stubbed.

No API, schema or permission change. The technician section of the AI for Office documentation is updated.

## Round 2

Same branch, one new commit. The checks here replace the counts further up.

| Point | Result |
|---|---|
| 1 | **Fixed now.** After any 401: "You were signed out, so nothing was sent. Sign in again, then repeat." It goes when any request of the pane works again: in the message bar, in the timer box and in the organization search. Other messages stay. |
| 2 | **Fixed now.** After a create whose outcome was not known: "This email already has a ticket. Compare it with your text, which is kept in the form." It is remembered per email, also after a look at another email. Without such a doubt the pane still says that the text was not added. |
| 3 | **Fixed now.** Beside "Create linked follow-up", while "Internal note" is chosen: "A follow-up is not an internal note: the email becomes its description, which the requester can see in the portal." A screen reader hears it with the button. |
| Pull request text | The three changes are made above, and the test counts are the new ones. |

**Found on the way, for point 1.** When the renewal of the sign-in failed after a 401 with an error of its own (Microsoft's library, the exchange, the network), the pane said "not known". The server had refused the request, so it is now "signed out" too. This is in `tech/api.ts`.

**Also changed.** When a closed ticket is reported after the form is gone, the message in the pane carries the sentence of point 3 as well. One sentence about it is in the technician part of the documentation.

**Seen red first.** 6 tests: 3 in the new `signedOut.test.tsx`, which goes through the real request layer, and 1 each in `paneHelpers`, `TechPane.review` and `LinkEmailAction`. Not seen red: the test for the sentence after the form is gone, which was written with the code, and two tests in `signedOut.test.tsx` that guard behaviour that was right before.

**Checks.** `apps/outlook-addin`: 29 of 29 files, 268 of 268 tests; type check passed. `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped. The browser walk was not repeated, and the sign-in screen over the pane was not tried, because it is in another package.

**To try on a real computer (Windows and Mac).** Type into a new ticket, revoke the technician's link under Settings → Outlook Add-in Bindings, and press "Create ticket". Expect the sentence of point 1. Link and sign in again. Expect the sentence to go within 30 seconds and the text to be there.

The five "Lines for files of others" are unchanged, and none was built. No pull request was opened and no branch was merged.

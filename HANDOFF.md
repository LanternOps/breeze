| Point | Result | Where |
|---|---|---|
| **P1** Content section writes over the customer's email / website | **fixed now** | `TrustContentSection.tsx`, `trustDraft.ts`, `TrustDraftNotices.tsx` |
| **P2** Hidden controls and the other switches written over | **fixed now** | `TrustControlsSection.tsx` |
| Other sections that save | **fixed now** (see "What each section sends") | `TrustFaqSection`, `TrustSubprocessorsSection`, `TrustDocumentsSection`, `TrustDeclarationsSection`, `TrustCenterTab` |
| **P3** Switches that need another one | **fixed now**: Hardware lifecycle → Reports; Network alerts and Physical placement → Network visibility. Support hours → Support usage **was fixed already** in function; the switch now also says it | `OrgPortalSettingsEditor.tsx` |
| **P3** "Show …" switches without a page | **fixed now**: seven switches say so | same file, `settings.json` in 8 languages |
| **P3** Asset checkout promises checking out and in | **fixed now** | `settings.json` in 8 languages |

Branch: `fix/trust-page-provider-keeps-changes`, from `origin/fix/shared-parts-joined-28`. No pull request was opened. Nothing under `apps/api` or `apps/portal` was changed.

### What each section sends, and whether it can write over something

| Section | Sends | Before | Now |
|---|---|---|---|
| Content | the changed fields + revision | all three fields, no revision: **wrote over** | merges field by field, asks where both changed |
| Controls | the one switched value (the hidden list as a whole) + revision | no revision: **wrote over** | sent again by itself if only something else changed; otherwise it goes back and says why |
| FAQ, Subprocessors | the whole list + revision | did not write over, but after any other section's save an edited list was refused (409) for good | the typed list moves on with the page; asks when the saved list changed |
| Documents | the whole list + revision | did not write over others, but a reload with a changed list silently dropped the person's own unsaved links | keeps them and asks; "Keep mine" wants a new disclosure confirmation where the saved visibility is another one now |
| Declarations | one statement + revision | the revision did not belong to the declarations on screen; a 409 closed the dialog and lost the text | own revision; the dialog stays, and shows a newer statement next to the typed one |
| Tab | reads | a failed re-read took all sections (and their text) off the page; a publish answer put a new revision next to old values | sections stay with a notice and "Try again"; values and revision always come from one reading |
| Access requests (round 2) | the changed fields + revision | the values from opening the tab with the newest revision: **wrote over** a colleague's terms | merges field by field, asks when both changed the terms |
| Framework view (round 2) | the whole view + revision | did not write over, but a 409 stayed until a reload, and a changed saved view dropped unsaved ticks | keeps the ticks and asks; "Use default" on an old page saves nothing, reads again and says so |
| History (round 2) | its switch + revision | a 409 stayed until a reload | reads again and says that the page was changed |
| Website embed (not mine) | the whole list, **no revision** | **can write over** a colleague's change (the customer cannot edit it) | unchanged; needs the server, see there |

### What the switches without a page do today

Hardware health, Hardware inventory, Performance metrics, Software inventory, Patch detail, Vulnerability detail and Network alerts: the portal API answers them for signed-in portal users, no page in `apps/portal` shows them. The text says exactly that. Asset checkout adds the read-only Equipment page.

## Deviations

1. **P2, one step further than the brief.** A switch is refused only when that same setting was changed elsewhere. If the 409 came from something else on the page (for example the customer's email), it is sent again once with the new revision. Otherwise every unrelated save of the customer would set a switch back.
2. **Save is disabled while nothing was changed** in Content, FAQ, Subprocessors and Documents. Older tests pressed Save on an untouched list; they make a real edit now. An untouched list could otherwise be sent over a newer one.
3. **FAQ, Subprocessors and Documents compare the list as a whole.** The server replaces the whole list; joining two different lists would be guessing.
4. **Support hours keeps its older special rule**: stored on while Support usage is off, the next save turns it off. An existing test asks for exactly this. The form now shows it after the save, and the documentation names it. See decision 1.
5. Two new files in `trustCenter/` (`trustDraft.ts`, `TrustDraftNotices.tsx`): no shared part for merging with a choice existed. All sections use these.
6. The choice never says "the customer changed this": the API does not tell who did. It says "changed elsewhere".
7. Endpoint protection (EDR) shows inside Security and Devices. It has an effect with either, so it got no "needs" rule; the text is unchanged.

## Checks

| Check | Result |
|---|---|
| Web tests: all of `components/trustCenter`, `components/settings`, `lib/i18n`, and every web test that reads files from disk | 538 of 538 files, 10,516 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 7,022 files, 0 errors, 0 warnings |
| `npx astro check` in `apps/docs` | 7 files, 0 errors |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route or service was changed |
| The rest of the web tests, and the application in a browser | not run |

The new English words equal no translation, so no count in `translationCoverage.test.ts` changed.

## Seen red first

- P1 and P2: 19 tests (10 in Controls and 9 in Content) on the old code: all three fields sent, no revision, no choice shown, two requests for two clicks.
- Other sections and the tab: 18 tests against the old files: lists refused for good after another section's save, unsaved document links dropped, the declaration text lost, sections gone after a failed re-read.
- P3: 14 tests: switches could be turned on without the one they need, no note, the old Asset checkout text.
- Review round: 12 tests, each showing one finding before its fix.

## Review

One reviewer read the finished difference and reported 11 findings. Fixed: an untouched list could be sent over a newer one on the second try; a declaration lost its evidence when a newer one was taken over; the choice did not show the evidence; a document could return to public without a new confirmation; a switch gave a wrong reason; "Enable all" dropped what a needed switch had taken down; a saved switch could show its old value; Declarations had no retry; tests and documentation claimed too much. Left: the sections that are not mine (below), and Support hours (deviation 4, decision 1).

## To look at in a browser

Nothing was looked at in a running application. Needed: an organization with a trust page, a provider login with `organizations:write`, and a portal login of a contact with the admin responsibility while "Customer trust page editing" is on.

1. **Email kept.** Open the Trust Center tab. In the portal save another contact email (`new@example.com`). In the tab change only the introduction and save. Expect: saved, the new email appears, one line names the field.
2. **Both changed.** As 1, but change the email on both sides. Expect: both values with two buttons, the focus on that box, Save disabled until the choice, then the focus in the field.
3. **Both changed the introduction** (the second side is another provider login). Expect: readable text without markup, a long text scrolls inside its box, the editor does not jump.
4. **Hidden control.** Open the tab, hide a control in the portal, switch another control in the tab. Expect: the switch goes back, a message says why, the list shows the customer's control as hidden.
5. **Typed text survives.** Type in the FAQ (unsaved), flip a switch in the controls section, then save the FAQ. Expect: saved without a question.
6. **Connection lost.** Type an email, go offline, flip a switch. Expect: the switch goes back, the typed text stays. Then block only the GET of the page and flip one: notice at the top with "Try again", the text stays.
7. **Documents.** With two provider logins: one makes a linked document gated; the other, opened before, adds a document and saves, then "Keep mine". Expect: the first document asks for its confirmation again.
8. **Declarations.** Two provider logins re-declare the same control. Expect: the dialog of the second stays with the text and shows both statements with their evidence.
9. **Publish** while text is typed in Content. Expect: the text stays; Save works afterwards.
10. **Portal switches.** Organization settings, Customer Portal: turn Network visibility off with Network alerts and Physical placement on. Expect: both go off and are named; on again brings both back.
11. **Screen reader and keyboard** on 2 and 10: the choice is announced, a blocked switch reads what it needs.
12. **Small screen** (about 375 px): the choice box stacks its two values, the notes under the portal switches wrap.
13. **Read-only provider login**: no Save, no switch and no choice button can be used.

## Decisions for the owner

1. **Support hours stored on without Support usage** is turned off by any save. The other three dependent switches are left alone. *Recommendation:* treat all four the same (leave alone); needs the existing test to change.
2. **Switches without a page.** Patch and vulnerability detail open data through the portal API although no customer can see a page. *Recommendation:* keep them visible with the new text until the pages exist.
3. **Website embed list** has no revision. *Recommendation:* add `expectedRevision` to the route, then use the same draft here.

One private note for the orchestrator: `apps/web/src/components/settings/OrgPortalSettingsEditor.tsx`

## Lines for files of others

- `apps/api/src/routes/trustPage.ts`, PUT `/embed`: accept and check `expectedRevision` like PUT `/documents`; then `TrustEmbedSection.tsx` sends it.
- See also "Lines for files of others" under Round 2.

## Release note

_Replaced by the one under Round 2._

- **Trust Center:** saving in the Trust Center tab no longer replaces what the customer or a colleague changed after you opened it. Breeze sends only what you changed, takes other changes over, and asks when you both changed the same field. Text you typed stays when another section is saved or the connection drops.
- **Customer portal settings:** switches that need another switch now say so and cannot be turned on without it. Switches whose portal page does not exist yet say that too, and "Asset checkout" describes what it does today: a read-only equipment list.

## Pull request text

_Replaced by the one under Round 2._

**fix(web): trust page edits no longer replace what the customer changed; portal switches say what they need**

## Summary

- The Trust Center tab sent values as they were when the page was opened, without the page revision. When the customer saved a new contact email or hid a control in the portal meanwhile, the next save in the tab silently put the old value back. Each section now sends only what was changed, with the revision its values come from (`trustDraft.ts`). On a 409 it reads the page again, takes over what only the other side changed, and shows both values with a choice where both changed (`TrustDraftNotices.tsx`).
- A refused switch goes back and says why. A failed re-read no longer takes the sections, and the text typed in them, off the page.
- Customer portal switches say what they need: Hardware lifecycle needs Reports; Network alerts and Physical placement need Network visibility. Switches without a portal page say so. Nothing stored changes by opening the page.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Trust Center tab and the customer portal settings of an organization

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 538 web test files, `astro check`, `pnpm pre-pr`
- [x] Added new tests, seen failing on the old code first
- [ ] Manual testing: the list of steps is in the handoff

## Checklist

- [x] Settings rule 9: no setting was added. Home, level and resolver stay the same; places where each is configured: 1 before, 1 after.
- [x] UI: no new page, table, overlay, tab strip, search box or formatter. One new shared part for the choice between two values, used by all sections.

## Round 2

| Point | Result | Where |
|---|---|---|
| 1. "Keep mine" took a confirmation along that an older save had used | **fixed** | `TrustDocumentsSection.tsx` |
| 2. A save that ends in a conflict after the tab was left said nothing | **fixed**: an error toast names the section | `TrustDraftNotices.tsx`, `TrustDeclarationsSection.tsx` |
| 3. Access requests, Framework view, History | **built** | `TrustAccessSection.tsx`, `TrustFrameworksSection.tsx`, `TrustHistorySection.tsx` |
| 4. Labels in Spanish and Turkish | **fixed**: "Préstamo de activos", "Varlık ödünç alma" | `settings.json` |
| 5. `portal.mdx` | **fixed**: sites get the number and the highest severity, network assets also the linked open tickets. Nothing about Asset Checkout is changed in this page any more | `portal.mdx` |

### Deviations

1. **Point 1 has another form than asked, and covers one more case.** Instead of moving `savedVisibility` along, each link carries `decidedHere`: this person confirmed this visibility here and no save has carried it yet. An own save clears it on every link that was sent. Updating `savedVisibility` alone would leave a second path open: back to "gated" while "public" is being saved kept the confirmation of the older state. Both paths have a test.
2. **Point 2 also covers the two other refusals** (the page could not be read again; it changed once more). Their texts said "your text is kept", which is untrue once the tab is left. The declaration dialog had the same gap and uses the same toast.
3. **Save is disabled while nothing was changed** in Access requests and Framework view too. To fix an inherited view to the page, tick one box on and off again; then Save is offered.
4. **The ticket setting never asks:** two changes to an on/off setting always end at the same value.
5. **Asset Checkout:** I took the sentence to mean that this branch should not touch that part. The steps in the page are older than this branch and stay, so the rewritten page can be merged without a conflict here. My changed table row (`enableAssetCheckout`) is back to what it was; see the line below.
6. `orgRecord.trust.frameworks.revisionChanged` in `organizations.json` is no longer used. That file is not mine, so the key is still there.

### Checks

Run on the last commit of the branch:

| Check | Result |
|---|---|
| Web tests: all of `components/trustCenter`, `components/settings`, `lib/i18n`, `locales`, and every web test that reads files from disk | 541 of 541 files, 10,663 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 7,022 files, 0 errors, 0 warnings |
| `npx astro check` in `apps/docs` | 7 files, 0 errors |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API, contract and integration tests; the rest of the web tests; a browser | not run (no route or service was changed) |

A first full run had one failure: `keyUsage.test.ts` refused a text key chosen inside `t()`. Corrected, then everything above was run again.

### Seen red first

15 tests on the code of round 1: 2 in Documents (the confirmation was kept), 2 in Content and 1 in Declarations (no toast after leaving), 4 in Access requests (old terms shown and sent, no choice, two requests), 5 in Framework view (ticks dropped, no second try, no new read), 1 in History (no new read). One older test in Framework view had a page with its own view and an inherited one at the same time; its data is corrected.

### To look at in a browser (in addition)

14. **Access requests.** Two provider logins, both on the tab. One saves new non-disclosure terms; the other changes the terms too and saves. Expect: both texts with a choice, the focus on that box, then in the text field. Repeat with only the ticket setting changed in the second login: it saves, and the new terms appear.
15. **Framework view.** As 14 with two different selections. Then "Use default" in a tab opened before another change. Expect: a message that the page was changed, nothing saved, and the second click works.
16. **Leaving the tab.** With a slowed network, save Page content with an email that the customer has changed meanwhile, and open another tab of the organization at once. Expect: an error message that starts with "Page content: not saved".
17. **Documents.** A gated document: make it public, confirm, Save, and move it in the list while the save runs. A second login makes it gated. Save, "Keep mine". Expect: the document asks for a new confirmation.

### Lines for files of others

- `apps/docs/src/content/docs/features/portal.mdx`, for the rewritten Asset Checkout part. The table row `enableAssetCheckout` still says "Allow portal users to check out and return shared devices". Proposal: "Add a read-only **Equipment** page listing the devices checked out to the signed-in user. Checking devices out and in is not possible in the portal yet (parked: API only)".
- `apps/web/src/locales/es-419/portal.json` and `tr-TR/portal.json` have the same wrong word: the titles and the menu entry "Pago de activos", "Varlık ödemesi" and "Varlık Ödemesi", and the buttons "Solicitar pago" and "Ödeme isteğinde bulun" ("request payment"). Proposal: "Préstamo de activos", "Varlık ödünç alma", "Solicitar préstamo", "Ödünç alma isteği gönder".
- `apps/web/src/locales/*/organizations.json`: remove `orgRecord.trust.frameworks.revisionChanged` (8 files).

### Release note (to be used)

- **Trust Center:** saving in the Trust Center tab no longer replaces what the customer changed after you opened it. Breeze takes those changes over and asks when you both changed the same thing. Text you typed stays when another section is saved or the connection drops.
- **Customer portal settings:** switches that need another switch now say so and cannot be turned on without it. Switches whose portal page does not exist yet say that too, and "Asset checkout" describes what it does today: a read-only equipment list.

### Pull request text (to be used)

**fix(web): trust page edits no longer replace what the customer changed; portal switches say what they need**

## Summary

- The Trust Center tab sent Page content and the security controls as they were when the page was opened, without the page revision. When the customer saved a new contact email or hid a control in the portal meanwhile, the next save in the tab silently put the old value back. The access request settings sent their old values with the newest revision, with the same result.
- Page content and the access request settings now send only the fields that were changed. The security controls send the one switch that was used. Frequently asked questions, Subprocessors, Documents and the Framework view send their whole list, and a declared control is sent on its own. All of these carry the revision their values come from (`trustDraft.ts`).
- When that revision is old, these sections read the page again. What only the other side changed is taken over. Where both changed the same field or list, both values are shown with a choice (`TrustDraftNotices.tsx`). A control switch whose own setting was changed goes back and says why. The history switch and "Use default" save nothing, read the page again and say that it was changed.
- "Keep mine" in Documents asks for a new disclosure confirmation where the saved visibility is another one now. A confirmation that an earlier save carried does not count again.
- A save that is refused after the person left the tab says so and names the section. A failed re-read no longer takes the sections, and the text typed in them, off the page.
- Customer portal switches say what they need: Hardware lifecycle needs Reports; Network alerts and Physical placement need Network visibility; Support hours need Support usage. Switches without a portal page say so. Nothing stored changes by opening the page.
- The Asset checkout label in Spanish and Turkish no longer says "payment".

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Trust Center tab and the customer portal settings of an organization

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 541 web test files, `astro check` in `apps/web` and `apps/docs`, `pnpm pre-pr`
- [x] Added new tests, seen failing on the old code first
- [ ] Manual testing: the list of steps is in the handoff

## Checklist

- [x] Settings rule 9: no setting was added. Home, level and resolver stay the same; places where each is configured: 1 before, 1 after.
- [x] UI: no new page, table, overlay, tab strip, search box or formatter. One new shared part for the choice between two values, used by Page content, Frequently asked questions, Subprocessors, Documents, Declared controls, Framework view and the access request settings.

# Settings by keyboard: the pages that were left

Branch `fix/keys-what-was-left`, made from `fix/shared-parts-joined-44`. Web only, no migration, no pull request opened.

| Point | Result | Where |
|---|---|---|
| S1 unknown senders | **fixed now** | `InboundEmailCard.tsx`: a choice is a draft with Save and Discard. Before, each arrow key saved, also "Drop silently". |
| S1 device file reads | was fixed already | `OrgAiDataPolicyCard.tsx`: draft with its own Save and Discard |
| S2 names of custom rules | was fixed already | `PolicyEditor.tsx`: every rule is a named group; its action list and its bin name the rule |
| S4 box of a new key | was fixed already | `EnrollmentKeyManager.tsx`: takes the focus, has a name and the warning, stands in no live region, Dismiss closes it |
| S5 logo by keyboard | was fixed already | `OrgBrandingEditor.tsx`: the file field is reachable, with a focus ring |
| S14 labels | was fixed already | `OrgEventLogSettings.tsx`: every field has a label. `OrgApprovalSecurityTab.tsx` has no fields any more, it only shows values |
| S17 `UserInviteForm` | **fixed now** | every reason stands at its field, is tied to it and read out; the focus goes to the first |
| S17 `ApiKeyForm` | was fixed already | |
| S20 `M365MailboxCard` | **fixed now** | after saving gateways or disconnecting, the list, the focus and typed text stay |
| S20 `OrgAiBudgetSettings` | was fixed already | a re-read keeps the form and the focus |
| L15 policy of AI for Office | **fixed now** | `PolicyEditor.tsx` is read-only without `organizations:write`, says so and looks locked; `OrgsTab.tsx` says "Edit policy" or "View policy" |
| U1 help of an update ring | **fixed now** | `UpdateRingForm.tsx` and its texts in 8 languages |
| ST20 colour fields | **fixed now** | `OrgBrandingEditor.tsx`, the class as given |
| ST22 "Failed to fetch" | **fixed now** | `OrgEventLogSettings.tsx`: a `TypeError` shows the fallback text |
| WB17 link to `#signed-agreements` | **fixed now** | `ContractWorkspace.tsx`: goes to the section once it is drawn, also with the keys of the list behind the anchor |
| WB18 label "Default markup (%)" | **fixed now** | `settings/CatalogDefaultsCard.tsx`: `block` (the card is in `settings/`, not in `catalog/`) |

## Deviations

1. **More than one commit for some points.** S1, S20, U1 and L15 have a second commit each, from the review or from the trial in the browser.
2. **WB17, the strict comparison in `showSignedAgain` stays.** It is right there: when the address holds more than the anchor, the click changes the address and the browser reports that itself. Only an address that is exactly the anchor needs the extra event. The new part uses `isSignedAgreementsAnchor`.
3. **WB17, the shared `useScrollToHash` is not used**, because it knows only an address that is exactly an id. The shared `scrollWithinNearest` is.
4. **WB17, the section comes into view but the focus stays at the top of the page.** To move it there, the section needs `tabIndex={-1}` in `ContractAgreementsSection.tsx`, which is not in this package.
5. **U1, the label "hold after release"** was wrong in fr-FR, fr-CA, es-419 and tr-TR against the English one. The new help names it, so it is corrected in these four.
6. **L15, `AiForOfficeLists.contract.test.tsx` is changed**, because it asserts the old label "Policy".
7. **S20:** when the quiet re-read after a change fails, the list stays, because it shows the change already. After Re-test a failed re-read shows its error, as before.
8. In `InboundEmailCard.tsx` the other switches and the triage organization still save at once. Only the unknown senders were asked for.

## Checks

| Check | Result |
|---|---|
| Tests of the changed folders (`components/settings`, `clientAi`, `patches`, `contracts`, `lib/i18n`) and every web test that reads the source from disk | 659 of 659 files, 12668 tests passed, 1 todo. Run before the last commit (the look of the locked policy); the folder `clientAi` ran again after it: 10 of 10 files, 171 tests |
| `npx astro check` | passed on the final state (as part of `pnpm pre-pr`) |
| `pnpm pre-pr` | 79 of 80 checks passed. `golangci-lint` failed: the header `pcap.h` is not installed where it ran, so it could not read the Go agent. This branch changes no Go file |
| Build of the web application | passed |
| API, contract and integration tests | not run, because nothing under `apps/api` changed |
| Review | one reviewer, one round; what was right is repaired |

### Seen red first

- S1: 6 tests (no Save button; a request at every choice); later 1 (the draft to route came back with another organization)
- S20: 3 tests ("Loading" in place of the list); later 2 (text of a failed save replaced; error after Re-test hidden)
- S17, L15, U1, ST20, ST22: 13 tests (missing alert, note, label, description, class; the browser's own text shown); later 1 for the locked look
- WB17: 4 tests (active and draft contract, with and without the keys of the list: nobody scrolled)
- WB18: 1 test

### Tried in Chromium with the keyboard

The built application with made-up answers of the API, no server behind it.

- S1: two arrow keys send nothing, Tab leads to Save, Enter sends one request with the last choice, the focus stays.
- S17: Enter in the empty form shows three reasons, each tied to its field; the focus is in the first; nothing is sent.
- S20: with a slow re-read the list and the focus on Save stay; a second Enter sends nothing.
- L15: a person with `organizations:write` can edit. One without it gets "View policy", the note, every field of the policy locked and no Save. The sample text stays open, because it only tries the rules.
- U1: the three number fields carry their help.
- ST20: at 1280, 1024 and 360 px the code fits and the page is not wider than the window.
- ST22: with the connection cut, only the page's own words are shown.
- WB17: for an active and a draft contract at 1280 and 360 px, the section is in view after opening the link and after a reload. Without the anchor the page stays at the top.
- WB18: the label stands 4 px above its field.

## To look at in a browser

Only what made-up answers and a script cannot show.

1. **S1, S17 with a real screen reader.** Settings > Ticketing > Email: choose another option under Unknown senders, then Tab: "Save: Unknown senders" is read. Settings > Users > Invite: send it empty; the reasons are read. Data: any partner administrator.
2. **S20 against the real server.** Settings > Ticketing > Email, a connected Microsoft 365 mailbox: save a gateway such as `mx.example.com`, then reload; it is still there. Press Re-test and Disconnect too. Data: a connected mailbox.
3. **L15 with a real role.** A partner role with `organizations:read` and without `organizations:write`: AI > Breeze AI for Office > actions of an organization > View policy. Data: an organization with a mapped tenant.
4. **WB17 with a long contract.** Open `/contracts/<id>#signed-agreements` for a contract with many lines and deliverables; the section must be in view after all parts have arrived. Data: a signed agreement on that contract.
5. **U1 in the other languages.** Patches > Update rings > New ring, for example in German and French, on a phone: the help texts are longer than before.

## Decisions for the owner

1. **Names in the form of an update ring.** "Install enforcement", "Deadline" and "No deadline" promise more than happens: nothing is installed when the days pass, and without a value a patch is overdue as soon as the hold ends. *Recommendation:* rename them to "Compliance deadline" and "Due when the hold ends", in the form and the documentation together.
2. **The reboot grace of a ring does nothing.** It is stored and returned, and nothing reads it. *Recommendation:* take the field out of the form until something uses it.
3. **Other switches of the email card save at once**, next to one with Save. *Recommendation:* leave the switches, which are one press each; give the triage organization list a Save too, because arrow keys change it at once in some browsers.
4. **A second new enrollment key replaces the first one on screen.** *Recommendation:* leave it; the box says that the key is shown only once.

## Lines for files of others

- `apps/web/src/components/configurationPolicies/featureTabs/PatchTab.tsx`, about line 706: remove the `<span>` with `patchTab.rebootGrace` and `selectedRing.gracePeriodHours`. It shows a value of the ring that is not used.
- `apps/api/src/services/aiToolsPolicyPrereqs.ts`, lines 331 and 332. They tell the AI that the two values force an install and a reboot:
  ```ts
  deadlineDays: { type: 'number', description: 'Days after the deferral ends until an approved, missing patch counts as overdue in patch compliance (optional). Installs nothing.' },
  gracePeriodHours: { type: 'number', description: 'Stored with the ring, not enforced (default: 4). Reboot timing is set in the policy patch settings.' },
  ```
- `apps/web/src/components/contracts/ContractAgreementsSection.tsx`, for deviation 4: `<section id="signed-agreements" tabIndex={-1} …>`, and `section.focus({ preventScroll: true })` after the scroll in `ContractWorkspace.tsx`.
- `apps/docs/src/content/docs/features/ticketing.mdx`, after "Pick the **Default triage organization** from the dropdown…" (line 428):
  > A choice under Unknown senders takes effect when you select **Save**.
- `apps/docs/src/content/docs/features/ai-for-office.mdx`, after the sentence on permissions (line 183):
  > Without organization write access, the list offers **View policy** instead of **Edit policy**, and the policy opens read-only.
- `apps/docs/src/content/docs/features/update-rings.mdx` says the truth about both fields already; nothing to change.

## Release note

- Email to tickets: what happens with mail from unknown senders changes only when you select Save. Before, moving through the options with the arrow keys saved each of them.
- Saving the trusted gateways of a Microsoft 365 mailbox no longer replaces the list with "Loading".
- Inviting a user: each field says what is missing, also to screen readers.
- Breeze AI for Office: without the right to change organizations, the policy of an organization opens read-only.
- Update rings: the help texts say what the rollout order, the deadline and the reboot grace really do.
- A link to the signed agreements of a contract leads to that section.
- Organization branding shows the whole colour code, and the event log settings name a lost connection in your language.

## Pull request text

**fix(web): the settings pages that were left, by keyboard and screen reader**

### Summary

Repairs the remaining keyboard and screen reader points on the settings pages, and a few found on the way through the contract and catalog pages. Web only: what is sent and to which route stays the same.

- **Email to tickets:** the choice for unknown senders is a draft with Save and Discard. Each arrow key saved before, also "Drop silently".
- **Microsoft 365 mailbox:** after saving gateways or disconnecting, the list, the focus and typed text stay.
- **Invite a user:** each reason stands at its field, is tied to it and is read out.
- **Breeze AI for Office:** the policy is read-only without `organizations:write`, and the list says "Edit policy" or "View policy".
- **Update rings:** the help texts say what rollout order, deadline and reboot grace do. The deadline installs nothing; it decides when a patch counts as overdue.
- **Contracts:** a link to `#signed-agreements` leads to the section once the contract is read.
- **Small ones:** the colour fields of the branding show the whole code, the event log settings no longer show the browser's "Failed to fetch", and the label of the default markup stands above its field.

### Linked Issues

Refs #14905

### Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** a few settings pages, the form of an update ring, the contract page

### Type of Change

- [x] Bug fix

### Testing

- [x] Existing tests pass: those of the changed folders and every web test that reads the source
- [x] Added new tests: each point has one that was red before its repair
- [x] Manual testing: each point in Chromium with the keyboard, on the built application with made-up answers of the API

### Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. Each keeps its home, level and resolver; the count of places is the same before and after.
- [x] Pages: no new page, list or overlay. It uses the shared `ReadOnlyNote`, `lockedFields`, `useMayChange`, `useUnsavedForm` and `scrollWithinNearest`, and adds no hand-written table, overlay, tab strip, search box or formatter.

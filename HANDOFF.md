# Keyboard and screen reader: the remaining settings forms

Branch `fix/keys-last-settings-forms`, from `origin/fix/shared-parts-joined-28` (`4c257a0d72`). No pull request is open.

| Point | Result | Where |
|---|---|---|
| S1 | **Fixed now** | `OrgAiDataPolicyCard.tsx`: a choice is a draft with Save and Discard. An arrow key sends nothing. |
| S4 | **Fixed now** | `EnrollmentKeyManager.tsx`: the box of a new or rotated key takes the focus, named "New key, shown once" and described by the warning. The key is in neither text and in no live region. Copy is the next stop. |
| S5 | **Mostly fixed already**, rest fixed now | `OrgBrandingEditor.tsx`: the logo field could be reached and its button showed a ring already (`sr-only` input, `focus-within:ring-2`). New: the name of the picture is part of the field's description. |
| S14 | **Fixed now** in the event log form, **was fixed already** in the approval tab | `OrgEventLogSettings.tsx`: every field has a real label; "Not set" stays as sample text. `OrgApprovalSecurityTab.tsx` only shows values today and has no field. |
| S17 | **Fixed now** | `ApiKeyForm.tsx`: a refused submit puts the focus on the first wrong field, its reason is tied to it. |
| S20 | **Fixed now** | `OrgAiBudgetSettings.tsx`: "Loading" only for the first read of an organization; after a save the focus is still on the button. Same rule in `OrgAiProcessingToggle.tsx` and `OrgAiApprovalTimeoutCard.tsx`, whose buttons were switched off while they saved. |

**Needs a line in a file of others before the merge:** see "Lines for files of others", 1. Without it a draft of S1 is lost without a question when the tab or page is left.

## Deviations

1. **S1 covers the whole card.** The two day fields saved when they were left. With a Discard button beside them, a click on Discard would have saved them first. `docs/agents/settings.md`, rule 7, asks for one way to save per card. So the level and both day fields have one Save, which sends only what was changed. What a choice means and who may set it is unchanged.
2. A refused number of days stays in its field with the reason below it. Before, it was put back and a message appeared.
3. A cleared field for tool outputs now names the value it inherits. It named the organization's own value, the one just cleared.
4. `ApiKeyForm.tsx` uses `noValidate`: the browser's own bubbles came before the form's reasons and were not tied to the fields. A rate limit that is no whole number has a reason of its own (new text).
5. A long enrollment key wraps and no longer scrolls sideways. A box that scrolls is a Tab stop in Chromium, and it would have come before Copy.
6. Closing the box of the new key gives the focus back to what had it before, else to "Create key".
7. If a window of the key list is open when the key arrives, the focus moves only once that window has closed.
8. While saving, the buttons are `aria-disabled` and ignore a second click. `disabled` stays for a lock or a missing permission.

## Checks

All on the last commit of the branch (`ef9d0076ff`).

| Check | Files | Result |
|---|---|---|
| Web tests that read the source from disk | 215 of 215 | 4944 passed, 1 todo |
| Tests in `src/components/settings` and `src/locales` | 337 of 337 | 6401 passed |
| `npx astro check` in `apps/web` | 7019 | 0 errors, 0 warnings |
| `pnpm pre-pr` | 71 checks | 71 passed, 0 failed, 0 skipped |

The two test runs overlap: together 509 of the 3543 web test files ran. Not run: the other web tests, and the API, contract and integration tests (nothing under `apps/api` changed). Node was 22.24.0, the repository pins 22.23.4.

**Seen red first:** with the new tests and the old code, 35 of 194 tests in 8 files failed, each for its point (focus on the page, missing `aria-*`, a PUT at the click, no Save or Discard, form replaced by "Loading", answer of another organization shown, fields without a name). The two tests added after the review were red as well (no reason for "e", placeholder with the own value).

**Review:** one reviewer read the difference, four findings.
- The missing line in `OrgSettingsPage.tsx`: below, the file is not mine.
- Text without a number in a day field could count as "inherit": fixed.
- The wrong inherited value in the placeholder: fixed.
- A late answer to "Rotate" moves the focus to the key box although the person is somewhere else by then: left. The key is shown once, and the brief asks for the focus.

## To look at in a browser

None of this was looked at in a browser here. Each step: an organization's settings, as a person who may change them.

1. **AI tab, data policy** (partner level "Any path, with approval"). Go through the levels with the arrow keys: no message, no request. Save with Enter: the focus stays on Save. Change again, Discard: the saved level is back.
2. **Same card, 90 days stored for tool outputs.** Clear the field and type `e`, Save: "Enter a whole number of days", focus in the field. Discard: 90 is back and the `e` is gone. Clear it and Save: the organization inherits again.
3. **Same card, after line 1 below is in.** Change the level and open another tab: the page asks first.
4. **AI tab, budget and approval mode.** Change a value and save with Enter: the form stays, no "Loading", focus on Save.
5. **AI tab, AI processing switch and approval timeout.** Use each with the keyboard: the focus stays.
6. **Enrollment keys, screen reader on.** Create a key, then rotate one (test site, test key): "New key, shown once" and the warning are read, the key is not. Tab goes to Copy. Close the box: the focus is back on a button of the page.
7. **Same box at 375 px:** the key wraps, nothing scrolls sideways.
8. **API keys, new key.** Send it empty: focus on the name, reason read out. Name filled, no scope: focus in the scopes. Rate limit `1.5`: focus in the rate limit with its reason.
9. **Event log tab, screen reader on.** Tab through the form with each kind of sign-in: every field says its name, also an empty one.
10. **Branding tab, with a logo stored.** Tab to Upload: a ring shows, and the description names the present picture. Choose a file: the description names the file.

## Decisions for the owner

1. **One Save for the whole data policy card?** Recommendation: yes, as built. The other way is a Save for the level alone beside fields that save when left.
2. **Same focus rule for the remaining Save buttons?** In `OrgEventLogSettings.tsx` and `OrgBrandingEditor.tsx` Save is still `disabled` while it saves, and so is "Remove logo"; no point named them. Recommendation: yes, in a later change. The error box of the event log form has no `role="alert"` either.

## Lines for files of others

1. `apps/web/src/components/settings/OrgSettingsPage.tsx`, line 891, needed with this branch:

   ```tsx
   <OrgAiDataPolicyCard orgId={effectiveOrgId} onDirty={handleDirty('ai-data-policy')} />
   ```

   A test for it in the page's tests: change the level, open another tab, expect the question about unsaved changes. `OrgSettingsPage.permissions.test.tsx` mocks the card, so it does not notice that the line is missing.

2. `apps/docs/src/content/docs/features/ai.mdx`, section "AI data & privacy", at the end of the first paragraph:

   ```
   On an organization's card, a change takes effect when you click **Save**; **Discard** brings the saved values back.
   ```

## Release note

- **Settings are easier to use with a keyboard and a screen reader.** An organization's AI data policy is now saved with **Save**, and **Discard** brings the saved values back; before, each choice was saved at once. A new enrollment key is announced as soon as it appears, without the key being read aloud. The form for an API key goes to the first field that is wrong and says why. All fields for event log forwarding have labels. The AI budget form stays in place while it saves.

## Pull request text

fix(web): keyboard and screen reader on the remaining settings forms

Refs #14905

Brings the last settings forms of an organization to the same behavior with keyboard and screen reader as the others.

- **AI data policy:** the level and both retention windows are one draft with Save and Discard, as on the partner card. Before, an arrow key in the level saved each step. Only changed fields are sent; a refused draft stays.
- **Enrollment keys:** the box of a new or rotated key takes the focus and is read out as "New key, shown once". The key itself is in no live region and no label. Copy is the next stop. When and how often a key is shown is unchanged.
- **API key form:** a refused submit goes to the first wrong field, with its reason tied to it.
- **Event log forwarding:** every field has a label.
- **AI budget, approval timeout, AI processing:** the form stays while it is read again, and the focus stays on the button that was used.
- **Logo:** the description of the field names the present picture.

Settings rule 9: no setting is added. The AI data policy keeps its home and its levels; places where it is configured: 2 before, 2 after (partner, organization).

New texts are in all 8 languages. No API change, no migration.

Tests: new ones for each point, seen red first. 337 files in `settings` and `locales`, 215 files that read the source, `astro check` and `pnpm pre-pr` pass. Not looked at in a browser yet.

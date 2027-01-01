| Point | Result |
|---|---|
| S14 `OrgSecuritySettings.tsx` | fixed now |
| S14 `OrgMlFeaturesCard.tsx` | fixed now |
| S17 `KnownGuestsSettings.tsx` | fixed now |
| S17 `sendingDomains/SenderIdentitiesForm.tsx` | fixed now |
| S17 `FlowLimitsSettings.tsx` | fixed now |
| S19 `OrgPortalUsersEditor.tsx` | fixed now, in the shared `Drawer`; one way of losing typed text needs one line in a file of others (below) |
| S23 `sendingDomains/DnsRecordsTable.tsx` | fixed now |

No point was fixed already, and none was left out. The other files that the findings name were not touched.

Branch: `fix/keys-organization-settings`, from `origin/fix/shared-parts-joined-24`, 2 commits. Only the client; no API, no migration.

## What changed

- **Security:** all eight fields without a tied label have one now (five numbers, two lists, the IP allowlist). "Not set" stays as sample text.
- **AI features:** each list has its label, and what it does as its description.
- **Known guests, sender addresses, flow limits:** a refused save puts the focus in the first wrong field, with `aria-invalid`, the reason tied to it and `role="alert"`. Flow limits also ties help, inherited value and ceiling to the field; a refusal by the server goes back to its field, unless the person went on to another control.
- **Portal invitation:** opens in the shared `Drawer`; Escape, Cancel, the X and a click beside it ask before typed text is lost; Enter sends; the focus goes back to "Invite user".
- **DNS records:** "Copy: TXT send.example.com".

## Deviations and choices

1. The decided pattern for a control that saves was applied to every save control in these files, not only where a finding names one: Save security, Save mTLS, the AI feature lists, Add (known guest), Save and "Use the standard sender", Save (flow limits), Send invite, Invite pending. They are `aria-disabled` with a guard.
2. Save in flow limits and Send invite are no longer off with a wrong value: a press leads to the wrong field. The error of the invitation's address therefore comes with Send, no longer while typing.
3. Cancel in the invitation used to keep the text for the next opening. It now asks, and then clears it.
4. Known guests, not in S23: Remove names the guest, and after a removal the focus goes to the guest that took its place (`useListFocus`).
5. `SenderIdentitiesForm` no longer builds a row anew after a save (that lost the focus); it fills the fields from the stored values instead.
6. mTLS: result and error are in regions that are in the page before the text.
7. Tests that checked `disabled` on these controls now check `aria-disabled` or `readonly`.

## Checks

| Check | Result |
|---|---|
| Tests in `components/settings` | 301 of 301 files, 5307 tests passed |
| Web tests that read files from disk | 218 files: 207 outside settings (4820 passed, 1 todo), the other 11 are in the row above |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 512 hints |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: nothing under `apps/api` changed |
| Browser, real screen reader, e2e | not run |

One reviewer read the difference: no serious defect, two small points. One is fixed (focus after "Invite pending"), the other is the line for `OrgSettingsPage.tsx` below. The fix after the review was not reviewed again.

## Seen red

- First run, before any component was changed: 24 tests failed in 7 files. 22 were new and 2 were existing tests adapted to the new behaviour. Reasons: no label tied to the field, focus not in the wrong field, no alert, `disabled` in place of `aria-disabled`, no name on Copy and Remove.
- After the review: 3 more, seen red before their fix (typed text not reported to the page; focus lost after "Invite pending", two cases).

## To look at in a browser

1. Organization settings, Security, nothing stored: Tab through all fields with a screen reader; each says its label. Change a limit, press Save with Enter: the focus stays on Save.
2. Same page, as a person without the right to change organizations: all is off and looks so.
3. Organization settings, AI features: change a list with the arrow keys; the focus stays in it while it saves. Some browsers send a change for each arrow press: the second is ignored while the first is saved.
4. Organization settings, Portal, an organization with many portal users: "Invite user" opens the drawer with the focus in Email. Type a name, press Escape: the question comes. Also at 375 px width.
5. Same place, at least one person "Pending setup": press "Invite pending" with Enter; the focus stays.
6. Partner settings, Known guests, two guests: Add with empty fields (both reasons under their fields, the row does not jump); remove the first guest with the keyboard. Also at 375 px width.
7. Partner settings, sending domains, one verified domain and one waiting for DNS: save a sender address with a wrong Reply-To, then a right one, then "Use the standard sender"; listen to the Copy buttons.
8. Flow limits with an organization whose partner limit is 500: type 501, press Save; the focus goes to the field.

## Decisions for the owner

1. Flow limits and the invitation: Save stays usable with a wrong value and leads to it. Recommendation: keep it, it is the same as in the other forms here.

## Lines for files of others

`apps/web/src/components/settings/OrgSettingsPage.tsx`, line 785. Without it the browser's Back from the Portal tab to another tab still drops a typed invitation without a question (it did so before, too). The prop is there and tested:

```tsx
<OrgPortalUsersEditor orgId={effectiveOrgId} onDirty={handleDirty('portal-users')} />
```

`apps/web/src/components/settings/PartnerSendingDomainTab.tsx` (seen by reading, not changed): when a save worked and the reading after it fails, the whole tab is replaced by the error and the focus is lost. Keeping the last data on screen would fix it.

Documentation: no page describes the changed steps, nothing to change.

## Release note

Organization and company settings are easier to use with the keyboard and a screen reader: fields say their labels, a save that is refused takes you to the field that needs attention and reads out why, and Copy and Remove buttons say what they act on. Inviting a portal user now opens in a side panel that asks before it discards what you typed.

## Pull request text

fix(web): organization and company settings work with the keyboard and a screen reader

Refs #14905

On these settings pages some fields had no name for a screen reader, a refused save said nothing, the portal invitation opened unnoticed below the list, and Copy buttons all sounded the same.

- **Security and AI features:** every field is tied to its label.
- **Known guests, sender addresses, flow limits:** a refused save puts the focus in the first wrong field, with the reason tied to it and read out.
- **Portal users:** the invitation opens in the shared `Drawer`, asks before typed text is lost, and gives the focus back to its button.
- **DNS records and known guests:** Copy and Remove name their object.
- Controls that save use `aria-disabled` with a guard in the handler, so the focus stays on them and a second press sends nothing.

Behaviour to know: Save in flow limits and Send invite stay usable with a wrong value, and a press leads to the field. Cancel in the invitation asks and then clears the text; it used to keep it.

Settings: no setting is added or moved.

**Tests:** 301 files in `components/settings` (5307 tests), the 207 other web tests that read files from disk (4820 tests), `astro check` without errors, `pnpm pre-pr` 71 of 71. Not checked in a browser.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEgrpKTVN6mEU6DxWG

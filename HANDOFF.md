# Handoff: policies, backup and sign-in after the third walk

Branch `fix/policy-backup-and-sign-in-third-walk`, from `origin/fix/shared-parts-joined-53`. No pull request opened.

| Point | State | What changed |
|---|---|---|
| 1. Backup: Edit and Test connection move | fixed now | The result has a line of its own under the row, at the right edge; `ml-auto` on the buttons. Same `role="status"` element, in the page before its text. |
| 2. Switches squashed | fixed now | Maintenance, Security and Warranty use `W/shared/Switch.tsx` (same look). Only the class `shrink-0` in `backupTabPrimitives` (plus `gap-4`), Device lifecycle, Helper, peripheral policy and backup profile. |
| 3. VM restore: hint sticks to Back | fixed now | `gap-3`. |
| 4. Sign-in: Tab order | fixed now | Address, password, forgotten password, sign in. Same look at every width. |
| 5. Single sign-on says "Failed to fetch" | fixed now | `login.completeSignInFailed` at all three places. The cause goes to the browser console. |
| 6. Message covers the password field | fixed now | No corner message for `reauth_required` where the surface shows the field. In the run card the focus goes to the field. |
| 7. Update rings: placeholder | fixed now | "When the hold ends" in 8 languages. |
| 8. Import of scripts on a phone | fixed now | `min-h-10`, `flex-wrap` on the row, `py-1` for a label that still breaks. |
| 9. Quick start of Backup: sign | fixed now | `shrink-0`. |

## Deviations

1. **Point 2, why not `Switch` everywhere.** `backupTabPrimitives` and `BackupProfileEditor` have a focus ring of their own, Device lifecycle is red and the peripheral form has another colour and size: the shared part would change the look. `HelperTab` got only the class, as asked. The switches in Security (no role, no name) and Warranty (no name) now have both.
2. **Point 4, no eye.** The sign-in form has no show/hide button today, so Tab is address, password, forgotten password, sign in. I added none. No other form of `apps/web` has this link beside a password field; the portal form (`apps/portal`) already has it after the field.
3. **Point 6 touches one file more.** The rule in `L/lib/intentApprovals.ts` applies to each caller that passes `reauthRequiredMessage`. These are exactly the three with a field: run card, chat approval card, approvals page. The approvals page left the reading aloud to the corner message, so `W/approvals/ApprovalsInbox.tsx` has two changed lines that make its own announcement say it. There and in the chat card the focus is unchanged; an existing test of the approvals page asks for that.
4. **Point 9 is in another file:** `W/configurationPolicies/featureTabs/BackupTab.tsx`, not under `W/backup`.
5. **Existing tests changed because the behaviour was decided anew:** the Tab order in `LoginForm.keyboard.test.tsx`, the text "Authentication bootstrap failed" in the two `LoginPage` tests, and the place of the focus in `AiRunCard.reauth.test.tsx`.

## Measured in a browser

Chromium, the real components with the real styles and made-up answers of the API, on a temporary page that is not committed. After the change: 360, 768, 1024 and 1280 px, English and German. Before the change: 360 and 1280 px (the switches: 360 px).

| Point | Before | After |
|---|---|---|
| 1 | German 1280 px: 74 to 118 px to the left and 25 px down. 360 px: up to 189 px to the side and 32 px down | 0 px at every width, in both languages, while testing, after success and after failure |
| 2 | 360 px: down to 22 px wide instead of 44 | 44 x 24 px everywhere |
| 3 | 360 px: 0 px to Back | 12 px |
| 4 | Tab: link, password, sign in | password, link, sign in. Label, link, field and button at the same coordinates as before at 360 and 1280 px |
| 5 | "Failed to fetch" | the translated sentence |
| 6 | corner message, focus not in the field | no message, focus in the field |
| 7 | | German takes 133 of 278 px at 360 px. The final French text is longer and was not measured |
| 8 | 360 px: two lines, 1 px too high for the button | one line, 40 px high, the buttons below each other |
| 9 | German: 12 px wide at 360 px, 13 px at 1280 px | 16 px |

Themes: the sign-in form and the run card were opened in light and dark, the others in light only. No colour class changed.

## Checks

- **Web tests:** 947 of 3760 files ran: all of the eight component folders that changed, all of `L/lib`, and every web test that reads the source from disk. 18447 tests passed, 3 failed:
  - Two were lists that may only get shorter (`controls-have-names.txt`, `humanizedKeyBaseline.json`). I removed the three entries that this work corrected; both are green.
  - `W/backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view", **still fails. It fails the same way on the starting commit** and the tab strip is not mine, so I left it.
- After the last small edits (two French texts, `py-1`, one test line) 71 files with the affected tests ran again: 70 green, and the same one red.
- **`npx astro check`:** Result (7266 files):  - 0 errors - 0 warnings - 535 hints.
- **`pnpm pre-pr`:** 81 of 82 passed. The Go lint stopped because a system header was missing on this machine. With the header installed it ran by itself: 0 issues. No Go file changed.
- **API, contract and integration tests:** not run, no route or service changed.
- **Review:** one reviewer read the difference and found nothing serious. Taken: `py-1`, the clearer French text, one assertion that proved nothing. Left for the owner: decisions 1 to 4.

## Seen red first

22 tests, each for the reason it is about:
- Point 1: the result stood in the row of the buttons.
- Point 2: eight tests, `shrink-0` missing; Security and Warranty: no switch with that name.
- Point 4: two new tests (focus on the link; Enter did not sign in) and one adapted test.
- Point 5: two new tests ("Failed to fetch" on the page) and three adapted ones.
- Point 6: a toast was shown; the focus was not in the field (two tests); the approvals page did not read it out.
- Point 7: the placeholder said "No deadline".

Points 3, 8 and 9 are layout only and were measured instead. Two new tests were green from the start and guard what must stay: a late answer does not take the focus from another control, and any other refusal still gets its message.

## To look at in a browser

1. Policy, Backup, a destination of the S3 kind that is chosen: press Test connection twice without moving the pointer, once with working and once with wrong access data. 360 and 1280 px, German.
2. Policy, tabs Backup, Maintenance, Security, Breeze Assist, Warranty and Device lifecycle at 360 px in German: every switch is a full pill.
3. Sign-in with an account under `example.com`: address, Tab, password, Enter.
4. Sign-in with a single sign-on provider while the API is stopped: press the provider's button after the page has loaded. German.
5. A run with a step that needs a password (critical, `supervised`), in the chat at 360 px: press Approve. No message in the corner, the cursor is in the field. Then with a screen reader, and with an account that has neither password nor authenticator: the notice with the link to the profile appears and the focus stays on Approve.
6. The same request on the approvals page, with a screen reader: the sentence is read once.
7. A new update ring in French at 360 px: the placeholder of the deadline is not cut off. Scripts, Import at 360 px. Restore as a VM, first step, no backup chosen, at 360 px. Policy, Backup without paths, German: the three quick-start cards.

## Decisions for the owner

1. **Space between text and switch.** Only the backup rows got `gap-4`. In the other rows a long text can now end right at the switch on a phone; the "Beta" badge of the HP row in Warranty touches it. Recommendation: `gap-4` on the rows of Maintenance, Security, Warranty, Breeze Assist, Device lifecycle and the backup profile.
2. **Update ring without a hold.** An empty deadline then counts from the release, and the placeholder says "When the hold ends". The help text under the field covers it. Recommendation: keep the decided words.
3. **After a successful sign-in** a page change that fails can still show the browser's own words (`LoginPage.tsx`, about line 227). It was named as the model, so I left it. Recommendation: the same translated text there.
4. **Chat approval card:** it asks for the password in place too, and the focus does not go to its field. Recommendation: do there what the run card does now.

## Lines for files of others

- `W/configurationPolicies/featureTabs/FeatureTabShell.tsx`, line 378: the sign in the head of each tab is squeezed at 360 px in German. `flex h-10 w-10 items-center` becomes `flex h-10 w-10 shrink-0 items-center`.
- `W/configurationPolicies/featureTabs/MonitorsTab.tsx`, line 589: the switch there lacks `shrink-0` as well.
- Seen at 360 px in German, before and after this change: the tabs Backup, Security and Device lifecycle and the backup profile are 7 to 28 px wider than the window on my test page. I did not look for the cause.
- `W/backup/BackupTabStrip.tsx` or its test in `W/backup/backupTexts.test.tsx`: see Checks, red before this work.
- Documentation: no line needed. No page under `D/` was changed.

## Release note

- Backup in a policy: Edit and Test connection stay where they are when the result of a test arrives.
- Switches in policies keep their shape on small screens.
- Sign-in: Tab goes from the address straight to the password.
- Single sign-on that cannot reach the server says so in your language.
- Approving a step that needs your password puts you into the password field, and no message covers it.
- Update rings: an empty deadline says "When the hold ends".
- Small layout repairs on phones in the script import, the VM restore and the quick start of Backup.

## Pull request text

fix(web): policies, backup and sign-in after the third walk

Refs #14905

Nine small faults from a walk through the running product:

- **Backup in a policy:** the result of Test connection has its own line, so Edit and Test connection no longer jump (up to 189 px before, 0 now).
- **Switches** keep their 44 px beside a long text. Maintenance, Security and Warranty use the shared `Switch`; the Security and Warranty switches now have a name for screen readers.
- **Sign-in:** Tab goes address, password, forgotten password, sign in. The form looks as before.
- **Single sign-on** that cannot start shows the translated sentence instead of "Failed to fetch".
- **Approvals:** no corner message for `reauth_required` where the surface shows the password field itself. The run card moves the focus into the field, unless the person went on meanwhile. The approvals page reads the sentence out itself.
- **Update rings:** an empty deadline says "When the hold ends", in 8 languages.
- **Phones:** script import buttons, the hint in the VM restore and the quick-start signs of Backup keep their shape.

Web only: no API change, no migration, no change to who may do what.

Tests: unit tests for the behaviour, seen red first. Layout measured in Chromium at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCyzPtJAELvk2TzYJs

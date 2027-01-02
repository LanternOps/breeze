# Handoff: adding a device and the fleet pages

Branch `fix/adding-devices-and-fleet`, from `origin/fix/shared-parts-joined-43`. No pull request is open. Nothing under `apps/api` was changed, and there is no migration.

| Point | Result | What is so now |
|---|---|---|
| DV10 | fixed now | The devices that connected stand above the steps and stay at the top while the steps scroll. The token button wraps on a phone. |
| RE6 | fixed now | Remediate needs `devices:execute`. Acknowledge, Dismiss and Reopen need `devices:write`. With neither, there is no row of buttons. |
| RE20 | fixed now | Every figure shows its whole name at 360, 768, 1024 and 1280 px, in English and German, also beside a "failed" badge. |
| DV15 | fixed now (the two files under `fleet/`) | A run reads "Restart a service", "Reboot devices" or "Run a script" in the person's language. |
| F1 | fixed now | Each read is asked for only with the permission of its route. The warning names only a read that failed. |
| F2 | fixed now | One heading ("Findings") and one Refresh, which reads the figures and the findings. |
| DV20 | fixed now | The list stays as it is. A sentence above it says that it is of all organizations while one is chosen in the header. |
| RE24 | fixed now | "Waiting for approval of the action." for a task that is one action. Steps of a plan keep their sentence. |
| RE2 | fixed now | The refusal stands above the part that scrolls, as an alert. |
| RN15 | fixed now | While a script proposal is open, its row has no buttons of its own. |
| F3 | fixed now | A late preview, refusal, apply result or rollback result of another opening is dropped. |
| WA5 (added later) | fixed now | Enter in the password or code field approves the request, once. A person without an approver device is told to register one in place of being asked for the password. |
| WA19 (added later) | the same as F2, fixed now | No commit of its own: F2 had already left one heading and one Refresh. |

None was left out.

## Deviations

- **RE20:** `min-w-[13rem]` instead of the tried `11rem`. With 11rem "Active deployments" was still cut at 768 px (113 of 114 px; German 113 of 131). At 1024 and 1280 px the columns are the same with both. A "failed" badge now goes under a name that it would cut: before, it left German "Patches" no room at all.
- **RE6:** Reopen is gated too. It uses the same route as Acknowledge and Dismiss.
- **RN15:** "Always allow" is left out with Approve and Deny, because it approves without ticks as well. Calling off a denial puts the focus on the proposal's own toggle, as the row's Deny is not there then.
- **F2:** the list's sentence "Cross-device patterns worth one action instead of many" went with its heading, and its key left all 8 language files. The page's own description says the same.
- **F3:** a question about a rollback that is open when the design changes closes, because its yes would have rolled back the other design.
- **DV10:** controls in the window have a scroll margin, so that the keyboard never lands on one that is hidden under the list of devices.
- **WA5, Enter:** it does nothing while the row's script proposal is open, because the window of that one asks for ticks that Enter would not send. It also does nothing when the key is held down or confirms composed text.
- **WA5, the device:** the page reads the person's own devices once, and only when a request is listed that needs both a device and a password; it reads them again when the person comes back to the window. Until the answer is there the field is not shown. When the read fails the field is shown as before. A key on a phone does not count, as the browser's check cannot use it. Approve is grey without a device; Deny works. This is in a small new file beside the inbox, `approvals/useApproverDeviceState.ts`.
- **Commits:** one for each point, plus four: one for RE20 (11rem to 13rem) and three after the reviews (DV10; RE20 and F1 together; WA5). WA5 came after the review, so a second reviewer read that commit alone. I did not rewrite pushed commits.

## Checks

| Check | Result |
|---|---|
| Every test of the 7 changed folders (devices, fleet, admin, aiOperator, configurationPolicies, approvals, fleetDesign) and every web test that reads the source from disk, before WA5 | 912 of 912 files, 16,956 tests passed, 1 is a todo |
| After WA5, which changed only `approvals/`: that folder and every web test that reads the source from disk, on the last commit | 254 of 254 files, 5,805 tests passed, 1 is a todo |
| `npx astro check` in `apps/web`, last commit | 7,209 files, 0 errors, 0 warnings |
| `pnpm pre-pr`, last commit | 80 of 80 passed. The first run had 79: the Go lint could not find the `libpcap` header on the machine. It passed once that was installed. |
| Production build of the web app | passed, before WA5 |
| API, contract and integration tests | not run: no route and no service changed |
| Review | one round, and one for WA5 alone; neither found an approval that is easier to give |

WA5 was tested in unit tests only, not in a browser: see steps 10 and 11 below.

### Numbers from a browser

Built web app, made-up answers of the API, 800 px high. The values are the same in English and German unless both are given.

| | Width | Before | After |
|---|---|---|---|
| DV10: "Generate token" past the edge of its box | 360 | 26 px outside | 145 px inside |
| | 375 | 11 px outside | 160 px inside |
| | 768, 1024, 1280 | 270 px inside | the same |
| DV10: top of "… is connected" as the window opens | 360 | 1271 (not in view) | 180 |
| | 375 | 1255 (not in view) | 180 |
| | 768, 1024, 1280 | 939 (not in view) | 132 |
| DV10: the same, scrolled to the end | all | 599 to 611 | 32 |
| DV10: controls hidden under 8 listed devices, going back with Shift+Tab | all | does not apply | 0 |
| RE20: names cut (en / de) | 360 | 0 / 1 | 0 / 0 |
| | 768 | 2 / 2 | 0 / 0 |
| | 1024 | 2 / 4 | 0 / 0 |
| | 1280 | 2 / 3 | 0 / 0 |
| F2: Refresh buttons on the page | all | 2 | 1 |
| RE2: top of the refusal (en / de) | 360 | -1011 / -1155 | 114 |
| | 768, 1024, 1280 | -443 / -555 | 114 |

The page is never wider than the window, before or after. The small page that measured this is not in the branch.

### Seen red first

- **DV10:** the connected devices stood after the first control, on both tabs.
- **RE6:** a person who may only read had Remediate, Acknowledge and Dismiss (five sets of permissions, and a permission that goes while a note is typed).
- **DV15:** `restart_service`, `reboot` and `script` on the page, in both files.
- **F1:** `/automations` was asked for without the right to it. The warning named more than the read that failed, and stayed when the permissions arrived. After the review: a person without `devices:read` was asked for seven reads.
- **F2:** the headings were "Findings" and "Fleet Findings". The page's Refresh did not read the findings.
- **DV20, RE24:** the sentence was not there.
- **RE2:** there was no alert.
- **RN15:** the row had `approve` and `deny` beside the open proposal. The focus was lost after a denial was called off.
- **F3:** the first design's preview, refusal and result showed for the second one, and ended its waiting.
- **WA5:** Enter sent nothing from either field. The password was asked for without a device, and before it was known. After the review: the Approve of the open proposal asked for a password whose field was not there, and the Enter that confirms composed text approved. The test "nothing is sent while the proposal is open" passes without the change, too; it was seen red with that condition taken out.
- **RE20** and the wrapping button of DV10 are layout: see the numbers.

## To look at in a browser

1. **Add device, a real device.** Data: one organization with a site, one computer to enrol. Open Devices > Add, tab "CLI Commands", make a token, run the command. "… is connected" appears above the steps without scrolling. Repeat at 375 px and in the dark theme: the green box must cover what scrolls under it.
2. **/fleet as a person who may only read.** Data: one open finding with a finished "restart a service" run, and a person with `devices:read` alone. The drawer has no buttons at its foot, and the history reads "Restart a service".
3. **/fleet as an Org Admin.** Data: none beyond the role. No yellow warning; Automations shows "—".
4. **/fleet, Refresh by keyboard and screen reader.** Data: at least one finding. One heading "Findings"; the arrow turns until both halves are read.
5. **Quarantined Devices.** Data: two organizations, a quarantined device in each. Choose one organization in the header: both devices and the sentence are there. Choose all organizations: the sentence goes.
6. **AI task waiting for approval.** Data: a service recovery task whose restart waits for approval. The step says "… approval of the action."
7. **Policy > Patches > New ring.** Data: a ring name that the server refuses. The message is in view above the form, and a screen reader says it.
8. **Action approvals, a script proposal.** Data: a pending `run_script` request with at least one dangerous pattern. Open it: there is one Approve, grey until the pattern is ticked. Close it: the row's buttons are back.
9. **Fleet design, Apply.** Data: two finished designs and a slow connection. Open Apply on the first, press Back to the second while it loads: only the second one's preview appears.
10. **Action approvals, Enter.** Data: a pending critical request of a colleague, a person with an approver device. Type a wrong password and press Enter: the device check comes, then the refusal, and the field is empty. Type the right one and press Enter twice: it is approved once.
11. **Action approvals without a device.** Data: the same request, a person without an approver device. "Register an approver device…" stands there in place of the password. Register one in a second tab and come back: the password field is there.

## Decisions for the owner

1. **RN15: who may decide a request but not read its proposal's buttons.** The proposal shows its buttons only when it has loaded and the person holds `approvals:decide`. Somebody who may decide their own request without that right sees no buttons while the proposal is open, and has to close it. The same holds while it loads or after its read failed. I followed the brief. **Recommendation:** let `ScriptProposalApprovalCard` say so in one sentence in that case ("Close the proposal to decide"). It is in a file of others, and it makes no approval easier.
2. **RN15: the row's Approve while the proposal is closed** still sends no ticks, as before; by the code the server refuses it when there are patterns to tick. **Recommendation:** let Approve on such a row open the proposal instead.
3. **F2: the name "Fleet Findings".** It is still the name of the list for screen readers and in the filter, and "fleet findings" is in some messages. **Recommendation:** leave it.

## Lines for files of others

`apps/docs/src/content/docs/features/fleet-hygiene.mdx`, line 10, in place of its first three sentences:

> The findings are listed on the **Findings** page (`/fleet`), under the fleet stat cards. In the sidebar, open **AI** and choose **Findings** under **Workers**. The sidebar entry needs the permission to view AI agents (`ai_agents:read`).

The same file, step 1 (line 48):

> 1. **Open the finding** from the list on the Findings page. The drawer shows the **Summary**, **Evidence**, **Affected devices**, and **Remediation history**.

The same file, after the paragraph on dismissing several findings:

> Acknowledging, dismissing and reopening a finding needs the permission to change devices (`devices:write`). Without it, and without the device-execute permission, the drawer shows the finding without buttons.

## Release note

- The Add device window shows a device that connected at the top, where you are looking.
- On the Findings page, people see only the buttons they may use and no longer get a warning about data they may not read. One Refresh reads the whole page.
- An update ring that cannot be created from a policy says why.
- An open script proposal in Action approvals has one Approve button.
- In Action approvals, Enter in the password or code field approves the request. Without an approver device you are told so before you type a password.
- Quarantined Devices says that it lists the devices of all organizations.

## Pull request text

**Title:** fix(web): adding a device and the fleet pages show what matters, in the person's words

**Body:**

## Summary

What a person needs to see was out of view, offered to the wrong person, or written in the program's words.

- **Add device window:** a device that connected is shown above the steps and stays in view. "Generate token" no longer leaves its box on a phone.
- **Findings page:** one heading and one Refresh. The names of the figures are no longer cut. Each figure is read only with the permission of its route, so the warning about incomplete data means a read that failed. The drawer offers Remediate with `devices:execute`, and Acknowledge, Dismiss and Reopen with `devices:write`. A fix is named in words.
- **Update ring from a policy:** the refusal is an alert above the part of the form that scrolls.
- **Action approvals:** while a script proposal is open, only its own buttons decide, and they ask for the ticks. Enter in the password or code field approves the request. A person without an approver device is told to register one before the password is asked for. No approval is easier to give than before.
- **Apply a fleet design:** an answer about a design that was opened earlier is dropped.
- **Quarantined Devices** says that it lists all organizations. An AI task that is one action waits for approval "of the action".

New texts are in all 8 languages. No change to the API and no migration.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the named pages of the web app

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [x] Manual testing: layouts measured in a browser at 360, 768, 1024 and 1280 px, in English and German, with made-up answers of the API

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Lists and overlays: the Findings page stays a list page on its shared parts (`PageHeader`, `StateRegion`, `BulkBar`, `Drawer`). Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDWukMzFuwtHVPR2Pc

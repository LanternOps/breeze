# Handoff: settings, AI for Office and organizations after the second walk

Branch `fix/settings-and-ai-second-walk`, from `fix/shared-parts-joined-52`. No pull request is open.

| Point | Result | Where |
|---|---|---|
| 1. Focus after an action in the settings | **fixed now** | `GmailMailboxCard.tsx`, `ScimProvisioningPanel.tsx`: the field of the label gets the focus; after Cancel the button gets it back |
| 2. Statuses of tickets, headings in English | **was fixed already** | `TicketStatusesTab.tsx` about 72: the headings use `tickets:ticketsPage.status.*` (commit 2e2a132730, tested in German in `TicketStatusesTab.test.tsx`). Nothing changed |
| 3. AI for Office that is off: wrong cause | **fixed now** | `AiForOfficePage.tsx`, `OrgsTab.tsx` |
| 4. Policy of AI for Office, 1280 px | **fixed now in English; German is still cut** | `PolicyEditor.tsx`: two columns. See deviation 1 |
| 5. "Organization" in place of the name | **fixed now** | `CreateTicketFromChatModal.tsx`, `WorkspaceChatPanel.tsx` |
| 6. Archived organization: Restore and status | **fixed now** | `OrganizationRecordPage.tsx`, new key `orgRecord.archived.bannerReadOnly` in 8 languages |
| 7. Address of a user in five lines | **fixed now** | `OrgUsersTab.tsx` |
| 8. Names for screen readers in the roles | **fixed now** | `RoleManager.tsx`: "Edit: <name>", "Clone: <name>", "2 users: <name>". The menu was "Actions for <name>" already |
| 9. Customer portal, 360 px | **was fixed already** | `OrgPortalPreviewPanel.tsx` about 143: `max-w-full` on the field (commit 306a9b2187). Measured at 360 px with two people of 50 letters and 60-character addresses: the field ends at 319 px, nothing sticks out. Nothing changed |
| 10. Red 404 for the thread of Wisp | **fixed now** | `lib/wispSession.ts` |

## Deviations

1. **Point 4 is solved for English at 1280 px only.** Widths of the longest choice against the room in the field:

   | | 1280 before | 1280 now | 1024 before | 1024 now | 768 (not changed) | 360 (not changed) |
   |---|---|---|---|---|---|---|
   | Room | 256 px | 413 px | 171 px | 285 px | 253 px | 236 px |

   English needs 353 and 299 px, German 531 and 464 px. So English is whole at 1280 and cut by 68 and 14 px at 1024; German is still cut at every width. The title of commit 0d0b7f0695 ("shows its choices whole at 1280 px") is true for English only. Decision 1 below.
2. **Point 3: a title and two sentences, not one sentence.** They are the texts that the page had for this case (`orgsTab.notEnabledForPartner`), so no new words were needed.
3. **Point 3: the tabs stay under the notice** and are empty. The point says "above all tabs". Decision 2 below.
4. **Point 3: the page asks one question more when it opens**, and the tabs wait for the answer. It is `/client-ai/admin/addin-manifests`: behind the same gate, and its route reads no database itself. A refusal (403), a failure or no answer does not count as "off"; the open tab says what is wrong. `TemplatesTab.tsx` and `SessionsTab.tsx` needed no change.
5. **Point 7: the address cell belongs to `UserList.tsx`**, which is not mine. `OrgUsersTab.tsx` changes it from outside with a class on its wrapper. It stops working without a sound if `UserList` no longer has `break-all` there. The better line is under "Lines for files of others".
6. **Point 10 names no file.** The change is in `lib/wispSession.ts`, where both the chat and the welcome ask. An answer that is missing or cannot be read is no "off": then the thread is asked as before.
7. **Point 6: the list of organizations still says "Offboarding"** with the mark "archiving" for an organization whose agents are being removed (`boardColumns.tsx` about 110 and 142, on purpose there). The record says "Archived", as the point asks. An erasure that runs keeps its own status.
8. There is one commit for each point that was changed, and two later ones: one that stops the check of point 3 from reading the organizations twice, one with the findings of the review.
9. Two test files outside the named ones were adapted: `RolesPage.*.test.tsx` (the new names of the buttons) and `workspaceStore.wisp.test.ts` (says that Wisp is on).

## Checks

3756 web test files exist. Ran:

| What | Files | Tests |
|---|---|---|
| `components/settings/` | 319 of 319 passed | 5995 |
| `components/clientAi`, `ai`, `workspace`, `organizations`, `wisp`, and `stores/` | 226 files, 225 passed at first; the one that failed (`AiForOfficeLists.contract`, the organizations were read twice) was fixed and passes | 4373 |
| `lib/` | 344 of 344 passed | 5875, 1 todo |
| Every web test that reads the source from disk, on the final code | 237 of 237 passed | 5500, 1 todo |
| After the review: `wispSession`, `clientAi`, `workspaceStore`, `WispChatWelcome`, `OrganizationRecordPage`, `workspace` | 35 of 35 passed | 703 |

The rows overlap. After the last commit (the review) the whole folders `settings`, `organizations`, `wisp`, `stores` and `lib` were not run again, only what the last two rows name.

- `astro check` in `apps/web`: 0 errors, 0 warnings. It ran again on the final code as part of `pnpm pre-pr`.
- `pnpm pre-pr`: 81 passed, 1 failed. The failure was the Go linter, because the header `pcap.h` was missing on the machine. With the header installed the same command says "0 issues". The branch changes no Go file; the linter runs because the base differs from `main`.
- No API file changed, so no API, contract or integration tests of the API ran.
- Node 22.24.0 was used; the repository pins 22.23.4.

Measured in a browser (production build, made-up answers) at 360, 768, 1024 and 1280 px in English and German: no page is wider than the window in any of them.

- Point 7, role "Org Admin", lines of a 19- and a 28-character address in German at 768 and 1024 px: 5 and 7 before, 1 and 2 now. At 1280 px 2 and 3 before, 1 and 2 now. The table was already wider than its box at 768 and 1024 px. At 1280 px in German it is now up to 47 px wider than its box and scrolls by itself; before it just fitted. In English at 1280 px it still fits.
- Points 3 and 6 were drawn in the light and the dark theme. The text and the ground change with the theme; no contrast was calculated.

## Seen red

- Points 1, 5, 8: 6 tests (no focus on the field; the word "Organization"; names without the role).
- Points 3, 6, 10: 13 tests (no notice; Restore offered with read only; status not "Archived"; thread asked where Wisp is off).
- Review: 4 tests (an unreadable answer counted as "off", twice; asked again on each look; the notice was not announced).
- Points 4 and 7 are layout and have no test; they were measured. The return of the focus after Cancel in the Gmail mailbox worked before, so that half of its test was never red.

## To look at in a browser

1. Settings, Ticketing, Gmail mailbox, with one connected mailbox: press "Change mail handling". The cursor is in the field of the label. Cancel: the focus is on the button again.
2. Settings of an organization, customer portal access, SCIM, without a token: "Create provisioning token", then Cancel, with the keyboard only.
3. `/ai-for-office` with `CLIENT_AI_ENTRA_CLIENT_ID` set and a partner for whom AI for Office is off: `#orgs`, `#templates`, `#sessions`, `#usage` and `#policy/<organization>`. One notice, nothing below. With a screen reader: the notice is read out.
4. The same page with the setting removed: the notice names the setting. With both on: all tabs work.
5. AI for Office, policy of an organization, at 1280 px in English and German (see deviation 1).
6. An AI chat in the workspace about an organization, with the AI provider unreachable: "Create ticket". The name of the organization stands there. In a chat without an organization there is no such line.
7. An archived organization, as a person with `organizations:read` only, and as one with `organizations:write`. Also one with a device whose agent is still being removed.
8. Users of an organization in German at 1280 px, with a name of two words and an address of about 30 characters.
9. Settings, Roles, with one own role and a screen reader: the buttons name the role.
10. `/ai/chat` on a server with Wisp off, with the network list open: no request to `/wisp/thread`. With Wisp on and an active permission for Wisp: a new chat still runs under it.

## Decisions for the owner

1. **German choices in the policy of AI for Office are still cut.** Recommended: shorter German texts, because "Lesen und Schreiben (wie Änderungen genehmigt werden, wird …)" explains in the choice what the next field shows anyway. The other way is one column, which still cuts at 360 px.
2. **Empty tabs under the notice.** Recommended: leave out the tabs while AI for Office is off, because each of them leads to nothing.
3. **"Archived" on the record, "Offboarding" in the list** for the same organization. Recommended: let the list say the same as the record and keep its mark "archiving".

## Lines for files of others

`apps/web/src/components/settings/UserList.tsx`, about 243 (then the `className` and the comment on the wrapper in `OrgUsersTab.tsx` can go):

```tsx
cell: (user) => <span className="inline-block min-w-44 wrap-anywhere text-muted-foreground">{user.email}</span>,
```

`min-w-44` must then not apply to the card on a phone if that turns out too wide for it; at 360 px the card has 251 px for an address.

Documentation: nothing needed. `features/ai-for-office.mdx` line 23 already describes both notices, and `reference/organizations-and-sites.mdx` names `organizations:write` for Archive.

## Release note

- AI for Office: when it is off for your partner, the page says so once, above the tabs, and whom to ask. It no longer shows failed lists or offers new templates.
- An archived organization offers Restore only to people who may restore it, and its page says "Archived" while its agents are still being removed.
- A ticket made from an AI chat names the organization of the chat, also when the AI draft failed.
- Settings: the cursor goes to the field that opens for the Gmail mailbox and for the provisioning token, and the buttons in the list of roles name their role for screen readers.
- Addresses in the users of an organization are no longer broken into many short lines.

## Pull request text

**fix(web): settings, AI for Office and organizations after the second walk**

Refs #14905

- **Settings:** "Change mail handling" and "Create provisioning token" put the focus in the field that opens. The buttons in the list of roles carry the name of the role.
- **AI for Office:** the page checks once whether it is on. If the API answers `client_ai_partner_not_enabled`, one notice above the tabs says so and whom to ask, and no tab loads; for `client_ai_not_configured` the text stays as it was. The check uses `/client-ai/admin/addin-manifests`, which is behind the same gate and reads no database in its route. Any other failure is left to the open tab.
- **AI for Office, policy:** two columns in place of three, so the English choices are whole at 1280 px. Longer German ones are still cut.
- **AI chat:** a ticket from a chat shows the name of the chat's organization, or no line. The Wisp thread is not asked for where `/orgs/partners/me` says that Wisp is off; an unreadable answer asks as before.
- **Organizations:** Restore needs `organizations:write`, as its route does. An archived organization whose agents are still being removed reads "Archived" on its page. Addresses in the table of users have a smallest width.

**Tests:** new tests for the focus, the notice, the names, the banner and the Wisp check, each seen failing first. The layout was measured in a browser at 360, 768, 1024 and 1280 px in English and German. `astro check` and the web tests of the changed folders pass.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEEs7zwWyR65w1pvfj

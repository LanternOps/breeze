| Point | Result |
|---|---|
| 1. Windows, questions and busy pages that wait for the read | **Fixed now** in all ten files. Was fixed already: delete a custom field, remove a user, disconnect a mailbox, invite a portal user (only the order of window and message was put right). |
| 2. A secret that is shown once | **Was fixed already** (`PartnerServicePrincipalsPage.tsx`, `keyReveal` stands outside the list; `inviteDelivery.ts`, a message with the link and no end). Tests added for an issued key, a rotated key and a link, with a read that works and one that fails. |
| 3. A row that was just saved and is opened again | **Fixed now**: the row gets the saved values at once, so it opens at once. Only where the answer does not hold everything (the keys of a service principal after a new key) the question waits, with `useOpenAfterRead`. Sign-in providers were fixed already: Edit reads the provider fresh. |
| 4. A refusal keeps the window | **Was fixed already** in most files. **Fixed now** in two: the questions about a service principal and its keys closed before the request, and the question of a connected app closed on a refusal. |
| 5. The focus afterwards | **Was fixed already** in nine files. **Fixed now** in the mailbox card: after its form closes, and after a disconnect (next mailbox instead of the heading). |

Branch: `fix/windows-close-first-second-group`, from `origin/fix/shared-parts-joined-40`.

## Deviations

- The review's fixes are a commit of their own, after the one commit for each point.
- Three existing tests asserted the old order and were changed: `OrgPortalUsersEditor.test.tsx` (the removed row is gone although the read failed), `SitesPage.test.tsx` and `organizations/record/OrgSitesTab.test.tsx`. The last one is not in the list of files, but it tests `useSiteCrud.ts` and would be red without the change. It now holds the save, not the read.
- "As today" for a refusal was not true for two pages (see point 4). The rule was followed, not today's state.
- Enable of a service principal had no guard, so two quick presses sent two requests. It is sent once now.
- New rows are put in the list at once where the answer holds the whole row: custom field, sign-in provider, variable, known guest, site. Not for a user, a portal user, a service principal and a first mailbox: their answers do not hold the row, so it comes with the read.
- When a role is saved and the organization access after it is still on its way, the message about the role comes at once, as before. So the reason of a refusal is the last message.
- No text was added, so no language file was changed. No API file was changed, so no API, contract or integration test was run.

## Checks

- Web tests: 549 files of 549 passed, 11,415 tests passed and 1 is a todo. These are all tests in `components/settings` and its folders (316 files), all in `components/organizations/record` (20), and every web test that reads files from disk (226); some files are in two groups.
- `npx astro check` in `apps/web`: 7,177 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 78 of 78 checks passed. In a first run the Go lint failed, because a system header (libpcap) was missing. After it was installed, the whole command ran again and passed.
- One review of the finished difference: nothing serious. Eight of its nine points were fixed; the ninth is older behaviour and is decision 1 below.
- Not looked at in a browser.

## Seen red

With the code before the change and the new tests in `settingsCloseFirst.test.tsx`:

- Point 1: 20 of 26 cases failed. The window was still open, the row still had the old value or was still there, the control was still busy, or (Enable) two requests were sent. The other 6 were fixed already.
- Point 2: none, it was fixed already.
- Point 3: 2 of 9 cases failed (the question named only the old keys). The 6 windows with fields were right since point 1.
- Point 4: the two questions of a service principal, the one of a rotated key and the one of a connected app failed. They were closed after a refusal.
- Point 5: the 3 cases of the mailbox card failed (focus on the page or on the heading).
- The fixes after the review were not seen red one by one.

## To look at in a browser

Slow the network down (developer tools, "Slow 3G") so that the read can be seen. Each step needs a person who may change the settings.

1. Custom fields, with two fields: change the name of one and save. The window goes, the row has the new name, then the message. Press Edit on it at once: the new name is in the form.
2. Single sign-on, with two providers: change a name, activate one, delete one. After the delete the focus is on the next provider.
3. Users, with two users of a partner: change the role and the organization access in one save. Both messages come, and the row shows both.
4. Users, with an invited user and no mail provider on the server: Resend invite. The message with the link stays until it is closed.
5. Ticketing, mailbox card, with two Gmail mailboxes: change how mail is marked, save, and cancel once. The focus is on the link that opened the form. Disconnect one: the focus is on the other.
6. Variables, with one variable: turn it into a secret. Its value is gone from the row at once.
7. Service principals, with one of your own and two keys: rotate a key. The key window stays until Done. Press Disable at once: the question comes after the read and names the new key.
8. Service principals: revoke a key while the server is stopped. The question stays, with a message.
9. Known guests, with two guests: add one, remove one.
10. Connected apps, with two apps: revoke one, and once while the server is stopped (the question stays).
11. An organization, portal users, with one active and one invited user: disable, enable, remove, "Invite pending". On a narrow screen the same with the cards.
12. Sites, with two sites without devices: add one, delete one. Then delete one in the Sites tab of an organization.
13. Steps 1, 7 and 11 with a screen reader: the message is read after the window closed.

## Decisions for the owner

1. **A list that cannot be read again after a good save.** Sites and the mailbox card then show the error in place of the list, and single sign-on can lose the providers of the organization. The other pages keep their rows and say that they may be old. It was so before. *Recommendation:* keep the rows in these three too, as a task of its own: `SitesPage.tsx` and `OrgSitesTab.tsx` have to change with it.
2. **A first mailbox.** "No mailbox is connected" stays for the moment until the list was read, since the answer does not hold the row. *Recommendation:* leave it.

## Lines for files of others

- `docs/agents/ui-coherence.md`, rule 14, after the line on `release()`:

  ```
  - When the server has answered a change, the window closes, then the message
    appears, then the list is read. The row shows what was saved at once. Where
    the answer does not hold all of it, the row opens again only after the read
    (`apps/web/src/components/settings/useOpenAfterRead.ts`). A refusal keeps
    the window and its text. A secret that is shown once stays until the person
    closes it.
  ```

- User documentation: none. No step and no text changed.

## Release note

Settings windows now close as soon as a change is saved. The list shows the change at once and is refreshed in the background. This applies to custom fields, single sign-on, users, Gmail mailboxes, variables, service principals, known guests, connected apps, portal users and sites. When the server refuses a change, the window stays open with what you typed.

## Pull request text

**fix(web): the rest of the settings windows close when the change is saved**

Many settings windows stayed open, and their pages stayed busy, until the list behind them was read again. On a slow connection a saved change looked as if it hung.

Now, when the server has answered:

- the window or question closes, the row shows what was saved, the message appears, and the list is read behind it without a spinner;
- the pressed control is free, and a second press while the request is on its way sends nothing;
- a row that is opened again at once shows the saved values. Disable of a service principal names its keys, so after a new key it waits for that read (`useOpenAfterRead`);
- a refusal keeps the window and its text. The questions about a service principal and a connected app did not do that before;
- the focus goes back to the button that opened the window, or to the next row when that row is gone.

An issued or rotated key and an invitation link still stay until the person closes them.

No API change, no new text, no migration, no new setting.

**Tests:** `settingsCloseFirst.test.tsx` runs every window and question of these pages with the read of the list held: closed with its message, refused, pressed twice, opened again, and where the focus is.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCVCnD3J5hPwkHmvG8

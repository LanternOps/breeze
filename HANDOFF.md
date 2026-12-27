# Handoff: cloud-15408-notification-link

**PR:** #15425, https://github.com/LanternOps/breeze/pull/15425
**Branch:** `fix/15408-notification-preferences-link`. Not merged, issue not closed.

## Answers the brief asks for

1. **The link** opens `/settings/profile#notifications`. The profile page scrolls to the section once its data is loaded.
   - There was no shared helper for "scroll to an anchor after loading". `WispHomeContent.tsx` has the same lines inline; `scrollWithinNearest` is the shared scroll itself. New: `apps/web/src/lib/useScrollToHash.ts`, on top of `scrollWithinNearest`.
   - `#ssoReauthGrant=` is untouched: the hook acts only on ids it is given and never writes the hash.
   - The profile page also gives the hook `character-key-shortcuts`, which the keyboard shortcuts help already links to.
2. **Every signed-in user can open the profile page, and sees both cards.** Read in the code:
   - `profile.astro` has no gate, and the route is classed `self`.
   - `GET /users/me`, `/users/me/ticket-pushover` and `/users/me/email-preferences` need a session and no permission. For partner users they are on the self-service list in `routes/users.ts`; for organization users that partner gate does not apply.
   - Neither card is behind a condition. Each draws itself also when its own read fails.
   - The browser check, with an organization token and stubbed responses, showed both cards.
3. **The other two places:**
   - **`NotificationCenter.tsx`, `system` without a link: fixed, it opens nothing.** The five producers of `system` notifications (compliance not assessed, contract block hours, held patch versions, expiring deploy key, expiring trust page declaration) each store a link. The subjects have no page in common. `ai` and `unknown` already open nothing, with the reason written there (#4461).
   - **`UsersPage.tsx`, `/settings/organization#security` for organization users: left as it is.** See the decision below.

## Decisions for the owner

- **What should the "Session idle timeout is configured under Security" line on Users do for an organization user?** The setting is on the Security tab of `/settings/organizations/<id>`. That page loads `GET /orgs/organizations/:id`, which is for partner and system sign-ins, so an organization user would get an error there. The link came with #8497, after the old address had already become a redirect (#5737), so it never reached the tab.
  - Recommended: do not show the line to organization users.
  - Alternative: a read-only view of the value for them. `GET /orgs/organizations/:id/effective-settings` accepts organization sign-ins.
- **The keyboard shortcuts help link has a small gap of the same kind.** Clicked again while `#character-key-shortcuts` is already in the address, it closes the dialog and does not scroll. Not changed here.

## Review summary

Review run: in-session reviewer subagent. Three findings:
1. **Fixed.** With `#notifications` already in the address, a second click did not scroll. Confirmed in the browser first, then a failing test, then the fix.
2. **Not changed.** The section could drift when content above it loads after the scroll. In Chromium it stays in place (measured with the passkey list two seconds late). Other browsers not checked.
3. **Fixed.** No test mounted the panel and the profile page together. Now one does, with and without the hash in the address.

## Checks

| Check | Result |
|---|---|
| Web: `components/layout`, `components/settings`, `lib/__tests__`, `useScrollToHash`, `scrollWithin` | 376 files, 5,778 passed, 1 todo (before the fix for review finding 1) |
| Web, again after that fix and a merge of `main`: `components/layout`, `ProfilePage*`, `lib/__tests__`, the two helpers | 126 files, 1,633 passed, 1 todo |
| API contract tests (`npx vitest run contract`) | 290 files, 9,585 passed, 3 skipped |
| `pnpm pre-pr`, after the first merge of `main` | 58 passed, 0 failed, 0 skipped; includes the web typecheck |
| API typecheck | not run by `pre-pr` (no API file changed); left to CI |
| CI on the pull request | not awaited |

After these runs `main` was merged once more (one commit, API files only). Nothing was run again after that.

**Browser** (Chromium, dev server, stubbed API responses, 1280x800), as a partner user and as an organization user. Both cards were fully in view, and the top bar stayed in place, after each of these:
- the link clicked on another page; the panel was closed, and it was a client-side page change
- the link clicked on the profile page
- the link clicked again after scrolling back to the top
- the address opened directly

`/settings/profile#character-key-shortcuts` opened directly also lands on its card.

## Seen red

- The link leads to a page file that only redirects.
- A click on the profile page fires no `hashchange`.
- A `system` notification without a link opened `/settings/organization`.
- `useScrollToHash.test.tsx`: failed because the module did not exist yet.
- The second click with the hash already set: 0 scrolls instead of 1.
- Not seen red: closing the panel on a click on another page, and keeping it open on a modified click. Those assertions were added together with the code.

## Refused calls

None.

## Not verified

- A real API and a real sign-in (the browser check used stubbed responses).
- Safari and Firefox.
- Left to CI: the other web suites, the API unit suite, the integration suites. No API file was changed.

## Release note

- "Notification preferences" in the notification panel now opens the notification settings on your profile. (#15408)

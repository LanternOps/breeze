| Point | Result |
|---|---|
| 23: shortcuts and their card | fixed now |
| 23: settings card "Partner" | fixed now (also "AI Providers & Models", which opens the same page, and the refused page itself) |
| 23: `/remote` and Quick Support | fixed now |
| 23: account menu, menu entries, search box | left: files of others, lines below |
| 24: ticket import, button and refused page | fixed now |
| 24: search entry of the ticket import | left: `palettePages.ts`, line below |
| 20: backup tabs | fixed now |
| 20: menu entry Cloud Backup | left: `Sidebar.tsx`, line below |
| 14: Connect buttons, PSA page | fixed now |
| 14: tabs of the Integrations page, Pax8 | left: `IntegrationsPage.tsx`, lines below |

Branch: `fix/frame-follows-the-menu`, from `fix/shared-parts-joined-39`. No pull request is open. No API, role or migration changed.

## Deviations

1. Five commits instead of four: one per point, and one for the findings of the review, because the others were already pushed.
2. A key that is not offered is still taken after `g` or `c`. Otherwise `g a` without Alerts would assign the open ticket to the person in the ticket queue.
3. The card also leaves out the keys of the ticket queue for those without Tickets in the menu.
4. "AI Providers & Models" now also asks for `organizations:read`: it is a tab of the partner page.
5. Hyper-V tab: it stays for a person who has only `backup:read`, because its restore works for them (an organization administrator). The refusal above the restore is gone; each part is there for those who have its permission. An existing behaviour, changed on purpose.
6. Overview, verification, vault and SLA of the backup page: with `backup:read` alone only a user of an organization gets them, as the routes answer. `mayReadTab` therefore takes the scope as well.
7. While the permissions are not known the backup page shows no tabs, and `/remote` and Quick Support only their title.
8. On the empty EDR list the sentence "Connect … under Integrations" goes together with the button. The title stays.
9. With all organizations in view, the health list of the backup page asks for `backup:read`.
10. By mistake a `pre-pr --help` started the real run next to the type check, and without the job limits. It was stopped after about two minutes; both checks were judged only by later or complete runs of their own.

## Checks

- Web tests: 901 of 3657 files, 18553 tests passed, 1 todo, on the final code. These are the whole folders `security`, `software`, `tickets`, `ticketImport`, `psa`, `backup`, `remote` and `lib`, and all 226 files that read source from disk.
- `settings` and `layout`, together with `remote` and `lib/keyboard`: 469 files, 8335 tests passed, after point 23. Nothing in these two folders changed after that.
- `components/integrations/IntegrationsPage*`: passed with point 14 (26 files in that run, 621 tests).
- `npx astro check`: 7181 files, 0 errors, 0 warnings before the review fixes. The final code passed it again inside `pnpm pre-pr`.
- `pnpm pre-pr`: 77 of 78 passed. `golangci-lint` failed because the machine had no `pcap.h`. With that header installed, the same lint command ran alone: 0 issues. This branch changes nothing in `agent/`.
- API tests: not run, no route changed.
- One independent review: 5 findings. Four fixed, one is decision 2 below.

Nothing was looked at in a browser.

## Seen red first

- Shortcuts: 8 tests, because every key worked and was listed for everyone (a ninth failed on a wrong name in the test itself, corrected).
- Settings cards, `/remote`, Quick Support, partner page: 14 tests.
- Ticket import: 5 tests (page 4, button 1).
- Backup: 15 tests. Two of them ("everything") were red because the test read the labels wrongly; they now read the ids and pin today's tabs.
- Connect and PSA: 12 tests.
- Review findings: 14 tests. The added check in the shortcut test was green at once: the code was right, only the test was too weak.

## To look at in a browser

Each step needs a partner with the service module on and two sign-ins: an administrator, and the person named.

1. Role with `devices:read`, `scripts:read`, `scripts:write`, `tickets:read`: press `?`. The card lists Dashboard, Devices, Scripts, Patches, Vulnerabilities, Tickets, and under Create only the script. `g` shows the same list. `g` then `a` in the ticket queue does nothing, and the ticket is not assigned.
2. Role with `devices:read` only: `c` shows no hint. `/settings` has no Partner card. `/settings/partner` says "no access" without "Try again".
3. Organization user with `remote:access` and `devices:read`: `/remote` shows three cards. `/remote/quick-support` says "no access".
4. Partner user with `remote:access` but no `devices:read`: `/remote` shows only Quick Support.
5. Partner user with all organizations and `organizations:read` only: no "Import tickets" on `/tickets`. `/tickets/import` names the missing permission. Look at it in German and French too.
6. Organization administrator, one organization with a backup: no SQL Server tab on `/backup`; `/backup#mssql` says "no access"; the Hyper-V tab shows the restore alone. Repeat at phone width and with the arrow keys.
7. Partner user with `devices:read` and `organizations:read`, SentinelOne and Huntress not connected: the EDR lists say "not connected" without a button; the built-in packages under Software keep their rows without "Connect in Integrations".
8. User without `organizations:read`: `/integrations#psa` says "no access" without "Try again".

## Decisions for the owner

1. **May a partner role with `backup:read` but without `organizations:read` exist?** It sees the menu entry, and the overview says "no access" while other tabs work. No built-in role has this. Recommendation: leave it.
2. **What should pages do when `/users/me` fails and nothing was stored?** The permissions then stay unknown for the session: the menu is closed, and `/remote`, Quick Support, the backup tabs, the Hyper-V tab and the ticket import stay in their waiting state until a reload. Before, `/remote`, Quick Support and the backup page were usable in this state. Recommendation: one "could not read your permissions" line with "Try again" in the shell, in `stores/auth.ts` and `AuthOverlay.tsx`, not on each page.
3. **Should the Hyper-V tab be found in the search by organization administrators?** `palettePages.ts:139` asks for `organizations:read`, the tab also opens with `backup:read`. Recommendation: yes, with the next change of that file.

## Lines for files of others

Line numbers are those of `fix/shared-parts-joined-39`.

**`apps/web/src/components/layout/Header.tsx`** (account menu)
- 686, API Keys: show with `can('organizations', 'read')`.
- 694, Service Principals: show with `can('organizations', 'read')` and a resolved token scope `partner` or `system`.
- 95, `offerBillingPortal`: add `&& can('billing', 'manage')`. `can` is set at line 120, so move that line above 95.

**`apps/web/src/components/layout/Sidebar.tsx`**
- 397, User Risk: `requiredPermission: { resource: 'users', action: 'read' }`.
- 410, Cloud Backup: add `alsoRequiredPermissions: [{ resource: 'organizations', action: 'read' }]`.
- 473, AI for Office: add `requiredPermission: { resource: 'organizations', action: 'read' }`.
- 494, Event Logs: `requiredPermission: { resource: 'devices', action: 'read' }` instead of `audit:read`.

**`apps/web/src/components/layout/CommandPalette.tsx`**, `QUICK_ACTIONS`
- 202, "Run script": add `permission: { resource: 'scripts', action: 'read' }` (it opens the list of scripts).
- 203, "Alert rules": add `permission: { resource: 'devices', action: 'read' }` (it opens the configuration policies).

**`apps/web/src/lib/palettePages.ts`**
- 54, Quick Support: add `partnerScopeOnly: true, requiredPermission: { resource: 'remote', action: 'access' }`.
- 64, Import Tickets: add `alsoRequiredPermissions: [{ resource: 'organizations', action: 'write' }]`.
- 139, Hyper-V: see decision 3.

**`apps/web/src/components/integrations/IntegrationsPage.tsx`**
- The conditions of lines 157 to 171 of `palettePages.ts` are the table. Export them keyed by hash and read them in both places.
- 246, `navItemsFor`: keep only the entries whose condition `isNavGateVisible` lets through. 383, `visibleTabs`: keep only tabs with at least one entry, in place of the two conditions there.
- The panels below: known permissions and a condition that fails → `<AccessDenied />` instead of the panel, so that it reads nothing. Unknown permissions → neither entry nor refusal.
- Pax8 (`Pax8Integration`): `billing:manage`, partner scope and all organizations, as `palettePages.ts:166`.
- Keep the panel open that a direct link names, and its "for partner accounts only" texts.

**Others**
- `apps/web/src/components/backup/AttentionEntry.tsx`: its link to `#profiles` needs `backup:read`.
- `apps/web/src/components/backup/BackupHealthOverview.tsx`: a 403 is shown as a failed read.
- `apps/web/src/components/software/BuiltinPackageDetail.tsx`: its link to Integrations can use `useMayConnectIntegration`.

**Documentation**
- `apps/docs/src/content/docs/reference/filters-and-search.mdx`, above the table of single keys: "You have the shortcuts of the pages in your menu. The shortcuts card lists yours."
- `apps/docs/src/content/docs/features/ticket-import.mdx`, first note: "Only partner administrators with access to all organizations **and permission to view and edit organizations** see the button and can use the page." The same in `features/ticketing.mdx`, line 333.

one private note for the orchestrator: `apps/api/src/routes/huntress.ts`

## Release note

Breeze no longer offers pages, tabs and shortcuts that your role cannot open. Keyboard shortcuts and their card follow your menu. Remote Access, the backup tabs, "Import tickets", the Partner settings card and the Connect links for SentinelOne and Huntress appear only with the permission they need. A page opened by a link says that access is missing instead of offering "Try again".

## Pull request text

fix(web): shortcuts, cards and tabs follow the permissions of the person

Refs #14905

People were offered shortcuts, cards, tabs and buttons that led to a refusal. Each now asks for the permission that its route asks for.

- **Shortcuts:** the `g` and `c` keys, their card and the on-screen hint read one list that follows the menu. A key that is not offered does nothing and is not passed to the page below.
- **Settings:** the Partner and AI Providers cards ask for `organizations:read`; the partner page says "no access" to those without it.
- **Remote access:** `/remote` shows the cards that the person can open. Quick Support refuses without a request.
- **Ticket import:** the button and the page also ask for `organizations:read` and `organizations:write`, and the refusal names them in all 8 languages.
- **Backup:** the strip holds the tabs that the person can read, by permission and scope. The two parts of the Hyper-V tab are shown separately.
- **Integrations:** the Connect links for SentinelOne and Huntress are there for those who can connect. The PSA page says "no access" without "Try again".

While permissions are not known, nothing is shown that could go away again. The API, the roles and the database are unchanged.

**Tests:** each part is tested with a person who has the permission and one who does not. 901 web test files, including every test that reads source from disk, pass on the final code, and so does `astro check`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbutsx7wn3RJfRvbQh2Z

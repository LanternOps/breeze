# Handoff: the record of an organization, AI pages and small places for people who may not change them

Branch `fix/organization-and-ai-for-readers`, from `fix/shared-parts-joined-39` at `0f1ba53292`. Only the page is changed: no route, no role, no migration.

| Point | Result | What is so now |
|---|---|---|
| 12. Archive, Merge, Restore of an organization | **fixed now** in the header; the banner is left | Archive, Merge and the "add contact" links ask for `organizations:write`. The billing link asks for what its form asks for, so a platform administrator keeps it. The Restore button sits in `OrganizationRecordPage.tsx`, which is not mine: lines below. |
| 13. First page of an organization full of errors | **fixed now** in Trust; Overview is left | Without `documents:read` the library is not requested and not shown; the upload link also asks for `documents:write`. `OrgOverviewTab.tsx` is not mine: lines below. |
| 25. "Create ticket" and the review flag | **fixed now** | "Create ticket" asks for `tickets:write`. The flag asks for `organizations:write`; taking it away also asks for partner or system scope, as its route does. |
| 21. Tabs that always refuse | **fixed now** for Rate Limits, Script Proposals and Wisp memory; the other AI governance tabs **were fixed already** | Analytics, Approvals, Denials and Tool discovery already asked for `ai_sessions:read_all` (`AiRiskDashboard.tsx`). New: Rate Limits asks for `ai_sessions:use`, Script Proposals for `organizations:read`, and a refusal of the limits says "no access" instead of "Try again later". Technicians in Wisp memory asks for `users:read` together with seeing all organizations. |
| 22. Links to pages the person cannot open | **fixed now** in the two files | The approver notice links only for somebody who can open the page; the sentence stays. Organization settings that are refused show `AccessDenied`. The other files of this point are not part of this package. |
| S4. On- and offboarding recipes for an Org Admin | **partly fixed already, the rest fixed now** | The Org Admin was no longer offered the recipe, and the form opened by link said "not allowed". New: the form also asks for `organizations:read`, which its preview asks for, and one line names the missing permissions. The line on the card itself needs `RecipeCard.tsx`: lines below. |

## Deviations

1. **One new file outside the list:** `apps/web/src/components/ai/useMayFlagConversation.ts`. The side panel and the Wisp page need the same answer about the flag; the rule would otherwise stand in both files.
2. **A third state of the flag.** Somebody of one organization with `organizations:write` may set the flag and may not take it away. For them a set flag stays as an off button that says "Flagged for review. Only your service provider can remove the flag." Hiding it after the press would take away the focus and the only sign that it worked.
3. **The start check of recipes has two strengths.** The form opened from the library asks for three permissions. The shared hook `useMayStartIdentityRecipe`, which also decides the launchers on a ticket and a contact, still asks for two: `tickets/TicketWorkbench.test.tsx`, which is not mine, has a person with `organizations:write` and without `organizations:read`. So a role with exactly that combination still sees the launcher. No shipped role in `apps/api/src/db/seed.ts` has it.
4. **Commits:** one for each point, then five small ones from the review round.

## Checks

| Check | Result |
|---|---|
| Web tests: the 9 changed folders and the 226 tests that read the source from disk, on the finished code | 761 of 761 files passed (of 3654 web test files): 14722 tests passed, 1 todo |
| `npx astro check` in `apps/web`, on the finished code | 7175 files, 0 errors, 0 warnings, 532 hints |
| `pnpm pre-pr`, on the finished code | 77 of 78 checks passed in the full run. `golangci-lint` failed because the system header `pcap.h` was missing in the container. After installing the header, that one check was run again with the same command: 0 issues. The full command was not run a second time. This branch changes no Go file. |
| API, contract and integration tests | not run: no route or service changed |
| Browser | not looked at; see the list below |
| Review | one reviewer subagent, one round: 6 findings, 5 fixed, 1 is the Restore button (lines below). It compared each permission with its route. |

Node was 22.24.0; the repository pins 22.23.4.

## What was seen red

- The new tests before the change: 11 files, 30 failed and 351 passed. They failed because buttons, links and tabs were still there, the library was still requested, "Try again" was still shown, and the line about the missing permission was not there.
- The first wide run after the change: 3 of 761 files, 21 tests. Two were fixtures of mine: a viewer without `organizations:read`, and a mock without the session store. The third was `TicketWorkbench.test.tsx` (5 tests), which led to deviation 3.

## To look at in a browser

1. Partner Viewer, `/organizations/[id]`, an active organization **without a contact and without a billing address**: no Archive, no Merge, no "add contact", no billing link; the More menu is not empty or is not there.
2. Partner Admin, the same organization: everything as before. Then an archived one: the header as before.
3. Partner Viewer, Trust tab, an organization **with at least one trust document**: no library and no red line; the rest of the page fills the width, also at 375 px.
4. Partner Admin, the same Trust tab: library and upload as before.
5. Org Technician, `/ai/chat`, a conversation **with at least one answer**: no "Create ticket". Partner Technician: "Create ticket" is there and makes a ticket.
6. Partner Technician, side panel (Wisp tab, More actions) and `/wisp`, a conversation with an answer: no flag. Partner Admin: sets it and takes it away.
7. A custom role of **one organization with `organizations:write`**, the same two places: set the flag. The button stays, keeps the focus, is off, and a screen reader reads the new sentence.
8. A role without `ai_sessions:use`, `/ai-risk#rate-limits`: the tab is not listed and another tab opens. A role without `organizations:read`, `/ai-risk#proposals`: the same.
9. Partner Technician, `/settings/wisp-memory`, **with notes about technicians**: no Technicians tab. Partner Admin: the tab is there.
10. Org Admin, `/approvals`, **an organization whose approver assurance notice is shown**: the sentence without a link. Partner Admin: with the link.
11. Org Admin, `/settings/organizations/[id]` opened by link: "no access", no "Try again".
12. Org Admin, `/operator#tab=library`, **AI tasks turned on and an identity connection set up**; also the form opened by link: no form, and one line that names the missing permissions. Partner Admin: the form as before.

## Decisions for the owner

1. **Who may flag an answer of the AI for review?** Today the route asks for `organizations:write`, which technicians do not have, and they are the ones who read most answers. **Recommendation:** a right that technicians hold, such as `ai_sessions:use`, for setting the flag; taking it away stays with the partner. The page then changes in one file, `useMayFlagConversation.ts`.
2. **Should the launchers of on- and offboarding also ask for `organizations:read`?** **Recommendation:** yes, with the line for `TicketWorkbench.test.tsx` below.

## Lines for files of others

### `apps/web/src/components/organizations/record/OrganizationRecordPage.tsx` (point 12)

`can` is already the second argument of `header={(record, { can }) => …}`. Replace the `banner` line:

```tsx
banner: archived && (
  <ArchivedBanner
    restoring={restoring}
    mayRestore={can('organizations', 'write')}
    onRestore={() => void handleRestore()}
  />
),
```

In `ArchivedBanner`:

```tsx
function ArchivedBanner({ restoring, mayRestore, onRestore }: { restoring: boolean; mayRestore: boolean; onRestore: () => void }) {
  // …
  <span>{t(mayRestore ? 'orgRecord.archived.banner' : 'orgRecord.archived.bannerReadOnly')}</span>
  {mayRestore && (
    <button /* as today */ />
  )}
```

New key `orgRecord.archived.bannerReadOnly` in the 8 `organizations.json`:

| Language | Text |
|---|---|
| en | This organization is archived and read only. |
| de-DE | Diese Organisation ist archiviert und schreibgeschützt. |
| es-419 | Esta organización está archivada y es de solo lectura. |
| fr-CA, fr-FR | Cette organisation est archivée et en lecture seule. |
| it-IT | Questa organizzazione è archiviata ed è di sola lettura. |
| pt-BR | Esta organização está arquivada e é somente leitura. |
| tr-TR | Bu kuruluş arşivlendi ve salt okunur. |

Tests: an archived organization with `organizations:write` has `org-record-restore`; without it the banner is there and the button is not. Archive and Merge need nothing here: the header asks.

### `apps/web/src/components/organizations/record/OrgOverviewTab.tsx` (point 13)

After `const { can } = usePermissions();`:

```tsx
const mayReadActivity = can('audit', 'read');
const mayReadAlerts = can('alerts', 'read');
const mayReadKeyDates = can('contracts', 'read');
```

In `loadFeeds`, ask only for what may be read, and add the two booleans (not `can`) to its dependencies:

```tsx
const activityRun = mayReadActivity && activityLatest.run(/* as today */).then(/* as today */);
const alertsRun = mayReadAlerts && alertsLatest.run(/* as today */).then(/* as today */);
await Promise.all([activityRun, alertsRun]);
// }, [orgFetch, activityLatest, alertsLatest, mayReadActivity, mayReadAlerts]);
```

In the page:

```tsx
// the account section, in place of its fixed `lg:col-span-2`
className={cn('space-y-2', mayReadKeyDates ? 'lg:col-span-2' : 'lg:col-span-3')}
// the div around OrgKeyDatesCard, the whole of it
{mayReadKeyDates && (<div className={/* as today */}><OrgKeyDatesCard orgId={orgId} orgFetch={orgFetch} /></div>)}
// the two feeds
{(mayReadAlerts || mayReadActivity) && (
  <div className={cn('grid grid-cols-1 gap-4', mayReadAlerts && mayReadActivity && 'lg:grid-cols-2')}>
    {mayReadAlerts && <section data-testid="org-overview-critical-alerts" /* as today */ />}
    {mayReadActivity && <section data-testid="org-overview-activity" /* as today */ />}
  </div>
)}
```

`cn` comes from `@/lib/utils`. Tests, for each of the three: with the permission the part is there; without it the part is not there and its path is not requested.

### `apps/web/src/components/aiOperator/RecipeCard.tsx` (S4)

```tsx
import { RecipeStartNotAllowed, useMayStartIdentityRecipe } from './StartRecipeForm';
// in the footer, after the Start button
{start && onStart && !mayStart && (
  <div className="text-xs text-muted-foreground"><RecipeStartNotAllowed /></div>
)}
```

It shows nothing while the permissions are not known.

### `apps/web/src/components/tickets/TicketWorkbench.test.tsx` and the shared hook (decision 2)

Add to `TECHNICIAN` in line 16: `{ resource: 'organizations', action: 'read' }`. Then `useMayStartIdentityRecipe` in `StartRecipeForm.tsx` can ask for every entry of `START_PERMISSIONS`.

### Documentation

- `apps/docs/src/content/docs/features/wisp.mdx`, line 90, after the sentence with the **More actions** menu: "**Flag conversation for review** appears only for people who may edit organizations; only people of the partner can remove a flag."
- `apps/docs/src/content/docs/features/ai.mdx`, line 57, at the end of the paragraph, and in the section "Dashboard sections" below the table: "**Rate Limits** appears only for people whose role includes `ai_sessions:use`, **Script Proposals** only for people whose role includes `organizations:read`."
- `apps/docs/src/content/docs/reference/organizations-and-sites.mdx`, in "Archiving an Organisation" and "Merging Organisations": "The action is shown only to people whose role includes `organizations:write`." For Restore, add it once the lines for `OrganizationRecordPage.tsx` are in.

## Release note

People who may look at something but not change it no longer see actions that would be refused. On an organization this concerns Archive, Merge, adding a contact and the link to the billing settings. Its overview and its Trust tab leave out what the person may not read, in place of an error. In AI chats it concerns "Create ticket" and the review flag. AI governance and Wisp memory list only the tabs a person can read, and a link to one of the others says why it is not shown. Organization settings that a person may not open say so. An on- or offboarding recipe names the permission that is missing, and tells a person who is limited to some sites at the start that they cannot start it. Nothing changes for people who have these permissions and are not limited to sites.

## Pull request text

**fix(web): organization, AI and recipe pages offer only what the person may do**

## Summary

- The header of an organization offers Archive, Merge and "add contact" only with `organizations:write`, and the billing link only with `invoices:write`, as its form does. Trust asks for the document library only with `documents:read`.
- The overview of an organization asks for and shows recent activity, critical alerts and key dates only with `audit:read`, `alerts:read` and `contracts:read`.
- "Create ticket" and the review flag of an AI conversation, the Rate Limits and Script Proposals tabs of AI governance, and the Technicians tab of Wisp memory ask for the permission of their routes. A link to such a tab says why it is not shown.
- The approver notice links only to a page that the person can open, refused organization settings say "no access", and an on- or offboarding recipe names the missing permissions on its card and in its form, from a ticket and a contact too. A person who is limited to some sites reads at the start that the recipe is refused.

The API already refused all of this; only the page changes. Nothing is drawn while the permissions are not known.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** a few web pages

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 949 of 949 selected web test files (18155 tests), `astro check` with 0 errors, the type check of the API
- [x] Added new tests: for each point a person with the permission and one without it
- [ ] Manual testing: not done

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. Organization settings and Wisp memory only change what is shown to somebody without the permission; places where a setting is configured: the same before and after.
- [x] Pages: record, dashboard, chat and settings pages with the shared parts `AccessDenied`, `SiteLimitNotice`, `permittedTabs` and `usePermissions`; 0 hand-written tables, overlays, tab strips, search boxes or formatters added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCnNePNHr4oHkbHNfY

## Round 2

Seven commits on `fix/organization-and-ai-for-readers`, from `d3ee97e0ef` to `f59b8ad1b0`. The release note and the pull request text above are corrected. Where the older sections above differ from this one, this one holds: the billing link in row 12 of the first table, deviation 3, decision 2, and the lines for `OrgOverviewTab.tsx`, `RecipeCard.tsx`, `TicketWorkbench.test.tsx` and the documentation, which are in now. **Still open for others:** the Restore button in `OrganizationRecordPage.tsx`.

| Point | Result |
|---|---|
| 1. Billing link | **fixed.** It asks for `invoices:write`; `useMayChangeOrganization` is gone from the header, the comment is corrected and the test replaced. `readOnlySettings.test.tsx` already said `invoices:write` for the form. |
| 2. Recipe start | **fixed.** The shared hook asks for all three of `START_PERMISSIONS`, so the card, a ticket and a contact agree with the preview. The form says what is missing from every launch. One line changed in `TicketWorkbench.test.tsx`. |
| 3. Limited to some sites | **fixed.** The form shows the shared notice in place of its fields, for both recipes, and the card shows it in place of Start. A missing permission is named first. When the limit becomes known only after the form opened, the form gives way. |
| 4. `#tab=users` in Wisp memory | **fixed.** One line says why: `users:read` is missing, or there is no access to all organizations. As in AI governance, the address stays, the stored permissions are asked for once more, and the line is announced. |
| 5. Footer of `RecipeCard.tsx` | **fixed**, with your line. |
| 6. `OrgOverviewTab.tsx` | **fixed**, with tests for each of the three permissions and for none. The two long sections are not indented again, so that the difference stays small. |
| 7. Documentation | **fixed**, and the index built again. The page is `reference/organizations-and-sites.mdx`; there is none under `features/`. |

### Deviations of round 2

1. **A wrong reason from round 1, fixed as well.** A link to Rate Limits or Script Proposals without the permission gave the reason of the audit tabs, "your role doesn't let you read other people's AI sessions". It now names the permission that is missing. New key `tabRefusedPermission` in the 8 `security.json`.
2. **On a ticket and a contact the button stays for a person who is limited to some sites;** it opens the reason. With the limit in the shared hook the button would go away without a word, and five test files of `ContactsCard` failed because they do not mock the session. That was tried and taken back.
3. **Two files outside the list:** `shared/SiteLimitNotice.tsx` has one more entry (`identityRecipes`, with its sentence in the 8 `common.json`), and `settings/ContactsCard.test.tsx` has one mock, because two of its tests open the start form.
4. Points 2, 3 and 5 are one commit, with a follow-up for deviation 2: they change the same lines.
5. For Restore the documentation says nothing yet, because its button is still shown to everybody on this branch. Add it with the lines for `OrganizationRecordPage.tsx`.

### Checks of round 2

| Check | Result |
|---|---|
| Web tests: the changed folders, `components/{tickets,shared,organizations}` and the tests that read the source from disk, on the finished code | 949 of 949 files passed (of 3654): 18155 tests passed, 1 todo |
| `npx astro check` in `apps/web`, which is also its type check, on the finished code | 7175 files, 0 errors, 0 warnings, 532 hints |
| Type check of `apps/api` (its data file changed) | passed |
| `eslint` on the changed web files | no finding |
| API tests that read the documentation or its index | 13 of 14 files passed: 428 tests passed, 1 failed. `mcpGuidancePromptTools.test.ts` ("publishes every domain and the full per-feature settings reference") fails in the same way with the API and documentation files of the base `0f1ba53292`. It reads `features/ai-tools.mdx`, which this branch does not change. Left. |
| `pnpm pre-pr`, integration tests, browser | not run in this round |
| Second review | none in this round |

### What was seen red in round 2

- The new and changed tests before the change: 20 failed, 529 passed, in 22 files. They failed because the link, the Start button, the forms and the three sections were still there or the billing link was missing, and because the lines with the reason were missing or named the wrong one.
- The test that a ticket and a contact open the reason was written after that part was there, so it was not seen red.
- The first wide run: 98 tests in the 5 files of `ContactsCard`, which led to deviation 2.

### To look at in a browser, in addition

1. A custom role with `organizations:read` and `invoices:write`, `/organizations/[id]` of an organization **without a billing address**: the billing link is there and its form can be saved.
2. Partner Technician and Partner Viewer, the same page, Overview, **with activity, a critical alert and a key date**: no red line, no gap, and a single remaining feed fills the width. Partner Admin: as before.
3. A person of one organization who is **limited to one site**, with `ai_agents:write`, `organizations:read` and `organizations:write`, AI tasks turned on: the sentence on the recipe card, and in the window from a ticket and from a contact; Close works with the keyboard.
4. Partner Technician, `/settings/wisp-memory#tab=users`: "My memory" with the line above it; the line goes when another tab is chosen. Also at 375 px and with a screen reader.

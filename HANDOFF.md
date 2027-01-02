# Handoff: an organization, a policy and a ticket say what could not be read

Branch `fix/missing-facts-are-said`, from `fix/shared-parts-joined-66`. No pull request is open.

| Point | State |
|---|---|
| 1. Key dates of an organization | fixed now, with the same fallback in the four clients |
| 2. Service tab: two parts, one list | fixed now |
| 3. Summary of an organization without "Try again" | fixed now |
| 4a. Policy: reach and "Outranked on" | fixed now |
| 4b. Contacts lose the column "Portal" | the read and the line are ready; **shown only after one line in `ContactsCard.tsx`** (below) |
| 4c. Head of an organization | fixed now |
| 4d. Ticket: suggested triage, AI draft, diagnosis | fixed now |
| 4d. Ticket: assignee and category | the fields are ready; **shown only after the lines in `TicketsPage.tsx`** (below), which reads both lists |
| 5. Customer name is the start of an id | fixed now in the contracts; invoices and quotes: lines below |
| 5. The same notice three times on the billing tab | was fixed already (commit 8d20e2cdb9): the tab hands over the name, and none of its lists reads the organizations. Changed nothing |

## Deviations

- "Try again" is the existing shared button; its English word is "Retry".
- Point 1: the brief names `monitoring/conversion/conversionApi.ts` 34. The fallback with the status stands in `automations/conversion/conversionApi.ts` 34, and was changed there. The file in `monitoring` has no bare status, only fixed English sentences; left as it is.
- Point 1: "Internal Server Error" from the server counts as no text for a person. `testSourceTool` in `toolSources/api.ts` had the same bare status and was changed too.
- Point 2: only the table has the button. The part above says in muted words that the list could not be loaded.
- Point 4a: the sentence of the brief stands beside Save when the **reach** failed. "Outranked on" is another read, which can fail alone; "How many devices this reaches could not be read" would then stand beside a button that shows the number. So it has its own sentence where "Outranked on" stands: "Whether another policy wins this feature on some devices could not be read." Either button reads whatever of the two failed.
- Point 4d: the three AI reads share one line; the diagnosis has its own, where it stands. An AI card that is still shown from an earlier read counts as not missing.
- Point 4d: the line at the assignee says "nobody else can be chosen now", not "cannot be changed": "Assign to me" and "Unassign" in More can still work.
- Point 4d: a ticket carries only the id of its category, so without the list the value reads "Current category" or "No category".
- 401, 403 and 404 stay silent in the contacts and the ticket: there the part is not for this person, as before.
- Point 5: while the organizations are on their way the name is "…", not the start of an id.
- New shared part `components/shared/ReadFailedLine.tsx`: a `ReadFailed` that takes no place until a read has failed, and keeps the focus after "Retry".

## Checks

- Tests of the changed folders, `src/lib` and `src/locales`: **1,300 files of 1,300** passed (23,911 tests). One file had been renamed while the run was on; it was run again by itself and passed.
- Tests that read source from disk, outside those folders and inside `src/lib`: **219 files of 219** passed. `no-unreachable-files` failed at first, rightly: the line for the contacts stood in a file that no page reaches yet. It now stands in `contactPortalAccess.ts`.
- After that move: 7 files of the contacts with the line put into `ContactsCard.tsx` for the trial (133 tests), and 73 files with `no-unreachable-files`, the words of all languages and the locales (2,025 tests), all passed. The other folders were not run again.
- `npx astro check`: 7,455 files, 0 errors, 0 warnings, on the last state of the branch.
- `pnpm pre-pr`, before that move: 80 of 81 passed. `golangci-lint` failed because this machine has no `pcap.h`; no Go file is changed.
- API tests, contract and integration suites: not run, no file of the API is changed.

## Seen red before the change

- Point 1: 14 cases in `OrgKeyDatesCard.test.tsx` and `failedAnswerText.test.ts` ("Request failed (500)", "Malformed response body (200)", no button), later 1 more for the test of a tool.
- Points 2 and 3: 5 cases in the tests of the service tab and the overview.
- Point 4: 4 policy cases (reach and precedence, each with a 500 and with an unreadable answer); 3 cases of portal access (with the failure not recorded); 2 cases of the head of an organization; 10 of 12 ticket cases (the other two are refusals, which stay silent), and 2 more after the review (a late failure, an empty list after the button).
- Point 5: 3 cases in the tests of the contracts and of the helper.
- One test of the reach read as a 500 but answered 200 at first; corrected after it was seen red, so that one case was seen red only with an answer of another shape.

Review: one reviewer read the whole diff; six findings, all right, all fixed in commit b708430311, one round.

## To look at in a browser

Nothing was looked at in a browser; the layout is judged from code only. Each step: stage of `e2e-tests/narrow-windows`, with the named answer replaced by a 500. Wide, and at 390 px.

1. Organization, Service tab. `GET /orgs/:id/deliverables`; the stage needs one deliverable due within 90 days. One button, in the table; after it both parts are full.
2. Organization, overview. `GET /orgs/organizations/:id/summary`. The notice with its button, and in the head "Sites: Could not be loaded" and "Primary contact: Could not be loaded". Then the Devices tab: the head says the same.
3. Organization, overview. `GET /orgs/:id/key-dates`. The card keeps its title; the sentence and the button stand in it.
4. Policy with a feature set here. `GET /configuration-policies/:id/reach`. The line stands beside Save and wraps above it on the small screen.
5. The same policy. `GET /configuration-policies/:id/precedence`. The notice above the feature; after the button the "Outranked on" line.
6. Ticket that is not merged, for a person who may edit. `GET /tickets/:id/triage-suggestion`, `/ai-drafts`, `/ai-proposal`, `/ai-work`. One line at the end of the conversation, one under the details.
7. With the lines of `TicketsPage.tsx` in: a ticket with an assignee and a category. `GET /users`, `GET /ticket-categories`. **Look at the head**: the sentence takes the row under the controls, "More" stays in its place, and after the button no empty row is left.
8. With the line of `ContactsCard.tsx` in: an organization with contacts. `GET /orgs/organizations/:id/portal-users`. One line above the list.
9. Contracts of all organizations. `GET /orgs/organizations`. "Name could not be loaded" in muted colour.

## Decisions for the owner

1. An organization that is missing from a list that **was** read also shows "Name could not be loaded". Recommended: keep; the page does not know more, and an id helps nobody.
2. `components/deliverables/ApplyTemplateModal.tsx` line 93 still throws "Request failed (…)". Not named in the brief, left. Recommended: `failedAnswerText(res.status)` from `@/lib/failedAnswerText`, in the next change of that file.
3. When both counts of a policy fail, two lines show. Recommended: keep; each stands where its number is missing.

## Lines for files of others

**`apps/web/src/components/settings/ContactsCard.tsx`**: without it the line of point 4b is not shown. Tried with the tests of the card (all passed), then taken out.

```tsx
// add ContactPortalReadFailed to the import from './contactPortalAccess'
// directly above `{portal.available && selected.size > 0 && (`
<ContactPortalReadFailed portal={portal} />
```

**`apps/web/src/components/tickets/TicketsPage.tsx`**: without it assignee and category stay silent text. Tried with the tests of the page (10 files, 542 tests passed) and the type check, then taken out.

```diff
@@ -51,6 +51,7 @@ import { TICKET_FOCUS_SUBJECT_ID } from './TicketFocusHeader';
 import { useTicketRowActions } from './ticketRowActions';
 import { SortedByDueDate } from './TicketRowSummary';
 import { assignTicketToMe, deleteTicket } from './ticketRowRequests';
+import { useOptionList } from './useOptionList';
 import { UNCHANGED, categoryRefusal, showBulkOutcomeToast, withLeftOut, type BulkResult, type LeftOut } from './ticketBulkOutcome';
 import {
   NO_BULK_CHOICE, bulkQuestionTitle, bulkTargetsNote, chosenBulkChange, hasBulkValue,
@@ -68,6 +69,7 @@ import SiteScopeChip from '../shared/SiteScopeChip';
 const stripHash = (hash: string): string => hash.replace(/^#/, '');
 
 const TICKET_READS = ['tickets'] as const;
+const NO_CATEGORIES: never[] = [];
 // `#site=<id>` (#14528): the queue lists only tickets on that site's devices.
 // The site resolves, and the header switches to its organization, before the
 // queue reads anything (spec 2026-12-19 §4.4).
@@ -229,10 +231,14 @@ export default function TicketsPage({ routeTicketId }: Props = {}) {
   const siteFilter = siteFromHash.siteId;
   const siteHeld = !siteFromHash.canRead || (queueHash.siteId !== undefined && siteFilter === undefined);
   const siteNamed = siteStatus !== 'none' && siteStatus !== 'reading';
-  const [categories, setCategories] = useState<Array<{ id: string; name: string; isActive?: boolean }>>([]);
+  // Filter options load once reads are allowed (under a site, once the header
+  // shows its organization); a field of the ticket says when its list could not be read.
+  const mayReadOptions = !siteHeld && ticketsRead === 'ask';
+  const categoryList = useOptionList<{ id: string; name: string; isActive?: boolean }>(mayReadOptions ? '/ticket-categories' : null);
+  const categories = categoryList.rows ?? NO_CATEGORIES;
   const activeCategories = useMemo(() => categories.filter((cat) => cat.isActive !== false), [categories]);
   // null = assignee select hidden (e.g. caller lacks USERS_READ); graceful degradation, no error UI.
-  const [assignees, setAssignees] = useState<UserOption[] | null>(null);
+  const { rows: assignees, readAgain: readAssigneesAgain } = useOptionList<UserOption>(mayReadOptions ? '/users' : null);
   // Bulk selection (UI brief §6): checkbox column + slide-up action bar.
   const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(new Set());
   // The board's active row (roving focus): j/k move it, Enter opens it.
@@ -270,31 +276,6 @@ export default function TicketsPage({ routeTicketId }: Props = {}) {
   const rootRef = useRef<HTMLDivElement>(null);
   const fillHeight = useFillAvailableHeight(rootRef);
 
-  // Filter options load once reads are allowed (under a site, once the header
-  // shows its organization); failures degrade per-select (not critical path).
-  useEffect(() => {
-    if (siteHeld || ticketsRead !== 'ask') return;
-    let cancelled = false;
-    const readJson = async (res: Response): Promise<unknown> => (res.ok ? res.json() : null);
-    void (async () => {
-      const [catRes, userRes] = await Promise.allSettled([
-        fetchWithAuth('/ticket-categories').then(readJson),
-        fetchWithAuth('/users').then(readJson)
-      ]);
-      if (cancelled) return;
-      if (catRes.status === 'fulfilled' && catRes.value) {
-        const body = catRes.value as { data?: Array<{ id: string; name: string; isActive?: boolean }> };
-        setCategories(body.data ?? []);
-      }
-      if (userRes.status === 'fulfilled' && userRes.value) {
-        const body = userRes.value as { data?: UserOption[] };
-        const rows = Array.isArray(body) ? body : body.data;
-        if (Array.isArray(rows)) setAssignees(rows.filter((u) => u.id));
-      }
-    })();
-    return () => { cancelled = true; };
-  }, [siteHeld, ticketsRead]);
-
   // The /tickets query for the current tab + filters, without the page; null on the
   // review tab, which isn't a ticket query (InboundReviewQueue loads its own data).
   // null too while the filter is held: the bar says why, and no list is read without it.
@@ -1399,6 +1380,7 @@ export default function TicketsPage({ routeTicketId }: Props = {}) {
                 refreshToken={paneRefresh}
                 assignees={assignees}
                 categories={activeCategories}
+                readListAgain={{ assignees: readAssigneesAgain, categories: categoryList.readAgain }}
                 onTicketPatched={onWorkbenchPatched}
                 onDeleted={onWorkbenchDeleted}
                 onMerged={onWorkbenchMerged}
```

**`apps/web/src/components/billing/InvoicesPage.tsx`** (`orgName` ~253, `loadOrgs` ~258) and **`apps/web/src/components/billing/quotes/QuotesPage.tsx`** (~182, ~187), the same in both. Not tried; `ContractsList.tsx` does the same.

```tsx
import { organizationName } from '@/lib/organizationName';
const [orgsSettled, setOrgsSettled] = useState(false);
const orgName = useCallback(
  (id: string) => organizationName(orgs, id, orgsSettled),
  [orgs, orgsSettled],
);
// in loadOrgs: in the catch after handleActionError(…), before `return;`, and again after `setOrgs(list);`
setOrgsSettled(true);
```

**Documentation** (`apps/docs/src/content/docs/features/`):
- `configuration-policies.mdx` 217, after "for example **Save · reaches 212 devices**.": "If the number could not be read, a line beside **Save** says so and offers **Retry**; saving works as usual."
- `ticketing.mdx` 65, at the end (with the lines of `TicketsPage.tsx`): "If the list could not be read, the assignee stays as text, with a line that says so and **Retry**."
- `portal.mdx`, under "Give contacts portal access" (with the line of `ContactsCard.tsx`): "If a line above the contacts says that portal access could not be read, press **Retry**: the **Portal** column and its actions come back with the answer."

## Release note

When part of an organization, a policy, a ticket or a contract cannot be read, Breeze now says so in plain words and offers **Retry** where a new attempt can help, instead of leaving the part out or showing a status number.

## Pull request text

**fix(web): an organization, a policy and a ticket say what could not be read**

When a read fails, several pages showed a bare status such as "Request failed (500)", or left the part out without a word.

- **Organization:** the key dates and the summary say what failed, with a retry. The service tab reads its deliverables once for both parts, so one retry repairs both. The head keeps the sites and the primary contact, with "Could not be loaded".
- **Policy:** a line beside Save says that the reach could not be read, and another that it is not known whether another policy wins. Save works as before.
- **Contacts:** the read of portal access tells a failure from a refusal, with a line ready for the contacts card.
- **Ticket:** suggested triage, drafts and the AI diagnosis say when they could not be read. The assignee and the category can say why there is no menu.
- **Contracts:** "Name could not be loaded" in place of the start of an id.
- Four API clients no longer show a status number. New words are in all eight languages.

After a retry the keyboard focus stays at the part. A refusal stays silent where the part is not for that person. No change to the API or to who may do what.

Refs #14905

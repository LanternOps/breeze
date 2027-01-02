# UI coherence — one platform, not a set of pages

**Status: in force.** Written 2026-12-04 from MSP feedback and checked against
it (section 4). The owner delegated the decisions in section 8 and they are
settled as written. Enforcement by test is not built yet (section 9).

Three documents govern the web console. Read the one that matches the question.

| Question | Document |
|---|---|
| How does it look? Colour, type, spacing, component recipes | `apps/web/DESIGN.md` |
| Where is a setting edited, and how does it inherit? | `docs/agents/settings.md` |
| How does a page behave, and how does it fit with every other page? | this file |

Why this exists: MSPs using Breeze in production said the parts are good and the
whole is uneven. The same data is shown and filtered differently from page to
page, actions live on a different page from the data, and a saved set of devices
works in some places and not others (#13118, #13119, #13124, #13117). Each page was built
to answer one request. These rules make every page answer to the same contract.

How to use it:

- **Building or changing a page:** apply the rules in section 1 and the names in
  section 2, and fill in the PR statement in section 6.
- **Reviewing an existing page:** score it with the lens in section 3 and record
  the result as section 5 describes.

---

## 1. The rules

Each rule has a test. The test is what a reviewer, or an agent, checks on a page.
A rule that names a shared component means: use it, and if it cannot do what the
page needs, extend it. Do not write a second one.

### Objects

**1. One object, one view.** A device, alert, ticket, script, policy,
organization or site is listed by one component wherever it is listed, with the
same columns available, the same status chip and the same row behaviour. A page
adds its own columns to that component; it does not build a table of its own.
The API returns the same summary shape for an object on every page that lists
it, plus that page's extra fields.
*Test:* does this page list an object that has a home list elsewhere? If yes, is
it the same component? (#13124)

**2. Everything named is a link.** Wherever an organization, site, device,
ticket, alert, script, policy or user is named, the name is a link to its
record, made with `shared/EntityLink.tsx`.
*Test:* is any object name on the page plain text?

**3. An object carries its actions.** Wherever a device, network asset, ticket
or alert appears as a row or a card, its standard actions are on it: the same
row menu as on its home list (`shared/ActionMenu.tsx`), with at most one inline
primary action. This is how a user finds out what Breeze can do with the thing
in front of them. A printer row offers its own web page through the Network
Proxy. A device row in a compliance table offers Connect and Run script.
*Test:* from this row, can the user start the object's standard actions without
opening its record first?

**4. One name per thing.** One term per concept in labels, navigation, docs and
AI replies, taken from the glossary in section 2. Dates, durations, numbers and
sizes go through the shared formatters (`lib/dateTimeFormat.ts`,
`lib/i18n/format.ts`), never a local `toLocaleString` or a `formatDate` written
inside the component.
A device is named by its display name, else its hostname; where a display name
is set, the hostname is the second line or the next column, and the search of a
table matches both. Tables draw the name with `DeviceCell` or `deviceNameCell`;
every other place uses `deviceDisplayLabel`, or `deviceLabelWithHostname` where
one line has room for both names (`lib/deviceDisplayLabel.ts`).
*Test:* does the page use a term or a format that another page spells
differently? Does a device with a display name show it here, with its hostname
beside it, and does the search find it by either?

### Working with sets

**5. Act on the set you see.** Any list of devices offers the same selection and
the same bulk actions as the Devices list. The same holds for every object that
has bulk actions on its home list. A number that counts objects ("10 devices")
is a link that opens that set as a list, where it can be selected and acted on.
The user never leaves the page to act on the rows in front of them.
*Test:* can the rows be selected, and is the bulk bar the home list's bar? Does
every count open its set? (#13115) A list that has no bulk action to offer has no
row selection: `DeviceListView` draws no checkboxes and no bar when the page passes
no bulk action, so a mount cannot ship an empty bar.

**6. One filter language.** Every list filters with the same controls, built on
the shared filter catalog (`components/filters/`).
- Anything a page shows about an object can be filtered on.
- A device filter worth keeping is saved as a **device group**. The group is the
  one saved set of devices. There is no second object for "a filter I saved".
- A group is defined once, for the partner or for one organization, and is
  chosen by reference anywhere a set of devices is chosen: a script run, a flow,
  a policy assignment, a report, a dashboard counter. Editing its rule changes
  every place that uses it.
- A picker says, before the user saves, when a feature will refuse a group
  (rules on values a device reports about itself cannot target anything that
  grants the device a capability).

*Test:* is there a column on this page the filter cannot express? Can the filter
in front of the user be saved as a group from here? Does this page's target
picker take a group, and warn when it will be refused? (#13117, #9900, #8957)

**7. A view before a page.** Before building a page that answers one question
about an object ("devices missing a patch", "devices with this application"),
check whether it is that object's home list with a filter, two extra columns and
a sort. If it is, ship it as a device group shown on that list, and link to it. MSPs
differ in what they watch; give them the list, the filter and the columns, and
let them keep their own. A page of its own needs a reason the list cannot meet:
a chart over time, a workflow, data that is not one row per object.
*Test:* could this page be the home list with a filter and extra columns?

### Actions

**8. One action, one dialog.** An action (run a script, deploy software, reboot,
apply a policy) opens the same dialog wherever it is started. The dialog carries
the choices that would otherwise send the user to another feature: which devices
(the selection, or a device group) and when (now, when each device is next
online, at a time, on a schedule). Where another feature owns the scheduled
form, the dialog hands off to it with the action and the target filled in.
*Test:* to run this again every week, or to include devices that are offline,
does the user start over somewhere else?

**9. Every action answers.**
- A mutation goes through `runAction` and the user sees the outcome.
- **A write that got no answer may have been done.** There is one core for it,
  `readUntilAnswered` (`apps/web/src/lib/outcomeCheck.ts`): it reads what is stored
  until that is known (every 15 seconds while the window is visible, at once when the
  connection or the window comes back), and stops at a refused read or a sign-out. Write
  no second loop. Not moved to it yet: `useReadAgain` and `lostDraft` in
  `apps/web/src/components/billing/shared/`. Do not copy them for a new page.
  - A form with a list behind it: `useLostAnswer`, with `findMade`, `LostAnswerFields` and
    `LostAnswerNotice`. Any other write: `useOutcomeCheck` with `OutcomeNotice`. Outside a
    component: `readUntilAnswered`. A button that waits takes `heldBy`, not `disabled`.
  - The page says what it read: "not in the list yet", never "was not created"; the
    server can still be at work. The general words are `common:lostAnswer`.
  - It says so once when the form was closed first, looks again before a second press
    sends, and keeps a form that was changed since (`keep` of what was found).
  - "Since the press" goes by the clock of the server with one slack, `CLOCK_SLACK_MS`
    (30 seconds): the row has the time of the database, the answer that of the API. Too
    little makes a second entry, so the entry must also fit what was sent, and its maker.
- An action that is queued says so, and shows where it is waiting.
- A control is disabled only when the server would refuse the action, and then
  it says why in its title.
- Friction matches risk. Confirm what is destructive or hard to undo, and
  nothing else. The same action asks the same way on every page.

*Test:* is any control disabled for a reason the API does not share? Is any
result silent? Does this page confirm an action that another page runs without
asking, or the reverse? (#13116)

### Finding your way

**10. The customer is the spine.** Partner → organization → site → device is how
technicians think, so every page says whose data it shows.
- With all organizations selected, a list of tenant data has an Organization
  column.
- Moving between pages keeps the selected organization and site.
- An organization record and a site record link to that customer's devices,
  policies, networks, software, alerts, tickets and custom fields, already
  filtered.
- A feature that is set up per organization or per site says on its own page
  which ones it covers, and where to change that.
- Scope is read with `hooks/useOrgScope.ts`, and a record's audience is shown
  with `shared/ScopeBadge.tsx`.

*Test:* from this page, how many clicks to the same data for another customer?
From a site, how many clicks to its policies? Can the user tell which
organizations this feature is switched on for? (#13114, #6720)

**11. One home, reachable by search.**
- Every page is in the navigation at one URL, placed by the object the user is
  working on, not by how the feature was built. Old URLs redirect.
- Search (the header box and Cmd/Ctrl+K are one palette) covers every customer
  the user can access. Narrowing to one customer is a choice the user makes in
  the palette, never a side effect of the organization switcher.
- Every page, and each tab inside it, is found in the palette by its name and by
  the words people bring from other tools (section 2).
- A search box on a page filters that page's list, and its placeholder says so.

*Test:* is the page in the nav registry? Does the palette find it by the word a
technician would type? Is there a search box on the page whose scope is not
stated? (#12210)

**12. State lives in the URL.** The selected tab, filters, sort, page and open
record are in `window.location.hash` (`lib/useHashState.ts`, `lib/hashParams`).
Reloading, going back, or pasting the link to a colleague shows the same thing.
*Test:* set a filter and a tab, reload. Is it the same view?

### Page structure

**13. One skeleton per page type.** Every page is one of four types, and each
type has one layout.

| Type | What it is | Skeleton |
|---|---|---|
| List | many of one object | `PageHeader` with the primary action on the right; filter bar; table with `SortableTh` headers; paging |
| Record | one object | `RecordPage` (`components/shared/record/`): a header card with name, status, whose it is and actions; tabs with Overview first; its own loading, no access, not found and error states |
| Editor | create or change one object | form, one Save (settings rule 7) |
| Overview | a dashboard or report | tiles that click through to the list they count (#6721) |

- **Pages that are tabs of one area** (Alerts, Automations) share one title above
  the tabs, drawn by the area's tab strip. They open with `TabIntro`, one sentence
  with the primary action on the right, in place of `PageHeader`.
- **Lists** sort and page on the server whenever the list can exceed one page.
  Lists people select from (devices, alerts, tickets, patches) use numbered
  pages with a page-size choice and a total. Logs and histories use "load more".
- **What a page asks `ObjectList` (`components/shared/list/`) for, in place of a
  table, ticks or a menu of its own:**
  - `inAddress={false}`: the page, size, order, search and filter stay in the list, for one in a dialog or a second one on a page;
  - `keepSelectionOverSearch`: ticks stay over a search and a filter, and the bulk bar says how many are not on screen (static source);
  - `selectAllRows`: the box in the head ticks every row over all pages (static source), and `toolbar` is given `pageRowIds`, the rows of this page;
  - an action's `href` (with `opensPage`): an entry that opens a page is a real link; `hint`: one muted line on what it does; `run` gets the rows as its second argument, except for "all matching";
  - `noMenuTitle` (`noTitle` of `ActionMenu`): a name that must not appear in a tooltip;
  - a column's `fixedOrder`: the list has one order, by this column, and its head says so without a button.
- **The head of a list names the order of the rows on screen.** While another
  order is read from the server the pressed column is marked as busy
  (`aria-busy`); the head changes with the rows.
- **The rows of a history or a log** are a `HistoryTable` (`components/shared/history/`).
- **A record page describes its record and draws none of the layout itself.** It
  gives `RecordPage` a header, tabs and breadcrumbs. A record that keeps its own
  body (the ticket's panes, the policy's feature rail) passes `body` in place of
  `tabs` and is marked as a variant. A new `[param]` route goes into
  `recordRoots.ts`, as a record or with the reason it is not one; the guard
  `record-pages-use-record-layout` checks it.
- **What a record page asks the layout for, in place of a workaround:** its old
  tab ids and test ids (`tabIdPrefix`, `tabStripTestId`, `testIds`), a long title
  (`heading.clamp`), a line under a menu action (`hint`), a primary action that the
  scope line describes (`describedByScopeLine`), a click on the open tab that
  clears its selection (`clearSelectionOnReselect`), a header and tabs that stay in
  view over a long document (`pinned`), and a tab whose editor outlives a switch
  (`keepMounted`). Focus after an action, the
  space between banners, and Back and Forward are the layout's own.
- **A record is the complete home for its object.** Everything attached to the
  object is a tab on its record or a link from it. Nothing about a device, a
  site or an organization is reachable only from the sidebar.

*Test:* which type is this page, and does it use that skeleton's shared parts?
Is the list sorted or paged in the browser over a partial result? Is anything
that belongs to this object missing from its record?

**14. One overlay grammar.**
- `ConfirmDialog` to confirm.
- `Dialog` for a decision or a short form.
- `Drawer` to look at or edit one row without leaving the list: the form fits
  one screen and the user returns to the same list.
- A full page when the form has tabs or more than about ten fields.
- The **dock** for a tool that follows the user across pages (Breeze AI, Help,
  Ticket reply). One dock below the header, one tool visible at a time. On wide
  screens it sits beside the page, which stays usable; on narrow screens it
  opens over the page behind a backdrop, and Escape or the backdrop closes it.
  A docked part of a record links to its record and yields to it when that
  record is open. The dock never owns a work queue, a second editor for
  something already on screen, or an action available only there.
- A window that can hold typed text takes its `onClose` from `useDiscardGuard`
  (`apps/web/src/components/settings/useDiscardGuard.tsx`). While there is typed
  text, it also holds the page by itself: a link, Back and a switch of the
  organization ask the same question, and a reload brings the browser's own.
  - A window that goes to another page after a save calls `release()` first.
  - A window inside a page that already holds the same text passes
    `holdsPage: false`.
  - `apps/web/src/components/shared/windowsAskBeforeTheyClose.test.ts` holds
    this rule. A window that needs no question stands there with the reason.
    It reads a `ConfirmDialog` with a text field too. Where the first question
    would be amber as well, use a `Dialog`, so that the two can be told apart.
- When the server has answered a change, the window closes, then the message
  appears, then the list is read. The row shows what was saved at once. Where
  the answer does not hold all of it, the row opens again only after the read
  (`apps/web/src/components/settings/useOpenAfterRead.ts`). A refusal keeps
  the window and its text. A secret that is shown once stays until the person
  closes it.
- Never `window.confirm`, `window.prompt` or `window.alert`, never a hand-written `fixed inset-0` panel.

*Test:* is every overlay one of the shared three, used for its purpose?
Can the user finish the work on the record, leave and return without losing a
draft, and see only one editor for the same thing?

**15. Every state is designed.** A page has five states and all five are built:
loading, empty, error with a retry, no permission, and organization required.
Empty uses `shared/EmptyState.tsx` and says what to do next.
The parts for the other states are in `shared/states/`.
Draw a read's states and its content inside one `StateRegion`, so that Retry shows
the loading state at once and keyboard focus stays there.
*Test:* with no data, with the API failing, and with a read-only role, what does
the page show?

---

## 2. Names

The name to use in new copy. Existing copy that differs is debt. Counts are
occurrences in the English catalogue on 2026-12-04, to show which term already
leads. `apps/web/src/locales/TERMINOLOGY.md` stays the translation glossary;
this table decides the English noun it translates.

| Use | For | Not | Notes |
|---|---|---|---|
| **Organization** (1,508) | the MSP's customer as an object: navigation, columns, pickers, filters | customer (352), client (157), tenant (207) as a second label for the same thing | "Customer" is fine in a sentence, and on documents the customer reads (quotes, invoices, the portal). "Tenant" means a Microsoft or identity tenant only. |
| **Partner** (473) | the MSP's own account | MSP as an object name | "MSP" is fine in explanatory prose. |
| **Device** | a machine with the Breeze agent | endpoint, except in pricing and in a vendor's own terms | |
| **Network asset**, **manual asset** | things in the list that have no agent | device | The list is "Devices & Assets". |
| **Device group** (66) | a saved set of devices: **dynamic** (a rule decides) or **static** (picked by hand) | saved filter (13), saved view (4), custom view, smart group | Saved filters are a second, weaker copy of a dynamic group and are being folded into groups (#13117). Until then the Devices list says "saved view" and Settings says "saved filter" for the same stored object. "View" is reserved for how one user looks at a list (columns, sort), when that exists (#13124). |
| **Flow** | an automation the user builds; **Automations** is the area | job, for new work | Jobs are being retired into Flows (#12433). |
| **Configuration policy** (90) | the policy that carries feature settings | "policy" alone; "config policy" outside the nav label | Other policy types always carry their qualifier: software policy, patch policy. |
| **Breeze Assist** (27) | the app on the end user's device | Breeze Helper (3), helper | "OneDrive Helper" is a different feature and keeps its name. |
| **OS account** | the signed-in operating-system account that the Breeze agent attested, as on a ticket sent from Breeze Assist | user, contact | A contact is the org's person record; a technician links one by hand. |
| **Ticket reply** | the dock tool that carries one ticket's public conversation and live claim across pages | chat, conversation panel | One reply is carried at a time. It yields to the ticket's own page and shows nothing beside another ticket's. **Join live**, **Take over live**, **Leave live** and **Keep reply open** are its controls. |
| **Threats** | the malware and threat detections page (`/security/vulnerabilities`) | Vulnerabilities, for this page | **Vulnerabilities** is the CVE feature at `/vulnerabilities`. |
| **AI governance** | the page for tool tiers, guardrails and approval history; in the AI section | AI Risk, AI Risk Engine | The AI Risk Engine still names the tiering concept in docs prose. |
| **Security Response** | the incident workflow at `/incidents` (nav, page title, tab title) | Security Incidents | The object inside stays "security incident". Service Desk keeps its own Incident ticket type. |
| **Change Requests** | the Service Desk ticket type `change` | Changes, for the ticket type | Device **Change History** and the Discovery **Network changes** tab are different things. |
| **Network changes** | the Discovery tab listing detected network changes | Changes, for the Discovery tab | |
| **Action approvals** | the `/approvals` page for AI actions and other high-impact requests | Approvals, as the page name | Patch approvals live on Patches and ticket approvals on tickets. The sidebar badge keeps "Pending approvals". |
| **Knowledge connector** | the extension that indexes files and email for Wisp | Wisp knowledge connector | "Wisp" names the engine only. Its flag names (`BREEZE_WORKSPACE_ENABLED`, `BREEZE_WISP_CONNECTOR_ENABLED`) are unchanged. |
| **Admitted** | a device a person accepted into a reviewed device group: jobs on the group run on it | approved, allowed, trusted | A reviewed group's rule uses a value the device reports itself, so its matches run nothing until admitted. The review list is the Devices list filtered to the group. |
| **Proposal** | a device a reviewed group's rule matches that no person has decided on yet | candidate, pending member | "Proposed for removal" is an admitted device the rule no longer matches; it keeps running until removed. |
| **Keep removing** | a blocklist rule's flag (`autoRemove`) that uninstalls the application from every device the list governs whenever it is found, while enforcement is on; the removal dialog's checkbox and the inventory action | auto-remove, auto-uninstall for one application | In the policy editor the same flag is the rule's **Uninstall when found** toggle. **Auto-uninstall** is the policy-level option that covers every rule. **Stop removing** turns the flag off. |
| **Found again** | a device where a removal cleared the application and the inventory reports it again | Removed, reinstalled | Read from the current inventory, never stored. "Reinstalled" claims a cause Breeze does not know. |
| **Waiting for a maintenance window** | an automatic uninstall that is queued and that a maintenance window holds until the window ends | Held, Suppressed, plain Queued | Decided on the server by the claim path's own rule. A person's removal never waits for a window. **Remove from devices** on a title (Software Inventory) replaces the waiting uninstall. |
| **Stale** (alert) | an open alert that gets no new readings because its device is offline | outdated, orphaned, suspended | Derived on the server (`services/alertStaleness.ts`), never stored. The word is for the API and the code: the row and the alert say **Device offline** with the time, and the filter is called **Not checked while offline**. An alert the server can still check while the device is offline is not stale. |
| **Not reported** | a value that could exist and that the device or service has not sent | N/A, -, Unknown, blank | Drawn by `MissingValue` (`components/shared/states/`): the words in a column with a "Not reported" filter, a dash elsewhere, always the words for screen readers. **Unknown** is a value that arrived and that Breeze cannot read; **None** is a known empty value. |
| **Not applicable** | a value this kind of object does not have, such as the agent version of a network asset | N/A, Not reported | Always a dash, with the words for screen readers. |
| **Custom field** (51) | a field the MSP defines | UDF, attribute | |
| **Preview feature** | a feature that is not finished and is hidden until a platform administrator switches it on for one partner (Administration → Preview features) or the server lists it in `BREEZE_PREVIEW_FEATURES` | beta feature, experimental, early access, hidden feature in UI copy | **Beta** is a different state: a finished feature that may still change. Previews are unsupported. |

**Words people bring from other tools.** The palette finds the page on the left
when the user types a word on the right. The words the palette knows are
`NAV_KEYWORDS` in `apps/web/src/lib/paletteIndex.ts`; this list is what they need to cover.

| Page | Also found by |
|---|---|
| Custom fields | UDF, user-defined field |
| Automations | jobs, scheduled tasks, components |
| Device groups | filters, views, custom views, saved searches, collections, smart groups |
| Privileged access | PAM, elevation, admin rights |
| Organizations | customers, clients, companies |
| Breeze Assist | helper, tray, agent icon |
| AI governance | AI risk, governance, shadow AI |
| Security Response | incident response, security incidents |
| Action approvals | approvals |
| Network | network monitoring, SNMP |

Add a row whenever a second name for the same thing shows up in feedback.

## 3. The lens

Score one page at a time. For each of the fifteen rules give one of four marks.

| Mark | Meaning |
|---|---|
| Pass | meets the rule's test |
| Partial | meets it for the main path, not all of it |
| Fail | does not meet it |
| n/a | the rule does not apply to this page type |

For each Partial or Fail, record three things:

- **Evidence:** `file:line`, or what you saw in the browser. Say which. A mark
  from reading code is "verified in code", not "verified in the app".
- **Cost to the user:**
  - A, blocks a task or forces a detour to another page;
  - B, slows a task: extra clicks, re-entering a filter, losing context;
  - C, inconsistent, with no task cost.
- **Fix size:** S, swap in the shared part. M, the shared part needs extending.
  L, needs a spec.

A page's score is its marks, not a number. Sort the work by cost, then by fix
size: A and S first.

## 4. Acceptance scenarios

The rules exist so that these tasks work. Each comes from MSP feedback (the
community session on 2026-12-03, and a customer call on 2026-12-02). A change to
the rules must still make every scenario pass. The "today" column is from a
walk on 2027-01-02: the real pages in a browser with made-up API answers, and the
rest in the code. It proves what a page shows and sends, not what an agent does.

| | The technician can… | Rules | Today |
|---|---|---|---|
| S1 | reach another customer's device from any page in one search, without touching the organization switcher | 10, 11 | Passes. Browser with made-up API answers, 2027-01-02. |
| S2 | from a site, open its policies, networks, software, alerts and custom fields without using the sidebar | 10, 13 | Partly: custom fields open the list of definitions, because a site has no values of its own yet (#3843), and monitor definitions cannot open on one site. Policies, tickets, alerts, map, changes, baselines, printers and software open on the site. Browser with made-up API answers; devices, assets and monitoring in code, 2027-01-02. |
| S3 | see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page | 1, 3, 5 | Passes, both halves up to "queued". Browser with made-up API answers, 2027-01-02; the removal on a local stack on 2026-12-21. |
| S4 | filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page | 5, 6, 8 | Passes. Browser with made-up API answers, 2027-01-02. |
| S5 | apply a configuration policy to that group, then edit the rule and have the policy follow | 6 | Partly: both steps work, but for a group whose rule uses software the policy page says that automations do not apply, and the group page says that they run on admitted devices. The group page and the edit in a browser with made-up API answers; the policy page, and that the policy follows, in code, 2027-01-02. |
| S6 | pin that group to the dashboard as a count that opens the list | 5, 6, 13 | Passes, the number and the list agree. Browser with made-up API answers, 2027-01-02. |
| S7 | queue a script for an offline device from the device's own page and see it waiting | 8, 9 | Passes. Browser with made-up API answers, 2027-01-02. |
| S8 | schedule the same script weekly from the dialog that runs it now | 8 | Passes from the Devices list, to the enabled flow. From an application's devices Back keeps the ticks (in code and tests, not seen in a browser). Browser with made-up API answers, 2027-01-02; local stack on 2026-12-29. |
| S9 | from a printer row, open the printer's own web page through the proxy | 3 | Partly: not followed to its end. The row, the panel and the new tab work in a browser with made-up API answers, 2027-01-02; the printer's page itself needs a real agent and printer. |
| S10 | find custom fields by typing "UDF", and Automations by typing "jobs" | 4, 11 | Passes. Browser with made-up API answers, 2027-01-02. |
| S11 | set up DNS security for some organizations and see on its page which organizations and sites it covers | 10 | Partly: set-up and coverage work, but a block list for Cloudflare or Umbrella never reaches the provider, and a new policy does not say which organization it is for. Browser with made-up API answers; the sync in code, 2027-01-02. |
| S12 | build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page | 6, 7, 13 | Partly: patches and reboots work as pinned groups; there is no backup condition for a group. Browser with made-up API answers, 2027-01-02. |
| S13 | define a group once for every customer and run a script or a deployment against it | 6, 8 | Passes, both halves, with all organizations selected. Browser with made-up API answers, 2027-01-02. |

Feedback that these rules do not cover, because it is not about how pages fit
together: how often AI tools ask for approval (#11990, #10973), the remote
viewer in a browser (#12350), branding and device information in Breeze Assist
(#9849, #13120), and agent footprint (#12121).

## 5. Reviewing existing pages

There are 224 routes. Do not review them alphabetically.

1. **Order by use.** Start with the pages a technician opens every day: Devices
   list, device record, Alerts, Tickets, Scripts, Automations, Patches, Software
   Inventory, Configuration Policies, organization and site records, Dashboard.
   Use product analytics page counts for the rest when available.
2. **One page, one review.** Score it with the lens, in code and in a running
   stack. Record the result in `docs/testing/ui-coherence/<page>.md`: the
   fifteen marks, then the findings.
3. **File by fix, not by page.** A finding that the shared part fixes for many
   pages is one issue for the shared part, with the pages listed. Page-specific
   findings are one issue per page. Label `qa-sweep`, and link #13118 or #13119
   when they apply.
4. **Build the shared parts first.** Reviews will keep finding the same four
   gaps (section 7). Fixing pages one by one before those parts exist copies the
   problem onto every page.
5. **Ratchet.** When a page passes a rule that has a guard test, remove it from
   that test's baseline so it cannot regress.
6. **Run the scenarios.** After each wave of fixes, run section 4 in a browser
   and update the "today" column.

## 6. PR statement

A PR that adds a page, or adds a table, list, filter, overlay or tab strip to
one, states in its description:

- the page type (rule 13), and why this is a page and not a device group on an
  existing list (rule 7);
- which shared parts it uses for the list, filter, selection, paging, row
  actions, overlay and states;
- the count of hand-written tables, overlays, tab strips, search boxes and
  local formatters it adds. A count above zero needs a reason, and an issue to
  remove it;
- any new noun in the copy, and its row in the glossary.

This mirrors settings rule 9. The PR template carries the checkbox.

## 7. Where the code is today

Counted by text search on `main` at 607be48c40, excluding tests. File counts,
upper bounds, not an audit. Existing code is debt, not precedent.

| Rule | Shared part | Using it | Not using it |
|---|---|---|---|
| 1 | `ObjectList` (`components/shared/list/`), on `ResponsiveTable`; `HistoryTable` for logs | 112 files, counted in January 2027 | 268 files hand-wrote a table at the count above |
| 1 | `OrgChoice` (`components/shared/OrgChoice.tsx`) to choose an organization in a form or a filter: a search from the eleventh on, up to ten the browser's own choice; `detail` tells two of one name apart | 16 files, counted in January 2027 | the settings pages and about 20 other places put every organization into a `<select>` |
| 2 | `EntityLink` | 12 files | of 74 files that show a host name, about 24 link it (estimate) |
| 3 | `ActionMenu` | 2 lists | 11 hand-written row menus |
| 4 | `lib/dateTimeFormat.ts` (240 files), `lib/i18n/format.ts` (114) | | 69 files call `toLocaleDateString` or `toLocaleTimeString`; about 104 local date formatters; 14 local `formatBytes`; two `formatNumber` |
| 5 | none app-wide | billing shares one bar | ten lists have selection, most with a bar of their own |
| 6 | `FilterBar` (`components/shared/filter/`); device groups | the device lists and Alerts; groups are taken by id by about twenty features | 71 files have their own search box; a second saved object (`saved_filters`) that nothing references; no way to save a list filter as a group; alert rules, reports and the dashboard take no group |
| 8 | `ScriptPickerModal` | device record and Devices list | no shared dialog for the other actions; no timing choice |
| 9 | `runAction` | 499 files, enforced by test | the device record disables queued commands that the list allows |
| 10 | `useOrgScope` | 19 files | 102 files read the selected organization directly; the Organization column is per-page logic |
| 11 | nav registry test for settings | | no equivalent test for pages outside settings; no synonyms in the palette |
| 12 | `useHashState` | 104 files | 24 files use the query string; several core lists keep filters in memory |
| 13 | `RecordPage`, `PageHeader`, `OverflowTabs`, `SortableTh` | the site record; 12, 10 and 4 files | 18 record pages still draw a layout of their own (the guard's baseline); 24 hand-written tab strips; three paging patterns (in-browser slice in about 15 files, offset or page in about 60, "load more" in 35) |
| 14 | `Dialog`, `Drawer`, `ConfirmDialog`, `DockShell` | 114, 20 and 129 files | up to 84 hand-written overlays; `window.confirm` in 22 files |
| 15 | `EmptyState` | 17 files, none of the core lists | no shared loading or error state; 399 files draw their own spinner |

**The parts that pages move onto.** Most Fail marks will trace to these.

1. The list component: `ObjectList` has the table, sortable headers, selection,
   bulk bar, row menu, paging, column choice and the states (#13124).
2. A filter bar that any object can configure, where a device filter is saved
   as a device group and groups are picked by reference (#13117).
3. A record layout: header, tabs, actions.
4. State components: loading, error with retry, no permission.

**Guard tests.** The repo already enforces conventions with tests that carry a
baseline (`no-silent-mutations`, `no-clipped-tables`, `settingsPageRegistry`).
The same pattern fits these rules. Each starts with today's files as its
baseline and fails only on new ones:

- no new `window.confirm` (rule 14);
- no new `fixed inset-0` outside `components/shared/` (rule 14);
- no new `toLocaleDateString`, `toLocaleTimeString` or local date formatter
  (rule 4);
- no new hand-written `role="tablist"` (rule 13);
- no retired noun from section 2 in new English copy (rule 4), in the style of
  the `aiVocabulary` guards;
- no new component that renders its own table of devices (rule 1): every device
  list mounts `DeviceListView` (`apps/web/src/components/devices/list/DeviceListView.tsx`);
  enforced by `no-new-device-tables.test.ts` (and `no-new-fetch-all-devices.test.ts`);
- no new component that renders its own table of network assets (rule 1): every
  list of network assets mounts `NetworkAssetListView`
  (`apps/web/src/components/networkAssets/NetworkAssetListView.tsx`);
  enforced by `no-new-network-asset-tables.test.ts`;
- no new local dash for a missing value (rule 15): use `MissingValue`; enforced by
  `no-local-missing-value.test.ts`;
- every page is in the nav registry or redirects (rule 11).

Rules 3, 5 to 10 and 15 need a person or a browser run. They belong in the
`ui-qa-sweep` skill as a coherence pass that runs the scenarios in section 4.

## 8. Decisions

Settled on 2026-12-04. The owner delegated these to the recommendations.

| | Decision | Outcome | Where it lives |
|---|---|---|---|
| D1 | Row actions | A menu on every row (`ActionMenu`), plus at most one inline primary action | rule 3 |
| D2 | Paging | Numbered pages with a page-size choice and a total on lists people select from; "load more" for logs and histories | rule 13 |
| D3 | Drawer or page | Drawer when the form fits one screen and the user returns to the same list; a page with tabs or more than about ten fields | rule 14 |
| D4 | Hash or query string | Hash, as `CLAUDE.md` already says. The 24 query-string files are debt. | rule 12 |
| D5 | Glossary | Section 2. Organization, Device, Device group, Flow, Configuration policy, Breeze Assist. | rule 4 |
| D9 | Saved filters and device groups | One object: the device group. Saved filters fold into dynamic groups. Confirmed by the owner on 2026-12-04. The spec for #13117 settles how. | rule 6 |
| D6 | Guard tests block PRs | Yes, with baselines. New code conforms; old code leaves the baseline as it is fixed. | section 7 |
| D7 | Portal and mobile | Rules 2, 4, 9 and 15 apply everywhere. The rest are for the console. | this row |
| D8 | Review of existing pages | One tracked feature with a wave per page group, started after the list component lands | section 5 |

## 9. Still to do

1. The remaining guard tests in section 7. Built (#13814), in
   `apps/web/src/lib/__tests__/`, sharing `uiCoherenceGuard.ts`, each with a
   shrink-only baseline in `baselines/<name>.txt` (one path per line, sorted;
   a new offender or a stale entry fails): `no-window-confirm`,
   `no-window-prompt` (also `window.alert`),
   `no-fixed-inset-overlay`, `no-locale-date-time`, `no-handwritten-tablist`, `no-handwritten-list-search`,
   and `no-orphan-pages` (rule 11, against the `Sidebar.tsx` nav; record pages
   with a `[param]` segment are exempt). Not built: the retired-noun guard, and
   the local date formatter part of the rule 4 line. Beside them,
   `no-unreachable-files.test.ts` fails for a file under `apps/web/src` that no
   page reaches: delete such a file with its tests and texts, or use it on a
   page. Do not write an `index.ts` that nothing imports.
2. A coherence pass in the `ui-qa-sweep` skill.
3. The review of existing pages, registered as a feature (D8).

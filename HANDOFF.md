# The menu, the search and the integrations offer only what a person can open

Branch `fix/menu-and-search-by-permission`, from `origin/fix/shared-parts-joined-44` (d2e301851f). No pull request is open, no migration, no change to a route.

| Point | Result | Where |
|---|---|---|
| Account menu: API Keys | fixed now | `Header.tsx` |
| Account menu: Service Principals | fixed now | `Header.tsx` |
| Account menu: Billing (`offerBillingPortal`) | fixed now | `Header.tsx` |
| Menu: User Risk | fixed now | `Sidebar.tsx` |
| Menu: Cloud Backup | fixed now | `Sidebar.tsx` |
| Menu: AI for Office | fixed now | `Sidebar.tsx` |
| Menu: Event Logs | fixed now | `Sidebar.tsx` |
| Quick action "Run script" | fixed now | `CommandPalette.tsx` |
| Quick action "Alert rules" | fixed now | `CommandPalette.tsx` |
| Search: Quick Support | fixed now | `palettePages.ts` |
| Search: Import Tickets | fixed now | `palettePages.ts` |
| Search: Hyper-V with `backup:read` | fixed now | `palettePages.ts` |
| Search: AI Tasks and Scripts of a device | fixed now | `palettePages.ts` |
| Integrations: one table of conditions, entries, tabs, panels, Pax8 | fixed now | `INTEGRATION_GATES` in `palettePages.ts`, `IntegrationsPage.tsx` |
| Backup: link to `#profiles` | fixed now | `AttentionEntry.tsx` |
| [SB22] the sign shrinks beside a title that wraps | fixed now | `AttentionEntry.tsx` |
| Backup health: a 403 says "no access" | fixed now | `BackupHealthOverview.tsx` |
| Built-in package: link to Integrations | fixed now | `BuiltinPackageDetail.tsx` |
| Network checks: Convert and Retire | fixed now | `NetworkCheckConversionBanner.tsx` |
| **AI governance: the one-time password stays when Back changes the tab** | **left**: the list must take the password from the page, and `ApprovalHistoryFeed.tsx` is not in "Yours". The tested change is under "Lines for files of others" | |
| AI governance: the tabs say which one is chosen and stay in view | fixed now | `AiRiskDashboard.tsx`, with `OverflowTabs` |
| [WA19] "Recently visited": one entry for one page, never an address as its text | fixed now | `CommandPalette.tsx` |
| Documentation: shortcuts | fixed now | `filters-and-search.mdx` |
| Documentation: ticket import (two pages) | fixed now | `ticket-import.mdx`, `ticketing.mdx` |
| Documentation: suggestions | fixed now | `ml-insights.mdx` |
| Documentation: thumbs on a verdict | fixed now | `ai-agents.mdx` |
| Documentation: patches (two places) | fixed now | `patch-management.mdx` |
| Documentation index | built again | `docsIndex.json` |

## Deviations

1. Some points share one commit: the three of `Header.tsx`; User Risk, Cloud Backup and Event Logs; the two quick actions; the four of `palettePages.ts`. Each has its own test cases.
2. Commit 2f0ca14a37 has one red test (Cloud Backup is a hidden feature, so its case needed the preview switched on). 206a9f47b7 repairs it.
3. **Integrations, system scope:** the shared conditions hide partner pages from system scope, but the routes let it in and the page shows them today. The page therefore treats it as a partner, so nobody loses anything there. The search still hides them, as before.
4. **Integrations, a person of an organization:** Distributors, Accounting, UniFi, Backup and EDR are no longer in their list. A direct link still opens the text for partner accounts.
5. **Integrations, permissions not known yet:** nothing is listed and nothing refused, and the panel opens as it does today. So a panel can read before its refusal is known, for example right after signing in. Waiting instead would leave the page empty for good when the account cannot be read.
6. **Integrations, no token yet:** an entry that depends on the kind of account waits for the token, so nothing is listed and then taken away.
7. Stored permissions can be older than the role. Before Integrations refuses, it reads the account again once, as AI governance does.
8. The default page, and a link to a group such as `#security`, open the first entry that the person can open. The address is not changed.
9. Without `alerts:write` the button at the foot of the network check review says "Close", not "Cancel".
10. "Recently visited" no longer shows an address under an unnamed page. Typing a part of the address, such as a filter, still finds such a page.
11. No new words were needed, so no language file changed.

## Checks

- Web tests: 829 of 829 files passed, 15,665 tests and 1 todo. These are every test in the folders `layout`, `backup`, `integrations`, `software`, `monitors`, `ai-risk` and in `src/lib`, and the 227 web test files that read files from disk.
- `npx astro check` on the finished branch: 0 errors and 0 warnings in 7217 files. The change for the one-time password was checked the same way before, also without errors.
- `pnpm pre-pr`: 79 passed, 1 failed. `golangci-lint` failed because the header `pcap.h` is not installed where it ran; the branch changes no Go file.
- API: no route or service changed, so no contract or integration tests ran. For the documentation index, the 4 API test files that read it or the documentation: 64 of 65 tests passed. The failure is in `mcpGuidancePromptTools.test.ts`, which compares the tools with `ai-tools.mdx`; this branch changes neither, so it comes from the base.
- Nothing was looked at in a browser.

One reviewer read the difference, one round. Fixed from it: old stored permissions (deviation 7), the overview that opened for a person of an organization while the permissions were unknown, recent records found by an id that is not shown, and backup health rows that stayed after a later refusal. The rest is in the two lists below.

## Seen red first

- Account menu, menu, quick actions and search: 17 cases. One of them was red for the wrong reason (deviation 2).
- Backup, software, network checks: 7 cases.
- Integrations: 30 of 32 cases against the old page.
- Review fixes: 3 cases. The one for a later refusal of the backup health list was written together with its fix and **not** seen red.
- AI governance tabs: the changed tests were red only while the strip had no width in the test browser. The two new cases were run against the old strip: both red.
- "Recently visited": 4 cases. One-time password: 2 cases, against the code without the change below.

## To look at in a browser

1. Integrations as a partner user with only `catalog:read` and not all organizations: the page opens on TD SYNNEX EC Express, and the list has only the two TD SYNNEX entries.
2. The same person at `/integrations#pax8`: "Access denied", no request for Pax8, and the list still works.
3. Integrations as a person of an organization, without a hash: the page opens on PSA and the overview does not flash. `#distributors` shows the text for partner accounts.
4. Integrations on a phone at a refused link: the select names the refused entry, and the first entry can be chosen.
5. Reload Integrations as a full partner admin: how long the list is empty before the token arrives.
6. AI governance at `#denials`, 375 px wide, with `ai_sessions:read_all`: the chosen tab is in view. Arrow keys move through the tabs.
7. Backup overview at 375 px with a long storage name in "Attention Needed": the sign keeps its size.
8. Backup overview as a person with `organizations:read` but not `backup:read`: no link to the profiles, and the health list says "Access denied".
9. Search window after visits to Alerts with two different organizations: one "Alerts", no address.
10. Monitors with network checks to convert, as a person without `alerts:write`: only "Review", and in it only "Close".

## Decisions for the owner

1. **Quick Support for system scope.** The condition in the brief hides it in the search from system scope, but the route and the page let system scope with a partner in. Recommendation: let partner-only conditions pass system scope in `navGates.ts`, for the menu and the search alike. That also settles deviation 3.
2. **Unnamed records in "Recently visited".** Two organizations left before their names loaded both read "Organization". Recommendation: do not remember a record page until it has its name.

## Lines for files of others

**`apps/web/src/components/ai-risk/ApprovalHistoryFeed.tsx`, with `AiRiskDashboard.tsx` and a new test.** Tested with the whole folder (21 files, 193 tests, all passed) and with `astro check`. It applies to this branch with `git apply`:

```diff
diff --git a/apps/web/src/components/ai-risk/AiRiskDashboard.tempPassword.test.tsx b/apps/web/src/components/ai-risk/AiRiskDashboard.tempPassword.test.tsx
new file mode 100644
index 0000000000..6995c51feb
--- /dev/null
+++ b/apps/web/src/components/ai-risk/AiRiskDashboard.tempPassword.test.tsx
@@ -0,0 +1,63 @@
+/** The one-time password of a reset stays on the page when Back changes the tab. */
+import { act, fireEvent, render, screen } from '@testing-library/react';
+import { beforeEach, expect, it, vi } from 'vitest';
+
+const fetchWithAuth = vi.hoisted(() => vi.fn());
+const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: '*', action: '*' }] } }));
+vi.mock('../../stores/auth', () => ({
+  fetchWithAuth,
+  registerOrgIdProvider: vi.fn(),
+  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
+}));
+
+import AiRiskDashboard from './AiRiskDashboard';
+import { approvalEntryHref } from './approvalEntryLink';
+
+const PASSWORD = 'Tmp-Pass-1234!';
+const row = {
+  id: 'a', sessionId: 's1', toolName: 'm365_reset_password', status: 'completed', toolInput: {}, approvedBy: null, approvedAt: null,
+  durationMs: null, errorMessage: null, createdAt: new Date().toISOString(), completedAt: null, intentId: 'intent-a', tempPasswordState: 'available',
+};
+let giveSecret: () => void;
+const goTo = (hash: string) => act(async () => {
+  window.history.replaceState(window.history.state, '', `#${hash}`);
+  window.dispatchEvent(new HashChangeEvent('hashchange'));
+});
+
+beforeEach(() => {
+  const secret = new Promise<void>((resolve) => { giveSecret = resolve; });
+  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
+    if (url.endsWith('/reveal-secret')) {
+      await secret;
+      return { ok: true, status: 200, json: async () => ({ data: { temporaryPassword: PASSWORD } }) };
+    }
+    return { ok: true, status: 200, json: async () => ({ summary: { total: 1, byStatus: {}, byTool: [] }, timeSeries: [], executions: [row], data: [] }) };
+  });
+  window.location.hash = approvalEntryHref('intent-a').split('#')[1]!;
+});
+
+it('stays until Done while the tab changes, and is in no address', async () => {
+  render(<AiRiskDashboard />);
+  fireEvent.click(await screen.findByRole('button', { name: 'Reveal temporary password' }));
+  await act(async () => giveSecret());
+  expect(await screen.findByTestId('temp-password-value')).toHaveValue(PASSWORD);
+
+  await goTo('guardrails');
+  expect(screen.getByTestId('temp-password-value')).toHaveValue(PASSWORD);
+  expect(window.location.href).not.toContain(PASSWORD);
+  await goTo('approvals');
+  expect(await screen.findAllByTestId('temp-password-value')).toHaveLength(1);
+
+  fireEvent.click(screen.getByTestId('temp-password-done'));
+  expect(screen.queryByTestId('temp-password-value')).toBeNull();
+  expect(document.body.innerHTML).not.toContain(PASSWORD);
+});
+
+it('shows an answer that comes after the tab has changed', async () => {
+  render(<AiRiskDashboard />);
+  fireEvent.click(await screen.findByRole('button', { name: 'Reveal temporary password' }));
+  await goTo('guardrails');
+  await act(async () => giveSecret());
+  expect(await screen.findByTestId('temp-password-value')).toHaveValue(PASSWORD);
+  expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/reveal-secret'))).toHaveLength(1);
+});
diff --git a/apps/web/src/components/ai-risk/AiRiskDashboard.tsx b/apps/web/src/components/ai-risk/AiRiskDashboard.tsx
index 40457c824a..325da41a5c 100644
--- a/apps/web/src/components/ai-risk/AiRiskDashboard.tsx
+++ b/apps/web/src/components/ai-risk/AiRiskDashboard.tsx
@@ -24,6 +24,7 @@ import { ScriptProposalsPanel } from "./ScriptProposalsPanel";
 import type { ScriptProposalsMetrics } from "./ScriptProposalsPanel";
 import { ToolDiscoveryPanel } from "./ToolDiscoveryPanel";
 import { useConversations } from "./useConversations";
+import { useTempPasswordReveal } from "./TempPasswordWindow";
 import { parseHashGrammar } from "@/lib/hashParams";
 import { useHashState } from "@/lib/useHashState";
 import { formatTime } from "@/lib/dateTimeFormat";
@@ -323,6 +324,9 @@ export default function AiRiskDashboard() {
     TAB_IDS,
   );
 
+  // A password that is shown once: it stays when Back changes the tab.
+  const tempPassword = useTempPasswordReveal();
+
   const executionSource = (execution: Read<ToolExecData>, testId: string): TabSource => ({
     read: execution,
     errorTitle: t("aiRiskAiRiskDashboard.failedToLoadToolExecutions"),
@@ -537,6 +541,7 @@ export default function AiRiskDashboard() {
                 conversationOf={conversationOf}
                 linkedIntentId={wantedIntent.current}
                 onLinkedOpened={setOpenedIntentId}
+                tempPassword={tempPassword}
               />
             ),
           )}
@@ -579,6 +584,7 @@ export default function AiRiskDashboard() {
       {activeTab === "discovery" && <ToolDiscoveryPanel since={since} />}
       </div>
       {drawer}
+      {tempPassword.window}
     </div>
   );
 }
diff --git a/apps/web/src/components/ai-risk/ApprovalHistoryFeed.tsx b/apps/web/src/components/ai-risk/ApprovalHistoryFeed.tsx
index f4985625b0..904d2224d7 100644
--- a/apps/web/src/components/ai-risk/ApprovalHistoryFeed.tsx
+++ b/apps/web/src/components/ai-risk/ApprovalHistoryFeed.tsx
@@ -159,17 +159,19 @@ interface ApprovalHistoryFeedProps {
   /** The action request whose entry a link opens; null once it was. */
   linkedIntentId?: string | null;
   onLinkedOpened?: (intentId: string) => void;
+  /** Held by a page that outlives this list, which then draws the window. Absent: the list does both. */
+  tempPassword?: TempPasswordReveal;
 }
 /**
  * Actions that need approval, as the server chose them: tool calls
  * (`needsApproval=true`) and the action requests that none of them stands for.
  */
 export function ApprovalHistoryFeed(props: ApprovalHistoryFeedProps) {
-  const tempPassword = useTempPasswordReveal();
+  const own = useTempPasswordReveal();
   return (
     <>
-      <ApprovalList {...props} tempPassword={tempPassword} />
-      {tempPassword.window}
+      <ApprovalList {...props} tempPassword={props.tempPassword ?? own} />
+      {own.window}
     </>
   );
 }
```

**`apps/web/src/stores/recentsStore.ts`.** The store keeps ten addresses, so ten filters of one page push every other page out before the search window can join them. In `recordPage`, keep one unnamed page for each path:

```ts
const samePage = (p: RecentPage) => p.path === path
  || (!p.name && !name && p.path.split('?')[0] === path.split('?')[0]);
const next = [entry, ...pages.filter((p) => !samePage(p) && p.path !== insteadOf)].slice(0, MAX_RECENT_PAGES);
```

Not tested.

**`apps/web/src/components/integrations/ConnectionHealthPanel.tsx`, about 178.** "Fix" can lead to a panel that the same person is refused: UniFi problems are listed with `organizations:read`, the panel needs `billing:manage`. Show the link only when `INTEGRATION_GATES` lets its hash through.

**`apps/web/src/components/billing/quotes/QuoteActions.tsx`, about 1547 and 1557.** "Connect Stripe" leads to `/integrations#stripe`, which needs `billing:manage`. Ask `can('billing', 'manage')`, as `InvoiceDetail.tsx` does.

**`apps/docs/src/content/docs/features/ai-tools.mdx` or the tool texts.** `mcpGuidancePromptTools.test.ts` is red on the base: the page lacks the current settings text for sensitive data. Whoever changed that text has to update the page.

**`apps/docs/src/content/docs/features/integrations.mdx`.** A possible sentence: "The list shows the integrations that your role can open."

## Release note

The menu, the account menu, the search and the Integrations page now list only what your role can open. A link to an integration that you cannot open says so. The search window lists each recently visited page once, by its name. The tabs of AI governance work with the arrow keys and stay in view on a phone.

## Pull request text

**fix(web): the menu, the search and the integrations offer only what a person can open**

Some entries of the menu, the account menu, the search and the Integrations page led people to pages that their role cannot open. Each entry now asks for the permission that its API route asks for.

- The Integrations page and the search read one table, `INTEGRATION_GATES`. A link to an integration without the right for it shows "Access denied" and its panel does not load.
- Backup, built-in packages and network checks no longer offer links and buttons that the server would refuse. The backup health list says "Access denied" for a 403.
- The tabs of AI governance use the shared tab strip.
- "Recently visited" lists a page once, by its name.
- The documentation names the permissions behind importing tickets, suggestions, verdict feedback and patch approval.

Web and documentation only. No migration, no new setting.

Checked with the tests of the changed folders and every web test that reads the source (829 files), the type check and the lint of the web app. Not looked at in a browser yet.

Refs #14905

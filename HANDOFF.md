| # | Point | Result |
|---|---|---|
| 1 | Sending domains: controls lose the focus while a request runs | **fixed now** |
| 2 | Sending domains: after a failed read the page stops looking | **left: needs a file of others.** The reading loop (`settings/sendingDomains/useDomainPolling.ts`) is written and tested; the page that has to use it, `settings/PartnerSendingDomainTab.tsx`, is not in "Yours". Exact lines below. Until they are in, the page behaves as before and the loop is unused. |
| 3 | Approve and Deny of an agent run | **fixed now** |
| 4 | List of sites of another organization | **fixed now** |
| 5 | Microsoft 365 actions card | **fixed now**; the error was the other way round, see Deviations |
| 6 | Results are seen and not heard | **fixed now** |
| 7 | A failed Refresh of Snapshots says nothing | **fixed now** |
| 8 | A deleted backup profile takes the focus with it | **fixed now** for the last profile. With others left it was right already: `ObjectList` has the focus rule (a new test shows it) |
| 9 | Tool sources: full page load after saving | **fixed now** |
| 10 | Active source with a missing tool | **fixed now** |
| 11 | Welcome tour points at something that is not drawn | **fixed now** |
| 12 | Fleet: number of maintenance windows | **fixed now**, with the limits of the server's answer, see Decisions |

Branch: `fix/leftovers-focus-and-results`, made from `origin/fix/shared-parts-joined-36`. One commit for each point, and three more after the review (points 3, 6, 11).

## Deviations

1. **Point 1:** the panel of a domain also uses `useListFocus`, because "Try again" turns into "Check now" after the request and the button that had the focus is gone. A test message that is on its way makes its button `aria-disabled` instead of `disabled`; the existing test that asked for `disabled` was changed. Fields that are read-only for that moment have the muted background of such fields.
2. **Point 3:** Approve is `aria-disabled` also while the password or code is missing; pressing it then says what is missing. After a decided step has left the card, the focus goes to the card and deliberately not to Approve of the next step: a second Enter would decide that one unread.
3. **Point 5:** the brief says the card offers "Grant" although consent was given. In today's code it was the reverse: it offered to consent again although no consent was stored. The button now follows the stored consent.
4. **Point 6:** the file with the Save of SentinelOne is `integrations/SecurityIntegration.tsx`; there is no `SentinelOneIntegration.tsx`. Its Sync had `role="status"` already, but appearing together with the text; it was changed too. Beyond the results named, the empty Hyper-V page has the region as well (a discovery that finds nothing now says that it is done), and a first read that fails is an alert on both backup pages.
5. **Point 11:** besides the two places that look for a target: Next goes straight to the next drawn step; no card is drawn while the first target is looked for, and a press in that time does not end a tour nobody has seen; the card stays inside a narrow window (the last step points at the right edge of a phone).
6. **Point 12:** the page reads `GET /maintenance/active` in place of `GET /maintenance/windows`. A stored window is only ever `scheduled` or `cancelled`; `active` and `completed` exist only on its single dates. Several open dates of one window count once. The old test used a stored status that the server never sends; it was replaced.
7. No file of `apps/api` was changed, so no API, contract or integration tests were run.

## Checks

All on the finished branch, all green.

| Check | Result |
|---|---|
| Folders `settings`, `integrations` | 376 of 376 test files, 7022 tests |
| Folders `toolSources`, `onboarding`, `fleet`, `backup`, `ai` | 161 of 161 test files, 3899 tests |
| Every web test that reads the source from disk (found by `readFileSync`, `readdirSync`, `import.meta.glob`, `globSync`) | 220 of 220 test files, 5077 tests, 1 `todo` |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 527 hints |
| `pnpm pre-pr` | 78 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no file of the API was changed |
| Browser | not run: see the list below |

Some files are in two of the sets. One reviewer read the difference; the fixes of that one round are the last three commits. Not taken up from the review: the limits of the server's answer for point 12 and the SentinelOne toast (Decisions 1 and 2).

## Seen red first

| Point | Red | Reason seen |
|---|---|---|
| 1 | 11 of 111 | focus lost, no `aria-disabled`, held Enter sends again |
| 2 | 1 of 21 (page test without the change), later 1 of 22 (focus after a removed domain) | the page read 2 times, not 3; focus on the body. The loop's own test was written together with the loop and was not seen red by itself |
| 3 | 4 of 80; after the review 1 | buttons `disabled`; focus on the body after the step left |
| 4 | 3 of 30 | list of the organization before |
| 5 | 2 of 65 | wrong name of the button |
| 6 | 4 of 162; after the review 2 | no region before the text; no alert |
| 7 | 3 of 162 | no alert above the list |
| 8 | 1 | focus not on the heading after the last profile; the test for "next row" was green from the start |
| 9 | 1 | `navigateTo` not called |
| 10 | 1 | no link "Tool missing" |
| 11 | 4; after the review 3 | card without a target, wrong count, card outside the window |
| 12 | 1 | 0 or the wrong number of windows |

## To look at in a browser

1. Settings → sending domains, a partner with one pending and one failed domain: press "Check now", "Try again", "Remove", "Send test" and save a sender address with the keyboard only. The focus stays; fields look read-only for a moment, not broken.
2. The same page after the lines for point 2 are in: switch the API off for two minutes, then on. The notice comes, the page goes on by itself, and the notice goes.
3. Chat with an agent run that waits for two steps, one of them critical (password needed): Approve and Deny with the keyboard; afterwards the focus ring is around the card.
4. With a screen reader: Backup → Snapshots (set and release a legal hold; try without a reason), Backup → Hyper-V (one host: discovery with and without machines found), Integrations → Huntress and SentinelOne (Save and Sync, one good and one refused). Each result is read once. For SentinelOne the toast says a refused Save too, see Decisions.
5. Backup → Snapshots with snapshots shown: switch the API off, Refresh, then Retry with the API on again. The notice stands above the list, and no gap is left where the results will stand.
6. Backup → profiles with exactly one profile: delete it with the keyboard; focus on "Backup Profiles".
7. Settings → AI → Tool Sources, a source whose MCP server stopped offering an enabled tool: mark "Tool missing" beside "Active", in the table and on a phone. Create a source with the job queue off: the warning stays visible on the page of the new source.
8. Welcome tour (clear `breeze-onboarding-complete` in the local storage) at 360, 768 and 1280 px: every card inside the window, count right, also directly after signing in.
9. Fleet page with one organization and a window that is open now, one later today and one cancelled: the number is 1.

## Decisions for the owner

1. **Fleet number: what the server calls open.** `GET /maintenance/active` answers from stored dates. It therefore counts a window that was started by hand until someone ends it, and a window cancelled while it was open until its planned end. It does not know the eleventh and later dates of a repeating window (only ten are written), nor new times of an edited window, windows made by the AI tool (no dates are written) or windows of configuration policies. *Recommendation:* let the server work out "open now" from start, end and repetition. Until then the number is right for ordinary single windows, where it was always 0 before.
2. **SentinelOne: a refused Save is said twice** (toast and text beside the button). The brief asks for the region. *Recommendation:* keep the region and drop the toast there some day; Huntress does it so.
3. **Tour: a step that is drawn more than half a second after the card before it** is not counted, and the tour can end without it. *Recommendation:* leave it.

## Lines for files of others

### Point 2: `apps/web/src/components/settings/PartnerSendingDomainTab.tsx` and its test

Apply with `git apply` from the root of the repository. Checked here with the lines in: 8 files, 139 tests green. It also puts the focus rule on the page, because the panel of a removed domain goes together with its own. A lasting refusal (for example 403) is then asked again every 60 seconds while the tab is visible.

```diff
diff --git a/apps/web/src/components/settings/PartnerSendingDomainTab.test.tsx b/apps/web/src/components/settings/PartnerSendingDomainTab.test.tsx
index 9c17ac6c0f..9a74a2b226 100644
--- a/apps/web/src/components/settings/PartnerSendingDomainTab.test.tsx
+++ b/apps/web/src/components/settings/PartnerSendingDomainTab.test.tsx
@@ -198,6 +198,21 @@ describe('PartnerSendingDomainTab — mutations', () => {
     windowConfirm.mockRestore();
   });
 
+  it('a removed domain takes the focus with it: it stays on the page, not on its body', async () => {
+    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
+    api.removeSendingDomain.mockResolvedValue(undefined);
+    const user = userEvent.setup();
+    render(<PartnerSendingDomainTab />);
+    (await screen.findByTestId('sending-domain-d-1-remove')).focus();
+    await user.keyboard('{Enter}');
+    await screen.findByTestId('sending-domains-remove-confirm');
+    api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [] }) });
+    await user.click(screen.getByTestId('sending-domains-remove-confirm'));
+    await waitFor(() => expect(screen.queryByTestId('sending-domain-d-1-remove')).toBeNull());
+    await waitFor(() => expect(screen.queryByTestId('sending-domains-remove-confirm')).toBeNull());
+    await waitFor(() => expect(screen.getByTestId('partner-sending-domains-tab').contains(document.activeElement)).toBe(true));
+  });
+
   it('does not remove when the confirmation modal is cancelled', async () => {
     api.fetchSendingDomains.mockResolvedValue({ supported: true, data: payload({ domains: [domain()] }) });
     const user = userEvent.setup();
@@ -365,4 +380,20 @@ describe('PartnerSendingDomainTab — polling', () => {
     await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
     expect(api.fetchSendingDomains).toHaveBeenCalledTimes(2);
   });
+
+  it('after a failed read it goes on by itself, and the notice goes when a read succeeds', async () => {
+    vi.useFakeTimers({ shouldAdvanceTime: true });
+    const pending = { supported: true, data: payload({ domains: [domain({ status: 'pending' })] }) };
+    api.fetchSendingDomains.mockResolvedValueOnce(pending)
+      .mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom')).mockResolvedValue(pending);
+    render(<PartnerSendingDomainTab />);
+    await waitFor(() => expect(api.fetchSendingDomains).toHaveBeenCalledTimes(1));
+    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
+    expect(screen.getByTestId('sending-domains-stale')).toBeInTheDocument();
+    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
+    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(3);
+    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
+    expect(api.fetchSendingDomains).toHaveBeenCalledTimes(4);
+    expect(screen.queryByTestId('sending-domains-stale')).toBeNull();
+  });
 });
diff --git a/apps/web/src/components/settings/PartnerSendingDomainTab.tsx b/apps/web/src/components/settings/PartnerSendingDomainTab.tsx
index cda0db1140..60e596d64f 100644
--- a/apps/web/src/components/settings/PartnerSendingDomainTab.tsx
+++ b/apps/web/src/components/settings/PartnerSendingDomainTab.tsx
@@ -14,6 +14,7 @@ import { showToast } from '../shared/Toast';
 import { ConfirmDialog } from '../shared/ConfirmDialog';
 import ReadFailed from '../shared/ReadFailed';
 import { StateRegion } from '../shared/states/StateRegion';
+import { useListFocus } from '../shared/list/useListFocus';
 import {
   createSendingDomain,
   deleteSenderIdentity,
@@ -27,7 +28,8 @@ import AddDomainForm from './sendingDomains/AddDomainForm';
 import DomainStatusPanel from './sendingDomains/DomainStatusPanel';
 import SenderIdentitiesForm from './sendingDomains/SenderIdentitiesForm';
 import TestSendControl from './sendingDomains/TestSendControl';
-import { isTabVisible, isTrustLock, lockedCopySuffix, pollIntervalMs } from './sendingDomains/domainView';
+import { isTabVisible, isTrustLock, lockedCopySuffix } from './sendingDomains/domainView';
+import { useDomainPolling } from './sendingDomains/useDomainPolling';
 import '@/lib/i18n';
 import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
 
@@ -55,7 +57,9 @@ export default function PartnerSendingDomainTab() {
   const [data, setData] = useState<SendingDomainsListResponse | null>(null);
   const [unsupported, setUnsupported] = useState(false);
   const [loading, setLoading] = useState(true);
-  const [loadFailed, setLoadFailed] = useState(false);
+  /** Reads in a row that failed since the last one that came through. */
+  const [failures, setFailures] = useState(0);
+  const loadFailed = failures > 0;
   const [busy, setBusy] = useState(false);
   const [nowMs, setNowMs] = useState(() => Date.now());
   const [inbound, setInbound] = useState<InboundState>({ configured: false, address: null });
@@ -63,6 +67,9 @@ export default function PartnerSendingDomainTab() {
 
   // The answer of a reading counts only while no newer one was started.
   const readSeq = useRef(0);
+  // Here and not in the panel of a domain, which goes with the domain.
+  const focusRoot = useRef<HTMLDivElement>(null);
+  useListFocus(focusRoot, t('partnerSendingDomains.title'));
   const load = useCallback(async (showSpinner: boolean) => {
     const seq = ++readSeq.current;
     if (showSpinner) setLoading(true);
@@ -77,9 +84,9 @@ export default function PartnerSendingDomainTab() {
         setUnsupported(false);
         setData(result.data);
       }
-      setLoadFailed(false);
+      setFailures(0);
     } catch {
-      if (seq === readSeq.current) setLoadFailed(true);
+      if (seq === readSeq.current) setFailures((n) => n + 1);
     } finally {
       if (showSpinner) setLoading(false);
     }
@@ -99,36 +106,8 @@ export default function PartnerSendingDomainTab() {
       .catch(() => setInbound({ configured: false, address: null }));
   }, [load]);
 
-  // One timer per data version. `load` replaces `data`, which re-runs this
-  // effect and re-arms — so there is never more than one timer in flight.
-  useEffect(() => {
-    if (!data) return;
-    const interval = pollIntervalMs(data.domains);
-    if (interval === null) return;
-
-    let cancelled = false;
-    let timer: ReturnType<typeof setTimeout> | null = null;
-
-    const arm = () => {
-      if (cancelled || timer !== null) return;
-      timer = setTimeout(() => {
-        timer = null;
-        if (cancelled || document.visibilityState === 'hidden') return;
-        void load(false);
-      }, interval);
-    };
-    const onVisibility = () => {
-      if (document.visibilityState === 'visible') arm();
-    };
-
-    arm();
-    document.addEventListener('visibilitychange', onVisibility);
-    return () => {
-      cancelled = true;
-      if (timer !== null) clearTimeout(timer);
-      document.removeEventListener('visibilitychange', onVisibility);
-    };
-  }, [data, load]);
+  const readQuietly = useCallback(() => load(false), [load]);
+  useDomainPolling({ domains: data?.domains ?? null, failures, read: readQuietly });
 
   const maxDomains = data?.capability.maxDomains ?? 0;
 
@@ -230,7 +209,7 @@ export default function PartnerSendingDomainTab() {
   };
 
   return region(
-    <div className="max-w-3xl space-y-4" data-testid="partner-sending-domains-tab">
+    <div ref={focusRoot} className="max-w-3xl space-y-4" data-testid="partner-sending-domains-tab">
       {/* A reading after the first one failed: what was read before stays. */}
       {loadFailed && (
         <ReadFailed
```

### Documentation: `apps/docs/src/content/docs/features/tool-sources.mdx`, line 67

Replace "the source stays **Active**, its page names the tool" with "the source stays **Active** with the mark **Tool missing** in the list, its page names the tool".

## Release note

- Keyboard focus stays where you work in sending domains, approvals of agent runs and backup profiles.
- Results in Snapshots, Hyper-V, Huntress and SentinelOne are read aloud by screen readers, and a refresh of Snapshots that fails says so.
- The tool source list marks an active source whose tool is missing.
- The welcome tour shows only steps for what is on the screen.
- The fleet page counts the maintenance windows that are open now; the number was always 0.

## Pull request text

**fix(web): the focus stays where you work, and a result is read aloud**

Refs #14905

- Sending domains, and Approve and Deny of an agent run: a control that waits for its answer says `aria-disabled` and keeps the focus; a held Enter does not start the same thing again.
- A reading loop for sending domains that goes on after a failed read, with pauses of 15, 30 and then 60 seconds.
- The list of sites is never the one of the organization before.
- The Microsoft 365 actions card offers to consent again only when a consent is stored.
- Results of Snapshots, Hyper-V, Huntress and SentinelOne are put into a status region that was there before them. A failed refresh of Snapshots shows the shared notice with Retry above the list.
- After the last backup profile is deleted the focus goes to the heading.
- A new tool source opens its page without a full page load; an active source whose tool is missing has a mark in the list.
- The welcome tour uses only targets that are drawn, counts only those, and stays inside a narrow window.
- The fleet page counts the maintenance windows that are open now, from `GET /maintenance/active`.

Tests: new or extended tests for each item, seen red before the change. No migration, no new setting, no API change.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

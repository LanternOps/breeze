const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceWorkspace from './InvoiceWorkspace';
import { _resetShowMarginMemoryForTests } from './billingUi';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // usePermissions() reads grants off the store; grant the admin wildcard so the
  // Issue controls render and the full flow is exercised.
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
// Other workspace children read the org list off orgStore; stub it so the real
// module (which registers an org-id provider on the auth store at import time)
// is never pulled into this partially-mocked auth setup.
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: { id: string; name: string }[] }) => unknown) =>
    selector({ organizations: [] }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// The real button self-gates on the Wisp flag + grant (its own suite covers that).
vi.mock('@/components/wisp/WispTalkButton', () => ({
  default: ({ kind, id, orgId, label }: { kind: string; id: string; orgId: string | null; label: string }) => (
    <div data-testid="wisp-talk-button-mock" data-kind={kind} data-id={id} data-org={orgId ?? ''} data-label={label} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const line = {
  id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
};

function invoice(over: Record<string, unknown>) {
  return {
    invoice: {
      id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
      currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null, subtotal: '100.00', taxRate: null,
      taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00', billToName: 'Acme',
      notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z', ...over,
    },
    lines: [line],
    stripeConnected: false,
  };
}

// #3277 — this file ran on a raised Testing Library `asyncUtilTimeout` (5000ms,
// added by #3284) inside a raised per-test ceiling (15000ms, added by #3956).
// Both were removed here, because the diagnosis they were built on was wrong. The
// same limits are now the default of all web tests (src/__tests__/setup.ts), for
// tests that are slow and not, as this one was, waiting for something that never comes.
//
// The theory was that the queued-Issue tests assert the end of a multi-hop
// propagation chain (PATCH settles → editor reports → workspace clears
// `savePending` → header un-gates → queued Issue fires) and that under CI load
// the chain simply outran the 1000ms default. It does not. The chain never
// STARTED: a deferred prop-sync `useEffect` in InvoiceEditor flushed after the
// `fireEvent.change` it never saw, restored the pre-edit notes value and cleared
// `notesDirty`, so the following blur short-circuited and dispatched no PATCH at
// all. `savePending` never went true, so `invoice-issue-saving-hint` could never
// render — no timeout is large enough for a condition that never becomes true,
// which is why enlarging the budget twice — #3284 raised the `waitFor` timeout,
// #3956 added the per-test ceiling above it — never held, and the flake came
// back as #3980 and #4033.
//
// With the race removed at source the hint is present SYNCHRONOUSLY inside the
// blur's own act() flush, for a reason you can check by reading the code rather
// than trusting this comment: `runScoped` marks the key pending BEFORE it awaits
// the request, and `fetchWithAuth` is a bare `vi.fn()` here, so nothing suspends
// before the commit. (That is also what a 200-iteration loaded-CPU harness
// measured while the fix was being developed; the counts are recorded in PR
// #4294 rather than asserted here, since the harness was not committed.)
// The wait budget is therefore not merely sufficient, it is unused.
describe('InvoiceWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom measures every width as 0, and the tab strip would fold its tabs away.
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
    // The margin preference persists to localStorage plus an in-memory mirror
    // that survives storage clears — reset both to isolate every test from its
    // neighbours' toggles.
    localStorage.clear();
    _resetShowMarginMemoryForTests();
    // jsdom's `window` persists across tests in this file — reset the hash so
    // one test's tab/devices state can't leak into the next's default-tab
    // assertions.
    window.location.hash = '';
  });

  it.each(['draft', 'sent'])('says which contract and quote a %s invoice came from, with links', async (status) => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/invoices/inv-1') {
        return json({ data: { ...invoice({ status, invoiceNumber: status === 'draft' ? null : 'INV-1' }), source: { contracts: [{ id: 'c-1', name: 'Managed IT' }], quote: { id: 'q-1', quoteNumber: 'Q-0007' } } } });
      }
      return json({ data: [] });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    const source = await screen.findByTestId('invoice-workspace-source');
    expect(within(source).getByRole('link', { name: 'From contract Managed IT' })).toHaveAttribute('href', '/contracts/c-1');
    expect(within(source).getByRole('link', { name: 'From quote Q-0007' })).toHaveAttribute('href', '/billing/quotes/q-1');
    // A long contract name is cut on a phone instead of widening the page.
    expect(source).toHaveClass('min-w-0', 'max-w-full');
  });

  it('says nothing of a source for an invoice that has none', async () => {
    fetchMock.mockImplementation(async (input: string) => json({ data: input === '/invoices/inv-1' ? { ...invoice({}), source: { contracts: [], quote: null } } : [] }));
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-workspace-title');
    expect(screen.queryByTestId('invoice-workspace-source')).not.toBeInTheDocument();
  });

  it('renders a draft as the editor with a "Draft invoice" header', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-workspace-title')).toHaveTextContent('Draft invoice'));
    expect(screen.getByTestId('invoice-editor')).toBeInTheDocument();
    expect(setPageContext).toHaveBeenCalledWith(expect.objectContaining({ type: 'record', kind: 'invoice', id: 'inv-1', orgId: 'org-1', label: 'Draft invoice' }));
  });

  it('mounts the Talk-to-Wisp button in the header with the loaded invoice and its org (W08 Task 10)', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-editor')).toBeInTheDocument());
    const button = await screen.findByTestId('wisp-talk-button-mock');
    expect(button).toHaveAttribute('data-label', 'Draft invoice');
    expect(button).toHaveAttribute('data-kind', 'invoice');
    expect(button).toHaveAttribute('data-id', 'inv-1');
    expect(button).toHaveAttribute('data-org', 'org-1');
  });

  it('surfaces an error card when the invoice fails to load', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/invoices/inv-1') return json(null, false, 500);
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-workspace-error')).toBeInTheDocument());
  });

  it('renders AccessDenied (not a load error) when the invoice GET is 403', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/invoices/inv-1') return json({ error: 'forbidden' }, false, 403);
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    expect(await screen.findByTestId('invoice-workspace-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-workspace-error')).not.toBeInTheDocument();
  });

  // #1418: issuing a draft must flip the header from "Draft invoice" to the
  // assigned invoice number in place — no manual reload. The editor refetches
  // via onChanged() after the mutation; this guards that wiring end-to-end.
  it('updates the header from "Draft invoice" to the invoice number after Issue, without a reload', async () => {
    let issued = false;
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') {
        issued = true;
        return json({ data: { id: 'inv-1', status: 'sent', invoiceNumber: 'INV-2026-0002' } });
      }
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input === '/invoices/inv-1') {
        return json({ data: issued
          ? invoice({ status: 'sent', invoiceNumber: 'INV-2026-0002', sentAt: '2026-06-17T00:00:00Z', issueDate: '2026-06-17', dueDate: '2026-07-17' })
          : invoice({}) });
      }
      return json({ data: {} });
    });

    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-workspace-title')).toHaveTextContent('Draft invoice'));

    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));

    await waitFor(() => expect(screen.getByTestId('invoice-workspace-title')).toHaveTextContent('INV-2026-0002'));
    // The draft editor is gone once issued — the read-only detail takes over.
    expect(screen.queryByTestId('invoice-editor')).not.toBeInTheDocument();
  });

  it('says whose an issued invoice is, in the name it was billed to, with a link to the organization', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog') || input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({ status: 'sent', invoiceNumber: 'INV-1', orgId: 'org-1', billToName: 'Acme Corp' }) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    const link = within(await screen.findByTestId('invoice-workspace-customer')).getByRole('link', { name: 'Acme Corp' });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
  });

  it('a draft names its customer in the editor, not a second time above it', async () => {
    fetchMock.mockImplementation(async (input: string) =>
      json({ data: input === '/invoices/inv-1' ? invoice({ status: 'draft', orgId: 'org-1', billToName: 'Acme Corp' }) : [] }));
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-editor');
    expect(screen.queryByTestId('invoice-workspace-customer')).toBeNull();
  });

  it('keeps the draft editor MOUNTED (hidden, not unmounted) while another tab is active', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-editor')).toBeInTheDocument());

    // Half-typed editor state (an add-line name) that unmounting would discard.
    fireEvent.click(screen.getByTestId('invoice-add-mode-manual'));
    fireEvent.change(screen.getByTestId('invoice-manual-name'), { target: { value: 'Half-typed line' } });

    fireEvent.click(screen.getByTestId('invoice-tab-preview'));
    // The editor is still in the DOM (hidden via CSS), so its local state — and
    // the savePending gate — survive a "just checking the preview" round-trip.
    expect(screen.getByTestId('invoice-editor')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('invoice-tab-editor'));
    expect(screen.getByTestId('invoice-manual-name')).toHaveValue('Half-typed line');
  });

  it('offers the cost/margin toggle in the pinned header on the Editor tab, gating the margin panel', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-editor')).toBeInTheDocument());

    // Default is "no margin on screen": panel hidden, header toggle available.
    expect(screen.queryByTestId('invoice-margin')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('invoice-editor-toggle-internal'));
    expect(screen.getByTestId('invoice-margin')).toBeInTheDocument();
    // Persists under the billing-wide key shared with the quote surfaces.
    expect(localStorage.getItem('breeze:quote-editor-show-margin')).toBe('1');

    fireEvent.click(screen.getByTestId('invoice-editor-toggle-internal'));
    expect(screen.queryByTestId('invoice-margin')).not.toBeInTheDocument();
  });

  // End-to-end quiescence wiring: the editor's dirty state must reach the
  // header's Issue gate THROUGH the workspace (savePending / onPendingEditsChange
  // / the queue). Both endpoints are unit-tested; this pins the plumbing —
  // deleting any of the threaded props should fail here.
  it('holds a header Issue click while the editor is dirty, then fires it when the save settles', async () => {
    let resolvePatch!: (v: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => { resolvePatch = resolve; });
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1' && opts?.method === 'PATCH') return patchPromise;
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') return json({ data: { id: 'inv-1', status: 'sent' } });
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-editor')).toBeInTheDocument());

    // Edit + blur → the PATCH is genuinely in flight → the header shows the
    // saving hint. (Typing alone is not "saving": nothing has been sent yet.)
    fireEvent.change(screen.getByTestId('invoice-notes'), { target: { value: 'Edited' } });
    fireEvent.blur(screen.getByTestId('invoice-notes'));
    // Assert the two PRECONDITIONS the rest of this test rests on, before the
    // wait that depends on them (#3277). Both are synchronous, so a regression
    // reports "the edit was discarded" or "no PATCH was sent" by name and
    // instantly, instead of exhausting a `waitFor` on a hint that could never
    // have rendered — which is the failure mode that took five issues to read.
    expect(screen.getByTestId('invoice-notes')).toHaveValue('Edited');
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'PATCH')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('invoice-issue-saving-hint')).toBeInTheDocument());

    // Clicking Issue queues (nothing fires while the save is pending)…
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/issue'))).toBe(false);

    // …the save lands → quiescence → the queued Issue asks, and fires on yes.
    resolvePatch(json({ data: {} }));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/issue') && (c[1] as RequestInit)?.method === 'POST')).toBe(true),
    );
  });

  it('does NOT fire a queued Issue when the pending save fails — the whole point of the failure nonce', async () => {
    // Both halves of this are unit-tested in isolation and never meet there:
    // the editor proves it reports a failure, InvoiceActions proves it cancels
    // on one. This is the wiring. Deleting `saveFailureNonce` from the
    // InvoiceActions element below must fail HERE, or the prop is unguarded.
    let rejectPatch!: (v: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => { rejectPatch = resolve; });
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1' && opts?.method === 'PATCH') return patchPromise;
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') return json({ data: { id: 'inv-1', status: 'sent' } });
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    render(<InvoiceWorkspace id="inv-1" />);
    await waitFor(() => expect(screen.getByTestId('invoice-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('invoice-notes'), { target: { value: 'Edited' } });
    fireEvent.blur(screen.getByTestId('invoice-notes'));
    // Same two preconditions as the sibling case above — see #3277.
    expect(screen.getByTestId('invoice-notes')).toHaveValue('Edited');
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'PATCH')).toBe(true);
    await waitFor(() => expect(screen.getByTestId('invoice-issue-saving-hint')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('invoice-issue'));

    // The save FAILS. The in-flight key clears, so the editor now looks quiet —
    // firing the queue here would number the invoice without the edit.
    rejectPatch(json({ error: 'boom' }, false, 500));

    await waitFor(() => expect(screen.getByTestId('invoice-issue-unsaved-hint')).toBeInTheDocument());
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/issue') && (c[1] as RequestInit)?.method === 'POST')).toBe(false);
  });

  // Regression: InvoiceLineDevices composes its open-state into the hash as an
  // `&`-joined `devices=` segment alongside whatever tab segment is already
  // there (`#detail&devices=line-1`) — it never replaces the whole hash. The
  // old `readTab` exact-matched the ENTIRE hash against a tab value, so a
  // composed hash matched nothing and fell through to the draft default
  // (`editor`), snapping a draft invoice back to the Editor tab and hiding the
  // device appendix the click was meant to open. `readTab` must parse only the
  // first `&`-segment as the tab.
  it('honors a composed #detail&devices=… hash on a draft invoice instead of snapping back to Editor', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input.startsWith('/invoices/inv-1/lines/line-1/devices')) {
        return json({ data: { recorded: true, total: 0, devices: [], nextCursor: null } });
      }
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    window.location.hash = '#detail&devices=line-1';
    render(<InvoiceWorkspace id="inv-1" />);

    await waitFor(() => expect(screen.getByTestId('invoice-tab-detail')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByTestId('invoice-tab-editor')).toHaveAttribute('aria-selected', 'false');
  });

  // Regression: InvoiceLineDevices' writeOpenIds composes its `devices=<ids>`
  // segment onto whatever hash already exists — it does NOT require a tab
  // segment to be present first. On an issued invoice opened at the default
  // tab the hash starts empty, so opening a device appendix produces
  // `#devices=line-1` with NO tab segment at all. A position-aware readTab
  // (treating the first `&`-segment as the tab) misreads `devices=line-1` as
  // the tab, fails the TAB_LABELS match, and falls back to the default —
  // which happens to still be Detail here, so the read side doesn't expose
  // the bug. The write side does: a position-aware selectTab drops whatever
  // it thinks is the "tab" segment when writing a new one, so clicking
  // another tab discarded the devices= segment entirely, closing the
  // appendix. readTab/selectTab must be segment-AWARE (match by value, not
  // position) so a tab-less devices= hash survives a tab switch.
  it('preserves a lone #devices=… hash (no tab segment) across a tab switch on an issued invoice', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input.startsWith('/invoices/inv-1/lines/line-1/devices')) {
        return json({ data: { recorded: true, total: 0, devices: [], nextCursor: null } });
      }
      if (input === '/invoices/inv-1') return json({ data: invoice({ status: 'sent', invoiceNumber: 'INV-0001', sentAt: '2026-06-02T00:00:00Z' }) });
      return json({ data: {} });
    });
    window.location.hash = '#devices=line-1';
    render(<InvoiceWorkspace id="inv-1" />);

    await waitFor(() => expect(screen.getByTestId('invoice-tab-detail')).toHaveAttribute('aria-selected', 'true'));

    fireEvent.click(screen.getByTestId('invoice-tab-preview'));

    await waitFor(() => expect(screen.getByTestId('invoice-tab-preview')).toHaveAttribute('aria-selected', 'true'));
    expect(window.location.hash).toContain('devices=line-1');
  });

  // Regression companion to the above: when a tab segment IS present,
  // selecting a different tab must swap only that segment and leave the
  // devices= segment untouched, regardless of which side of the `&` the tab
  // was on originally.
  it('rewrites only the tab segment of a composed #detail&devices=… hash when switching tabs', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/catalog')) return json({ data: [] });
      if (input === '/invoices/inv-1/payments') return json({ data: [] });
      if (input.startsWith('/invoices/inv-1/lines/line-1/devices')) {
        return json({ data: { recorded: true, total: 0, devices: [], nextCursor: null } });
      }
      if (input === '/invoices/inv-1') return json({ data: invoice({}) });
      return json({ data: {} });
    });
    window.location.hash = '#detail&devices=line-1';
    render(<InvoiceWorkspace id="inv-1" />);

    await waitFor(() => expect(screen.getByTestId('invoice-tab-detail')).toHaveAttribute('aria-selected', 'true'));

    fireEvent.click(screen.getByTestId('invoice-tab-editor'));

    await waitFor(() => expect(screen.getByTestId('invoice-tab-editor')).toHaveAttribute('aria-selected', 'true'));
    expect(window.location.hash).toBe('#editor&devices=line-1');
  });
});

it('renders the real invoice autopay panel only for an enabled projection',async()=>{
 window.location.hash='';
 const detail={...invoice({status:'sent',invoiceNumber:'INV-1'}),autopay:{state:'scheduled',reason:null,collectOn:'2026-10-15',noticeSentAt:null,excluded:false,canExclude:true,canChargeNow:false,processing:false,unapplied:false}};
 fetchMock.mockImplementation(async(input:string)=>json({data:input==='/invoices/inv-1'?detail:[]}));
 render(<InvoiceWorkspace id="inv-1"/>);expect(await screen.findByTestId('autopay-invoice-panel')).toBeInTheDocument();expect(screen.getByTestId('autopay-invoice-excluded')).toBeInTheDocument();
});

it('hides autopay controls on the real workspace when rollout is disabled and no money needs attention',async()=>{
 window.location.hash='';
 fetchMock.mockImplementation(async(input:string)=>json({data:input==='/invoices/inv-1'?{...invoice({status:'sent',invoiceNumber:'INV-1'}),autopay:null}:[]}));
 render(<InvoiceWorkspace id="inv-1"/>);
 await screen.findByTestId('invoice-detail');
 expect(screen.queryByTestId('autopay-invoice-panel')).toBeNull();
 expect(screen.queryByTestId('autopay-invoice-excluded')).toBeNull();
});

it('keeps unresolved-money attention visible with enrollment disabled, until resolution',async()=>{
  let count=1;
  fetchMock.mockImplementation(async(input:string)=>{
    if(input==='/billing/autopay')return json({error:'autopay_not_enabled'},false,404);
    if(input==='/invoices/inv-1')return json({data:{...invoice({status:'sent',invoiceNumber:'INV-1'}),autopay:null,unappliedCount:count}});
    if(input==='/invoices/inv-1/payments')return json({data:[]});
    return json({data:[]});
  });
  const first=render(<InvoiceWorkspace id="inv-1"/>);
  expect(await screen.findByTestId('autopay-unapplied-banner')).toBeVisible();
  fireEvent.click(screen.getByTestId('invoice-tab-preview'));
  expect(screen.getByTestId('autopay-unapplied-banner')).toBeVisible();
  expect(fetchMock.mock.calls.some(([path])=>path==='/billing/autopay')).toBe(false);
  first.unmount();count=0;render(<InvoiceWorkspace id="inv-1"/>);
  await screen.findByTestId('invoice-workspace-title');
  expect(screen.queryByTestId('autopay-unapplied-banner')).not.toBeInTheDocument();
});
it('Charge now conflict surfaces an error without a successful workspace refresh',async()=>{
 window.location.hash='';
 const {showToast}=await import('../shared/Toast');vi.mocked(showToast).mockClear();
 const detail={...invoice({status:'sent',invoiceNumber:'INV-1'}),autopay:{state:'scheduled',reason:null,collectOn:'2099-01-01',noticeSentAt:'2020-01-01',excluded:false,canExclude:true,canChargeNow:true,chargePreview:{amount:'10.00',currency:'USD',methodLabel:'Visa ••4242'},processing:false,unapplied:false}};
 fetchMock.mockImplementation(async(input:string,init?:RequestInit)=>{
  if(input==='/invoices/inv-1/autopay/charge-now')return json({error:'notice_lead',code:'notice_lead'},false,409);
  return json({data:input==='/invoices/inv-1'?detail:[]});
 });
 render(<InvoiceWorkspace id="inv-1"/>);fireEvent.click(await screen.findByTestId('autopay-charge-now'));
 fireEvent.click(screen.getByTestId('autopay-charge-confirm'));
 await waitFor(()=>expect(showToast).toHaveBeenCalledWith(expect.objectContaining({type:'error'})));
 expect(fetchMock).toHaveBeenCalledWith('/invoices/inv-1/autopay/charge-now',{method:'POST'});
 expect(fetchMock.mock.calls.filter(([path])=>path==='/invoices/inv-1')).toHaveLength(1);
 expect(vi.mocked(showToast).mock.calls.some(([toast])=>toast.type==='success')).toBe(false);
});

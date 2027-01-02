import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteEditor from './QuoteEditor';
import { QuoteHeaderMeta } from './QuoteHeaderMeta';
import type { QuoteDetail as QuoteDetailData } from './quoteTypes';
import { fetchWithAuth } from '../../../stores/auth';
import { listCatalog } from '../../../lib/api/catalog';
import { addCatalogLine } from '../../../lib/api/quotes';

vi.mock('../../../stores/auth', () => ({
  // orgStore (imported by QuoteEditor for the customer select) registers an
  // org-id provider against the auth store at module scope.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

vi.mock('../../../lib/api/catalog', async (orig) => ({
  ...(await orig<typeof import('../../../lib/api/catalog')>()),
  listCatalog: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response,
  ),
  createCatalogItem: vi.fn(),
}));

vi.mock('../../../lib/api/quotes', () => ({
  addBlock: vi.fn(),
  deleteBlock: vi.fn(),
  addManualLine: vi.fn(),
  addCatalogLine: vi.fn(),
  removeLine: vi.fn(),
  moveLine: vi.fn(),
  uploadQuoteImage: vi.fn(),
  quoteImageUrl: vi.fn().mockReturnValue('/quotes/q-1/images/img-1'),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

/**
 * Records a probed element's committed DOM value. Layout effects run
 * synchronously in the mutation phase of the very commit that produced the
 * DOM, so this reads what the field actually showed at that commit without
 * depending on when React's scheduler gets around to passive effects — the
 * same technique used to pin down #4659 (AiBudgetThresholdsInput). It only
 * appends when THIS probe re-renders (a sibling of the field under test), so
 * an unconditional passive `useEffect` prop-sync — which re-seeds one commit
 * AFTER the render that already delivered the new prop — shows up as the
 * probe's commit still holding the STALE value; the render-phase reseed this
 * fix uses shows the new value already, in that same commit.
 */
function CommitProbe({ testId, seen }: { testId: string; seen: string[] }) {
  useLayoutEffect(() => {
    const el = document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) throw new Error(`CommitProbe: no element matching [data-testid="${testId}"]`);
    seen.push(el.value);
  });
  return null;
}

function draftDetail(extra: Partial<QuoteDetailData['quote']> = {}): QuoteDetailData {
  return {
    quote: {
      id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
      currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '0.00', taxRate: null,
      taxTotal: '0.00', total: '0.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00',
      annualRecurringTotal: '0.00', billToName: null, introNotes: null, terms: null,
      termsAndConditions: null, sellerSnapshot: null,
      acceptedAt: null, declinedAt: null, convertedAt: null, convertedInvoiceId: null,
      sentAt: null, viewedAt: null, createdBy: null,
      createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
      ...extra,
    },
    blocks: [],
    lines: [],
  };
}

describe('QuoteEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async () => json({ data: {} }));
  });

  it('editing the T&C textarea and blurring issues PATCH /quotes/:id with { termsAndConditions }', async () => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/quotes/q-1' && opts?.method === 'PATCH') return json({ data: {} });
      return json({ data: {} });
    });
    render(<QuoteEditor detail={draftDetail()} onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    const textarea = screen.getByTestId('quote-terms');
    fireEvent.change(textarea, { target: { value: 'Net 30' } });
    fireEvent.blur(textarea);

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        (c) => c[0] === '/quotes/q-1' && (c[1] as RequestInit)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse((patchCall![1] as RequestInit).body as string)).toMatchObject({
        termsAndConditions: 'Net 30',
      });
    });
    // Per-field blur-saves are confirmed by the dirty-ring clearing (sighted) plus
    // the SrSaved live region (screen readers) — NOT a toast. Toasts are reserved
    // for action-level events; firing one per keystroke-blur was a storm that also
    // double-announced alongside the live region.
    await waitFor(() => expect(screen.getByTestId('quote-terms-saved')).toHaveTextContent('Saved'));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Saved' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Terms saved' }));
  });

  describe('footer line (quotes.terms, #6648)', () => {
    const withInherited = (extra: Partial<QuoteDetailData['quote']> = {}): QuoteDetailData => ({
      ...draftDetail(extra),
      branding: {
        partnerName: 'Acme', logoUrl: null, primaryColor: null, footer: 'Partner footer line',
        currencyCode: 'USD', seller: null,
        inheritedFooter: { text: 'Partner footer line', source: 'partner' },
      },
    });
    const patchBody = () => {
      const call = fetchMock.mock.calls.find((c) => c[0] === '/quotes/q-1' && (c[1] as RequestInit)?.method === 'PATCH');
      return call ? JSON.parse((call[1] as RequestInit).body as string) : null;
    };

    it('shows the inherited footer and its source when blank', async () => {
      render(<QuoteEditor detail={withInherited()} onChanged={vi.fn()} />);
      const input = screen.getByTestId('quote-footer') as HTMLInputElement;
      expect(input.value).toBe('');
      expect(screen.getByTestId('quote-footer-inherited')).toHaveTextContent('Partner footer line');
      expect(screen.getByTestId('quote-footer-inherited')).toHaveTextContent('Using the partner document footer from Billing settings');
    });

    it('labels the org footer source (#7510), and says so when no default footer exists', async () => {
      const brand: QuoteDetailData = { ...withInherited(), branding: { ...withInherited().branding!, inheritedFooter: { text: 'Footer X', source: 'brand' } } };
      const view = render(<QuoteEditor detail={brand} onChanged={vi.fn()} />);
      expect(screen.getByTestId('quote-footer-inherited')).toHaveTextContent("Using this organization's footer text from its Portal settings");
      view.unmount();
      const none: QuoteDetailData = { ...withInherited(), branding: { ...withInherited().branding!, inheritedFooter: null } };
      render(<QuoteEditor detail={none} onChanged={vi.fn()} />);
      expect(screen.getByTestId('quote-footer-inherited')).toHaveTextContent('No default footer is set');
    });

    it('hides the inherited hint once an override is typed, and reseeds from a refetch', async () => {
      const view = render(<QuoteEditor detail={withInherited()} onChanged={vi.fn()} />);
      fireEvent.change(screen.getByTestId('quote-footer'), { target: { value: 'Mine' } });
      expect(screen.getByTestId('quote-footer-inherited')).toBeEmptyDOMElement();
      view.rerender(<QuoteEditor detail={withInherited({ terms: 'From server' })} onChanged={vi.fn()} />);
      expect((screen.getByTestId('quote-footer') as HTMLInputElement).value).toBe('From server');
    });

    it('a failed save keeps the draft and toasts', async () => {
      fetchMock.mockImplementation(async () => json({ error: 'boom' }, false, 500));
      render(<QuoteEditor detail={withInherited()} onChanged={vi.fn()} />);
      const input = screen.getByTestId('quote-footer') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Draft' } });
      fireEvent.blur(input);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(input.value).toBe('Draft');
    });

    it('pre-fills an existing override, distinct from Terms & Conditions', async () => {
      render(<QuoteEditor detail={withInherited({ terms: 'Valid until 1 Oct', termsAndConditions: 'Net 30' })} onChanged={vi.fn()} />);
      expect((screen.getByTestId('quote-footer') as HTMLInputElement).value).toBe('Valid until 1 Oct');
      expect((screen.getByTestId('quote-terms') as HTMLTextAreaElement).value).toBe('Net 30');
    });

    it('blur PATCHes { terms } only, via runAction', async () => {
      render(<QuoteEditor detail={withInherited()} onChanged={vi.fn()} />);
      const input = screen.getByTestId('quote-footer');
      fireEvent.change(input, { target: { value: 'Valid until 1 Oct' } });
      fireEvent.blur(input);
      await waitFor(() => expect(patchBody()).toEqual({ terms: 'Valid until 1 Oct' }));
      await waitFor(() => expect(screen.getByTestId('quote-footer-saved')).toHaveTextContent('Saved'));
    });

    it('clearing an override sends terms: null so the footer inherits again', async () => {
      render(<QuoteEditor detail={withInherited({ terms: 'Old' })} onChanged={vi.fn()} />);
      const input = screen.getByTestId('quote-footer');
      fireEvent.change(input, { target: { value: '   ' } });
      fireEvent.blur(input);
      await waitFor(() => expect(patchBody()).toEqual({ terms: null }));
    });

    it('caps the input at 160 chars and warns that it prints on every page', async () => {
      render(<QuoteEditor detail={withInherited()} onChanged={vi.fn()} />);
      expect(screen.getByTestId('quote-footer')).toHaveAttribute('maxlength', '160');
      expect(screen.getByTestId('quote-footer-helper')).toHaveTextContent(/every page/i);
    });
  });

  it('editing the title and blurring issues PATCH /quotes/:id with { title }', async () => {
    // The editable title moved to the workspace header (QuoteHeaderMeta).
    render(<QuoteHeaderMeta detail={draftDetail()} onChanged={vi.fn()} />);

    const input = screen.getByTestId('quote-title');
    fireEvent.change(input, { target: { value: 'Office network refresh' } });
    fireEvent.blur(input);

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        (c) => c[0] === '/quotes/q-1' && (c[1] as RequestInit)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse((patchCall![1] as RequestInit).body as string)).toMatchObject({
        title: 'Office network refresh',
      });
    });
    await waitFor(() => expect(screen.getByTestId('quote-title-saved')).toHaveTextContent('Saved'));
  });

  it('debounces the screen-reader totals announcement to settle-time while visible figures stay live', async () => {
    vi.useFakeTimers();
    try {
      // Committed 10% rate: the rate itself is read-only in the editor, so the
      // optimism trigger below is a line-qty edit computed against it.
      const detail = draftDetail({ taxRate: '0.1' });
      detail.blocks = [
        { id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' },
      ];
      detail.lines = [
        {
          id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId: 'org-1', sourceType: 'manual', catalogItemId: null,
          parentLineId: null, name: 'Widget', description: null, quantity: '1', unitPrice: '100.00', unitCost: null,
          sku: null, partNumber: null, taxable: true, customerVisible: true, lineTotal: '100.00', recurrence: 'one_time',
          termMonths: null, billingFrequency: null, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z',
        },
      ];
      render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
      // Flush the mount-time catalog/distributor status fetches so their state
      // updates don't dangle into the assertions below.
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      const sr = screen.getByTestId('quote-totals-sr');
      // Right after mount the announcement is still empty (debounced), so a screen
      // reader isn't handed the sentence before the totals settle.
      expect(sr.textContent).toBe('');

      // The mount-time sentence is deliberately never announced — an SR user
      // who hasn't edited anything shouldn't be handed the initial totals.
      act(() => { vi.advanceTimersByTime(800); });
      expect(sr.textContent).toBe('');

      // Editing a line qty recomputes the VISIBLE figures immediately (2 × $100
      // taxable at the committed 10% rate → $220 due)…
      fireEvent.change(screen.getByTestId('quote-line-qty-l-1'), { target: { value: '2' } });
      expect(screen.getByTestId('quote-total-due-on-acceptance')).toHaveTextContent('$220.00');
      // …but the SR announcement stays silent until the edit settles.
      expect(sr.textContent).toBe('');

      // Before the settle window closes, still silent.
      act(() => { vi.advanceTimersByTime(700); });
      expect(sr.textContent).toBe('');

      // Once the window closes, the announcement catches up to the settled totals.
      act(() => { vi.advanceTimersByTime(100); });
      expect(sr).toHaveTextContent('tax $20.00');
      expect(sr).toHaveTextContent('due on acceptance $220.00');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the T&C textarea pre-filled with existing termsAndConditions', async () => {
    render(<QuoteEditor detail={draftDetail({ termsAndConditions: 'Payment due in 30 days' })} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    const textarea = screen.getByTestId('quote-terms') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Payment due in 30 days');
  });

  // #4807 (mirrors #4659/#4033): `terms` used to re-seed from
  // `quote.termsAndConditions` in a `useEffect`, i.e. in a commit AFTER the
  // one that delivered the new prop. Because a passive effect is deferred, a
  // keystroke landing in that window was silently reverted by the stale
  // string the effect had captured. Re-seeding during render (this fix)
  // leaves no such commit — assert exactly that.
  it('re-seeds a changed termsAndConditions prop within the same commit, not a later one (#4807)', async () => {
    const seen: string[] = [];
    const view = (terms: string | null) => (
      <>
        <QuoteEditor detail={draftDetail({ termsAndConditions: terms })} onChanged={vi.fn()} />
        <CommitProbe testId="quote-terms" seen={seen} />
      </>
    );

    const { rerender } = render(view('Net 30'));
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    seen.length = 0;

    rerender(view('Net 45'));

    // One commit, already showing the new terms. An earlier entry still
    // reading 'Net 30' is the old effect-driven seed — the window that made
    // the field clobberable mid-keystroke.
    expect(seen).toEqual(['Net 45']);
  });

  // #4296: the blur-save fires a refetch it does not await, and the field
  // re-enables as soon as the PATCH resolves. Text typed before that refetch
  // lands is NEWER than the echo it carries, so the resync must keep it — and
  // keep it dirty, or the next blur no-ops and the edit is silently lost.
  it.each([
    // [prop, testId, value the server stores for the first save]
    ['termsAndConditions', 'quote-terms', 'First save '],
    // The footer PATCH trims, so the echo is the TRIMMED value.
    ['terms', 'quote-footer', 'First save'],
  ] as const)('keeps %s typed during the save round-trip when the refetch echoes the saved value (#4296)', async (field, testId, echo) => {
    const onChanged = vi.fn();
    const { rerender } = render(<QuoteEditor detail={draftDetail({ [field]: 'Original' })} onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId(testId), { target: { value: 'First save ' } });
    fireEvent.blur(screen.getByTestId(testId));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId(testId)).not.toBeDisabled());

    fireEvent.change(screen.getByTestId(testId), { target: { value: 'First save, then more' } });
    rerender(<QuoteEditor detail={draftDetail({ [field]: echo })} onChanged={onChanged} />);
    expect(screen.getByTestId(testId)).toHaveValue('First save, then more');

    fireEvent.blur(screen.getByTestId(testId));
    await waitFor(() => expect(fetchMock.mock.calls.some(
      (c) => (c[1] as RequestInit)?.method === 'PATCH'
        && String((c[1] as RequestInit)?.body).includes('First save, then more'),
    )).toBe(true));
  });

  // The deposit-percent draft has the identical shape: a live-typed numeric
  // field re-seeded from `quote.depositPercent` in a passive effect (#4807).
  it('re-seeds a changed depositPercent prop within the same commit, not a later one (#4807)', async () => {
    const seen: string[] = [];
    const view = (depositPercent: string | null) => (
      <>
        <QuoteEditor detail={draftDetail({ depositType: 'percent', depositPercent })} onChanged={vi.fn()} />
        <CommitProbe testId="deposit-percent-input" seen={seen} />
      </>
    );

    const { rerender } = render(view('10'));
    await waitFor(() => expect(screen.getByTestId('deposit-percent-input')).toBeInTheDocument());
    seen.length = 0;

    rerender(view('25'));

    expect(seen).toEqual(['25']);
  });

  // Discriminating test per the issue's required pattern: type a draft, then
  // let an unrelated (equal-valued) prop refetch land — the draft must
  // survive rather than being discarded by a resync that changed nothing.
  it('keeps a typed terms draft when an unrelated refetch hands back the same termsAndConditions', async () => {
    const detail = draftDetail({ termsAndConditions: 'Net 30' });
    const { rerender } = render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    const textarea = screen.getByTestId('quote-terms') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Net 30 — draft in progress' } });

    // A fresh detail object, same persisted terms — an unrelated resync.
    rerender(<QuoteEditor detail={draftDetail({ termsAndConditions: 'Net 30' })} onChanged={vi.fn()} />);

    expect(textarea.value).toBe('Net 30 — draft in progress');
  });

  // Review finding: the reseed must also reset `termsDirty` when the prop
  // GENUINELY changes mid-edit (not just an equal-value refetch) — matching
  // what the old effect did — otherwise a stale "Unsaved" badge would linger
  // over text that was just replaced with the (already-persisted) new value.
  it('clears the Unsaved badge when a genuinely different termsAndConditions prop lands mid-edit', async () => {
    const { rerender } = render(<QuoteEditor detail={draftDetail({ termsAndConditions: 'Net 30' })} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    const textarea = screen.getByTestId('quote-terms') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Net 30 draft' } });
    expect(screen.getByTestId('unsaved-badge')).toBeInTheDocument();

    // A genuinely different persisted value lands (e.g. another session's edit).
    rerender(<QuoteEditor detail={draftDetail({ termsAndConditions: 'Net 60' })} onChanged={vi.fn()} />);

    expect(textarea.value).toBe('Net 60');
    expect(screen.queryByTestId('unsaved-badge')).not.toBeInTheDocument();
  });

  // Review finding: the deposit-percent reseed clears `depositPctError` too
  // (new behavior vs. the old effect, which never touched it) — a stale
  // "out of range" message must not linger once the field has been replaced
  // with a fresh, valid, server-confirmed value.
  it('clears the inline deposit-percent range error when a genuinely different depositPercent prop lands', async () => {
    const { rerender } = render(
      <QuoteEditor detail={draftDetail({ depositType: 'percent', depositPercent: '10' })} onChanged={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('deposit-percent-input')).toBeInTheDocument());

    const input = screen.getByTestId('deposit-percent-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '150' } });
    fireEvent.blur(input);
    expect(screen.getByTestId('deposit-percent-error')).toBeInTheDocument();

    rerender(<QuoteEditor detail={draftDetail({ depositType: 'percent', depositPercent: '30' })} onChanged={vi.fn()} />);

    expect(input.value).toBe('30');
    expect(screen.queryByTestId('deposit-percent-error')).not.toBeInTheDocument();
  });

  describe('the catalog items to choose from', () => {
    const withBlock = () => {
      const detail = draftDetail();
      detail.blocks = [{ id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' }];
      return detail;
    };
    const held = () => {
      let answer: (r: Response) => void = () => {};
      vi.mocked(listCatalog).mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
      return (body: unknown, ok = true) => act(async () => { answer(json(body, ok, ok ? 200 : 500)); });
    };
    beforeEach(() => vi.mocked(listCatalog).mockClear());

    it.each([
      ['Add from catalog', () => {}, 'quote-block-add-catalog-b-1'],
      ['the tab in the open form', () => fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b-1')), 'quote-line-mode-b-1-catalog'],
    ])('are read when they open with %s, not before, and once', async (_name, first, button) => {
      const answer = held();
      render(<QuoteEditor detail={withBlock()} onChanged={vi.fn()} />);
      await screen.findByTestId('quote-block-add-catalog-b-1');
      first();
      await act(async () => {});
      expect(listCatalog).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId(button));
      expect(screen.getByTestId('quote-catalog-reading-b-1')).toHaveTextContent('Loading…');
      fireEvent.click(screen.getByTestId(button));
      expect(listCatalog).toHaveBeenCalledTimes(1);
      const field = screen.getByTestId('quote-catalog-picker-b-1-input');
      field.focus();
      await answer({ data: [{ id: 'cat-1', name: 'NVMe 1TB', isActive: true, isBundle: false, itemType: 'hardware', prices: [] }] });
      expect(screen.getByTestId('quote-catalog-reading-b-1')).toBeEmptyDOMElement();
      expect(field).toHaveFocus();
      expect(screen.getByTestId('quote-catalog-picker-b-1-option-cat-1')).toBeInTheDocument();
    });

    it.each([['fails', { error: 'no' }, false, 'quote-catalog-error-b-1', 'button'], ['has nothing', { data: [] }, true, 'quote-catalog-empty-b-1', 'a']])(
      'a read that %s takes the field away, and the keyboard goes to what stands there', async (_name, body, ok, place, control) => {
        const answer = held();
        render(<QuoteEditor detail={withBlock()} onChanged={vi.fn()} />);
        fireEvent.click(await screen.findByTestId('quote-block-add-catalog-b-1'));
        screen.getByTestId('quote-catalog-picker-b-1-input').focus();
        await answer(body, ok);
        expect(screen.getByTestId(place).querySelector(control)).toHaveFocus();
      });

    it.each([['the line typed by hand', 'quote-line-mode-b-1-manual'], ['the closed form', 'quote-block-add-line-toggle-b-1']])(
      'are not said to be read after the switch to %s', async (_name, away) => {
        held();
        render(<QuoteEditor detail={withBlock()} onChanged={vi.fn()} />);
        fireEvent.click(await screen.findByTestId('quote-block-add-catalog-b-1'));
        expect(screen.getByTestId('quote-catalog-reading-b-1')).toHaveTextContent('Loading…');
        fireEvent.click(screen.getByTestId(away));
        expect(screen.getByTestId('quote-catalog-reading-b-1')).toBeEmptyDOMElement();
        fireEvent.click(screen.getByTestId('quote-block-add-catalog-b-1'));
        expect(screen.getByTestId('quote-catalog-reading-b-1')).toHaveTextContent('Loading…');
      });

    it('a late answer moves nobody who is elsewhere', async () => {
      const answer = held();
      render(<QuoteEditor detail={withBlock()} onChanged={vi.fn()} />);
      const button = await screen.findByTestId('quote-block-add-catalog-b-1');
      button.focus();
      fireEvent.click(button);
      await answer({ data: [] });
      expect(button).toHaveFocus();
    });
  });

  it('tells reading, failed and empty apart in the catalog field, with Retry', async () => {
    const detail = draftDetail();
    detail.blocks = [
      { id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' },
    ];
    let fail: (e: Error) => void = () => {};
    vi.mocked(listCatalog).mockImplementationOnce(() => new Promise<Response>((_, reject) => { fail = reject; }));
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('quote-block-add-catalog-b-1'));
    expect(screen.queryByTestId('quote-catalog-empty-b-1')).toBeNull();

    fail(new Error('offline'));
    const error = await screen.findByTestId('quote-catalog-error-b-1');
    expect(screen.queryByTestId('quote-catalog-empty-b-1')).toBeNull();
    let answer: (r: Response) => void = () => {};
    vi.mocked(listCatalog).mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const retry = within(error).getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    // It waits for the answer and takes no second press.
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    const reads = vi.mocked(listCatalog).mock.calls.length;
    fireEvent.click(retry);
    expect(listCatalog).toHaveBeenCalledTimes(reads);
    answer(json({ data: [] }));
    expect(await screen.findByTestId('quote-catalog-empty-b-1')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-catalog-error-b-1')).toBeNull();
  });

  it('toasts the currency-gap message when the catalog add answers NO_PRICE_FOR_CURRENCY (#3775)', async () => {
    const catItem = {
      id: 'cat-1', partnerId: 'p-1', itemType: 'hardware', name: 'NVMe 1TB', sku: 'NV-1', description: null,
      billingType: 'one_time', unitPrice: '150.00', costBasis: null, costCurrency: 'USD', markupPercent: null,
      unitOfMeasure: 'each', taxable: false, taxCategory: null, isBundle: false, isActive: true, createdAt: '', updatedAt: '',
      prices: [{ currencyCode: 'USD', unitPrice: '150.00' }],
    };
    // The first answer is the editor's list, the second the picker's search.
    vi.mocked(listCatalog).mockResolvedValueOnce(json({ data: [catItem] })).mockResolvedValueOnce(json({ data: [catItem] }));
    vi.mocked(addCatalogLine).mockResolvedValueOnce(
      json({ error: 'No price in EUR', code: 'NO_PRICE_FOR_CURRENCY' }, false, 409),
    );
    const detail = draftDetail({ currencyCode: 'EUR' });
    detail.blocks = [
      { id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' },
    ];
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await waitFor(() => screen.getByTestId('quote-block-add-catalog-b-1'));
    fireEvent.click(screen.getByTestId('quote-block-add-catalog-b-1'));

    // The picker renders the EUR gap (not the USD row, not the unitPrice mirror)…
    fireEvent.change(await screen.findByTestId('quote-catalog-picker-b-1-input'), { target: { value: 'NV' } });
    expect(await screen.findByTestId('quote-catalog-picker-b-1-noprice-cat-1')).toHaveTextContent('No EUR price');
    // …but the item stays selectable; the server answers the gap and the editor names the currency.
    fireEvent.click(screen.getByTestId('quote-catalog-picker-b-1-option-cat-1'));

    await waitFor(() => expect(addCatalogLine).toHaveBeenCalledWith('q-1', expect.objectContaining({ catalogItemId: 'cat-1', blockId: 'b-1' })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: 'No EUR price for this item. Add one in the catalog or enter a manual line.',
    })));
  });
});

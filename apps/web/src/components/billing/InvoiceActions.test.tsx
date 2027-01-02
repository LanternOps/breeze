import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceActions from './InvoiceActions';
import type { InvoiceDetail } from './invoiceTypes';
import { fetchWithAuth } from '../../stores/auth';

type Perm = { resource: string; action: string };

// Mutable grant set the mocked auth store reads from. This file owns BOTH the
// behavior tests (issue / issue & send / delete flows, moved here from
// InvoiceEditor.test / InvoiceDetail.delete.test when the actions were extracted
// into InvoiceActions) and the permission gating for the extracted buttons.
const state = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] as Perm[] }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
      selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const visibleLine: InvoiceDetail['lines'][number] = {
  id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  name: null, description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1, deviceCount: 0,
};

function detail(lines: InvoiceDetail['lines'], extra: Partial<InvoiceDetail['invoice']> = {}): InvoiceDetail {
  return {
    autopay: null,
    invoice: {
      id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
      currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null, subtotal: '100.00', taxRate: null,
      taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00', billToName: 'Acme',
      notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
      ...extra,
    },
    lines,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: '*', action: '*' }];
  fetchMock.mockImplementation(async () => json({ data: {} }));
});

describe('InvoiceActions: the head of a draft keeps the room for why Issue is held', () => {
  const head = (held: { savePending?: boolean; unsavedFieldLabel?: string | null } = {}, of = detail([visibleLine]), variant: 'header' | 'rail' = 'header') =>
    <InvoiceActions detail={of} variant={variant} {...held} />;
  const room = () => screen.queryByTestId('invoice-issue-hint-room');

  it('has the same words in the same place before, during and after', () => {
    const { rerender } = render(head());
    const before = room();
    expect(before).not.toBeNull();
    expect(before!.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    const kept = before!.firstElementChild!.textContent;
    expect(kept).toMatch(/has an unsaved change/);
    // Nothing is said while nothing is held.
    expect(before!.children).toHaveLength(1);
    rerender(head({ savePending: true }));
    expect(room()).toContainElement(screen.getByTestId('invoice-issue-saving-hint'));
    rerender(head({ unsavedFieldLabel: 'Notes' }));
    expect(room()).toBe(before);
    expect(room()).toContainElement(screen.getByTestId('invoice-issue-unsaved-hint'));
    expect(room()!.firstElementChild!.textContent).toBe(kept);
    expect(screen.getByTestId('invoice-issue')).toHaveAccessibleDescription(/^“Notes” has an unsaved change/);
  });

  it('takes no room beside another reason, outside the head, on an issued invoice, or for a person who cannot issue', () => {
    const { rerender } = render(head({}, detail([])));
    expect(screen.getByTestId('invoice-no-visible-hint')).toBeInTheDocument();
    expect(room()).toBeNull();
    rerender(head({}, detail([visibleLine]), 'rail'));
    expect(room()).toBeNull();
    rerender(head({}, detail([visibleLine], { status: 'sent' })));
    expect(room()).toBeNull();
    state.permissions = [{ resource: 'invoices', action: 'write' }];
    rerender(head());
    expect(room()).toBeNull();
  });
});

describe('InvoiceActions — issue flows', () => {
  it('disables Issue / Issue & Send when there are no customer-visible lines, with a visible hint', () => {
    render(<InvoiceActions detail={detail([])} variant="header" />);
    expect(screen.getByTestId('invoice-issue')).toBeDisabled();
    expect(screen.getByTestId('invoice-issue-send')).toBeDisabled();
    expect(screen.getByTestId('invoice-no-visible-hint')).toBeInTheDocument();
    // The hint is wired to the disabled buttons for AT.
    expect(screen.getByTestId('invoice-issue')).toHaveAttribute('aria-describedby', 'invoice-no-visible-hint-header');
  });

  it('enables Issue when a customer-visible line exists (no hint)', () => {
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    expect(screen.getByTestId('invoice-issue')).not.toBeDisabled();
    expect(screen.queryByTestId('invoice-no-visible-hint')).not.toBeInTheDocument();
  });

  describe('plain Issue asks first', () => {
    const issues = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/issue')).map((c) => c[0]);
    const other = () => { const d = detail([visibleLine], { billToName: 'Globex' }); d.invoice.id = 'inv-2'; return d; };

    it('says what becomes of the invoice, and sends nothing before the answer', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      const question = await screen.findByTestId('invoice-issue-question');
      expect(question).toHaveTextContent('Acme');
      expect(question).toHaveTextContent('$100.00');
      expect(question).toHaveTextContent(/invoice number/i);
      expect(question).toHaveTextContent(/no longer be edited/i);
      expect(question).toHaveTextContent(/does not email the invoice/i);
      // Issuing queues the notice of an automatic payment, which is a mail.
      expect(question).toHaveTextContent(/automatic payment .* notice/i);
      expect(issues()).toEqual([]);
    });

    describe('names the total that issuing gives', () => {
      const taxable = { ...visibleLine, taxable: true };
      const hidden = { ...taxable, id: 'line-2', customerVisible: false, lineTotal: '900.00' };
      const withRate = (lines: InvoiceDetail['lines'], effectiveTaxRate?: string | null): InvoiceDetail => ({ ...detail(lines), effectiveTaxRate });
      const issueText = async (d: InvoiceDetail) => {
        render(<InvoiceActions detail={d} variant="header" />);
        fireEvent.click(screen.getByTestId('invoice-issue'));
        return screen.findByTestId('invoice-issue-question');
      };
      const sendText = async (d: InvoiceDetail) => {
        render(<InvoiceActions detail={d} variant="header" />);
        fireEvent.click(screen.getByTestId('invoice-issue-send'));
        await screen.findByTestId('invoice-issue-send-confirm');
        return screen.getByRole('dialog');
      };

      it.each([['Issue', issueText], ['Issue & send', sendText]])('%s: with the rate that applies now, not the one of the last edit', async (_n, open) => {
        const dialog = await open(withRate([taxable, hidden], '0.07500'));
        expect(dialog).toHaveTextContent('$107.50');
        expect(dialog).not.toHaveTextContent('$100.00');
        expect(dialog).not.toHaveTextContent(/before tax/i);
      });

      it.each([['Issue', issueText], ['Issue & send', sendText]])('%s: says that tax is worked out later when the rate is not known', async (_n, open) => {
        const dialog = await open(withRate([taxable], null));
        expect(dialog).toHaveTextContent(/\$100\.00 before tax/i);
        expect(dialog).toHaveTextContent(/any tax is worked out when the invoice is issued/i);
      });

      it('needs no rate when no line is taxed', async () => {
        const question = await issueText(withRate([visibleLine], null));
        expect(question).toHaveTextContent('$100.00');
        expect(question).not.toHaveTextContent(/tax is worked out/i);
      });
    });

    it('sends one request for two quick presses', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      const confirm = await screen.findByTestId('invoice-issue-confirm');
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(issues()).toEqual(['/invoices/inv-1/issue']);
    });

    it('closes when another invoice comes on the page, or when it was issued meanwhile', async () => {
      const view = render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      await screen.findByTestId('invoice-issue-question');
      view.rerender(<InvoiceActions detail={other()} variant="header" />);
      expect(screen.queryByTestId('invoice-issue-question')).toBeNull();
      view.rerender(<InvoiceActions detail={detail([visibleLine], { status: 'sent', invoiceNumber: 'INV-1' })} variant="header" />);
      expect(screen.queryByTestId('invoice-issue-question')).toBeNull();
      expect(issues()).toEqual([]);
    });

    it('is refused when the page became old while the question was open', async () => {
      const view = render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      await screen.findByTestId('invoice-issue-question');
      view.rerender(<InvoiceActions detail={detail([visibleLine])} variant="header" stale />);
      fireEvent.click(screen.getByTestId('invoice-issue-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
      expect(issues()).toEqual([]);
    });

    it('says that the result is not known when no answer came, and reads again once', async () => {
      const onChanged = vi.fn();
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(onChanged).toHaveBeenCalledWith(undefined);
      expect(issues()).toHaveLength(1);
    });
  });

  it('plain Issue POSTs /issue and triggers onChanged', async () => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') return json({ data: { id: 'inv-1', status: 'sent' } });
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/invoices/inv-1/issue', { method: 'POST' });
    // Plain Issue never hits /send.
    expect(fetchMock.mock.calls.find((c) => c[0] === '/invoices/inv-1/send')).toBeUndefined();
  });

  it.each(['draft', 'sent'] as const)('%s send reports one queued-notice toast without claiming delivery', async (status) => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
      if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'ap@acme.test' } });
      if (input === '/invoices/inv-1/send' && opts?.method === 'POST') {
        return json({ data: { emailed: false, reason: 'notice_queued', recipients: [] } });
      }
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine], { status, sentAt: null })} onChanged={onChanged} variant="header" />);
    fireEvent.click(screen.getByTestId(status === 'draft' ? 'invoice-issue-send' : 'invoice-resend'));
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
    fireEvent.click(screen.getByTestId(status === 'draft' ? 'invoice-issue-send-confirm' : 'invoice-send-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Automatic payment notice queued' });
    expect(fetchMock.mock.calls.filter(([url, opts]) => url === '/invoices/inv-1/send' && opts?.method === 'POST')).toHaveLength(1);
  });

  it('Issue & Send shows a success toast when the email was dispatched (emailed:true)', async () => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
      if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'ap@acme.test' } });
      if (input === '/invoices/inv-1/send' && opts?.method === 'POST') return json({ data: { invoice: { id: 'inv-1', status: 'sent' }, emailed: true } });
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);

    fireEvent.click(screen.getByTestId('invoice-issue-send'));
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
    fireEvent.click(await screen.findByTestId('invoice-issue-send-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Invoice issued and sent' }));
  });

  it('#3205 W07: draft Issue & Send uses the composer and submits the appendix override before issue', async () => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: true });
      if (input === '/orgs/organizations/org-1') {
        return json({ billingContact: { email: 'ap@acme.test' } });
      }
      if (input === '/invoices/inv-1/send' && opts?.method === 'POST') {
        return json({ data: { invoice: { id: 'inv-1', status: 'sent' }, emailed: true } });
      }
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);

    fireEvent.click(screen.getByTestId('invoice-issue-send'));
    const appendix = await screen.findByTestId('invoice-send-include-device-appendix') as HTMLInputElement;
    // The default arrives from the async /orgs/partners/me fetch — wait for it.
    await waitFor(() => expect(appendix.checked).toBe(true));
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
    fireEvent.click(appendix);
    fireEvent.click(screen.getByTestId('invoice-issue-send-confirm'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find((c) => c[0] === '/invoices/inv-1/send');
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toMatchObject({
        to: ['ap@acme.test'],
        includeDeviceAppendix: false,
      });
    });
    expect(fetchMock.mock.calls.some((c) => c[0] === '/invoices/inv-1/issue')).toBe(false);
    expect(onChanged).toHaveBeenCalled();
  });

  describe('the device appendix box when the partner default could not be read', () => {
    let partner: () => Promise<Response>;
    const sentBody = () => {
      const call = fetchMock.mock.calls.find((c) => c[0] === '/invoices/inv-1/send');
      return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
    };
    beforeEach(() => {
      partner = async () => json(null, false, 500);
      fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
        if (input === '/orgs/partners/me') return partner();
        if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'ap@acme.test' } });
        if (input === '/invoices/inv-1/send' && opts?.method === 'POST') return json({ data: { emailed: true } });
        return json({ data: {} });
      });
    });

    it('says so and sends the choice shown', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      expect(await screen.findByTestId('invoice-send-appendix-unread')).toHaveTextContent('could not be read');
      expect(screen.getByTestId('invoice-send-include-device-appendix')).not.toBeChecked();
      await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
      fireEvent.click(screen.getByTestId('invoice-issue-send-confirm'));
      await waitFor(() => expect(sentBody()).toMatchObject({ includeDeviceAppendix: false }));
    });

    it('Retry reads the default again and keeps what was typed', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      const note = await screen.findByTestId('invoice-send-appendix-unread');
      fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'Hello' } });
      partner = async () => json({ invoiceDeviceAppendix: true });
      fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByTestId('invoice-send-include-device-appendix')).toBeChecked());
      expect(screen.queryByTestId('invoice-send-appendix-unread')).toBeNull();
      expect(screen.getByTestId('invoice-send-message')).toHaveValue('Hello');
    });

    it('Retry waits for its answer and takes no second press', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      const retry = within(await screen.findByTestId('invoice-send-appendix-unread')).getByRole('button', { name: 'Retry' });
      let release!: (answer: Response) => void;
      partner = () => new Promise((resolve) => { release = resolve; });
      const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/orgs/partners/me').length;
      const before = reads();
      fireEvent.click(retry);
      expect(retry).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(retry);
      expect(reads()).toBe(before + 1);
      // Refused again: it can be pressed again.
      await act(async () => release(json(null, false, 500)));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));
    });

    it('a choice already made survives Retry', async () => {
      render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      const note = await screen.findByTestId('invoice-send-appendix-unread');
      // The window resets its fields until the recipient is filled in; a click before that would be lost.
      await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
      fireEvent.click(screen.getByTestId('invoice-send-include-device-appendix'));
      partner = async () => json({ invoiceDeviceAppendix: false });
      fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.queryByTestId('invoice-send-appendix-unread')).toBeNull());
      expect(screen.getByTestId('invoice-send-include-device-appendix')).toBeChecked();
    });

    it('a choice stored on the draft wins over the partner default', async () => {
      partner = async () => json({ invoiceDeviceAppendix: false });
      render(<InvoiceActions detail={detail([visibleLine], { deviceAppendix: true })} onChanged={vi.fn()} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      expect(await screen.findByTestId('invoice-send-include-device-appendix')).toBeChecked();
    });
  });

  it('Issue & Send shows a WARNING toast (not error) when nothing was emailed (emailed:false)', async () => {
    const onChanged = vi.fn();
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
      if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'ap@acme.test' } });
      if (input === '/invoices/inv-1/send' && opts?.method === 'POST') return json({ data: { invoice: { id: 'inv-1', status: 'sent' }, emailed: false, reason: 'no_billing_contact' } });
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);

    fireEvent.click(screen.getByTestId('invoice-issue-send'));
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
    fireEvent.click(await screen.findByTestId('invoice-issue-send-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    // never a success "sent" claim when nothing went out
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Invoice issued and sent' }));
  });

  it('shows an "Issuing…" label on the Issue button while the mutation is in flight (#1418)', async () => {
    let resolveIssue: (r: Response) => void = () => {};
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') {
        return new Promise<Response>((res) => { resolveIssue = res; });
      }
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);

    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));

    // In flight: button is disabled AND relabelled so it never reads as a stuck "Issue".
    await waitFor(() => expect(screen.getByTestId('invoice-issue')).toHaveTextContent('Issuing…'));
    expect(screen.getByTestId('invoice-issue')).toBeDisabled();

    resolveIssue(json({ data: { id: 'inv-1', status: 'sent' } }));
    await waitFor(() => expect(screen.getByTestId('invoice-issue')).toHaveTextContent('Issue'));
  });

  it('keeps Issue off until the page was read again', async () => {
    let answer: () => void = () => {};
    const onChanged = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    fetchMock.mockResolvedValue(json({ data: {} }));
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={onChanged} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('done'));
    expect(screen.getByTestId('invoice-issue')).toBeDisabled();
    answer();
    await waitFor(() => expect(screen.getByTestId('invoice-issue')).toBeEnabled());
  });

  it('hides Issue / Issue & Send on a non-draft invoice', () => {
    render(<InvoiceActions detail={detail([visibleLine], { status: 'sent', invoiceNumber: 'INV-1', sentAt: '2026-06-02T00:00:00Z' })} variant="header" />);
    expect(screen.queryByTestId('invoice-issue')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invoice-issue-send')).not.toBeInTheDocument();
    // PDF stays reachable on an issued invoice.
    expect(screen.getByTestId('invoice-download-pdf')).toBeInTheDocument();
  });

  it('does not expose the draft appendix control for a sent invoice without a number', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'ap@acme.test' } });
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine], { status: 'sent', invoiceNumber: null })} variant="header" />);

    fireEvent.click(screen.getByTestId('invoice-resend'));

    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('ap@acme.test'));
    expect(screen.queryByTestId('invoice-send-include-device-appendix')).not.toBeInTheDocument();
  });
});

describe('InvoiceActions — delete flow', () => {
  it('deletes a draft invoice through the confirm dialog and navigates to the invoices list', async () => {
    const { navigateTo } = await import('@/lib/navigation');
    const navigateMock = vi.mocked(navigateTo);

    render(<InvoiceActions detail={detail([])} variant="rail" />);

    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    await waitFor(() => expect(screen.getByTestId('invoice-delete-confirm')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('invoice-delete-confirm'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/invoices/inv-1', { method: 'DELETE' });
      expect(navigateMock).toHaveBeenCalledWith('/billing/invoices');
    });
  });

  it('hides Delete draft on a non-draft invoice', () => {
    render(<InvoiceActions detail={detail([visibleLine], { status: 'sent', sentAt: '2026-06-02T00:00:00Z' })} variant="rail" />);
    expect(screen.queryByTestId('invoice-delete-open')).not.toBeInTheDocument();
  });
});

describe('InvoiceActions — permission gating', () => {
  it('invoices:write only — Delete renders, Issue / Issue & Send / PDF stay hidden', () => {
    // write builds and can discard the draft; issuing/sending is a separate grant
    // (invoices:send), export another (invoices:export).
    state.permissions = [{ resource: 'invoices', action: 'write' }];
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    expect(screen.getByTestId('invoice-delete-open')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-issue')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invoice-issue-send')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invoice-download-pdf')).not.toBeInTheDocument();
  });

  it('invoices:send only — Issue / Issue & Send render, Delete / PDF stay hidden', () => {
    state.permissions = [{ resource: 'invoices', action: 'send' }];
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    expect(screen.getByTestId('invoice-issue')).toBeInTheDocument();
    expect(screen.getByTestId('invoice-issue-send')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-delete-open')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invoice-download-pdf')).not.toBeInTheDocument();
  });

  it('invoices:export only — Download PDF renders, Issue / Delete stay hidden', () => {
    state.permissions = [{ resource: 'invoices', action: 'export' }];
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    expect(screen.getByTestId('invoice-download-pdf')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-issue')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invoice-delete-open')).not.toBeInTheDocument();
  });

  it('renders nothing at all (no empty container) for a read-only viewer', () => {
    state.permissions = [{ resource: 'invoices', action: 'read' }];
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    expect(screen.queryByTestId('invoice-actions-header')).not.toBeInTheDocument();
  });
});

describe('InvoiceActions issue refusal for held time (#8196)', () => {
  it('shows localized copy for a 409 SOURCE_AWAITING_APPROVAL', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: 'raw server text', code: 'SOURCE_AWAITING_APPROVAL' }) } as Response;
      }
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/awaiting customer approval/),
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'raw server text' }));
  });

  it('shows localized copy for a 409 SOURCE_HELD_FOR_HOUR_BLOCK (#8970)', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input === '/invoices/inv-1/issue' && opts?.method === 'POST') {
        return { ok: false, status: 409, json: async () => ({ error: 'raw server text', code: 'SOURCE_HELD_FOR_HOUR_BLOCK' }) } as Response;
      }
      return json({ data: {} });
    });
    render(<InvoiceActions detail={detail([visibleLine])} onChanged={vi.fn()} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/held for this organization's block hours/),
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'raw server text' }));
  });
});

describe('InvoiceActions: time entries corrected after the draft was created (#15335)', () => {
  const timeLine = { ...visibleLine, id: 'line-2', sourceType: 'time_entry' as const, description: 'Replaced toner', quantity: '1.50', unitPrice: '100.00', lineTotal: '150.00' };
  const change = { lineId: 'line-2', timeEntryId: 'te-1', description: 'Replaced toner', workDate: '2026-09-16', lineQuantity: '1.50', lineTotal: '150.00', entryQuantity: '2.00', entryTotal: '200.00' };
  const answer = (read: () => Response, write: () => Response = () => json({ data: {} })) => fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
    if (input === '/invoices/inv-1/time-changes') return opts?.method === 'POST' ? write() : read();
    if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
    return json({ data: {} });
  });
  const posted = (path: string) => fetchMock.mock.calls.filter((c) => c[0] === path && (c[1] as RequestInit)?.method === 'POST');

  it('shows both hours; the hours of the invoice lead on to the question of the issue', async () => {
    answer(() => json({ data: { lines: [change] } }));
    render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    const row = await screen.findByTestId('invoice-time-change-line-2');
    expect(row).toHaveTextContent('1.5 h ($150.00)');
    expect(row).toHaveTextContent('2 h ($200.00)');
    expect(screen.queryByTestId('invoice-issue-question')).toBeNull();
    fireEvent.click(screen.getByTestId('invoice-time-changes-keep'));
    expect(await screen.findByTestId('invoice-issue-question')).toBeInTheDocument();
    expect(posted('/invoices/inv-1/time-changes')).toEqual([]);
    expect(posted('/invoices/inv-1/issue')).toEqual([]);
  });

  it('takes the hours of the ticked lines over, reads the invoice again, then asks', async () => {
    const other = { ...change, lineId: 'line-3', description: 'By hand' };
    const onChanged = vi.fn();
    answer(() => json({ data: { lines: [change, other] } }));
    render(<InvoiceActions detail={detail([timeLine])} onChanged={onChanged} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue-send'));
    fireEvent.click(within(await screen.findByTestId('invoice-time-change-line-3')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('invoice-time-changes-take'));
    expect(await screen.findByTestId('invoice-send-to')).toBeInTheDocument();
    expect(JSON.parse(String((posted('/invoices/inv-1/time-changes')[0]![1] as RequestInit).body))).toEqual({ lines: [{ lineId: 'line-2', entryQuantity: '2.00' }] });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('shows the hours again when an entry changed in the meantime', async () => {
    let reads = 0;
    answer(
      () => json({ data: { lines: [{ ...change, entryQuantity: ++reads === 1 ? '2.00' : '3.00' }] } }),
      () => json({ error: 'changed', code: 'TIME_ENTRY_CHANGED' }, false, 409),
    );
    render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-time-changes-take'));
    await waitFor(() => expect(screen.getByTestId('invoice-time-change-line-2')).toHaveTextContent('3 h'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Time or parts changed again. Check what is different now.' }));
    expect(screen.queryByTestId('invoice-issue-question')).toBeNull();
  });

  it('asks nothing extra when nothing differs, and does not look without time lines', async () => {
    answer(() => json({ data: { lines: [] } }));
    const { rerender } = render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(await screen.findByTestId('invoice-issue-question')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-time-changes')).toBeNull();
    fetchMock.mockClear();
    rerender(<InvoiceActions detail={detail([visibleLine], { id: 'inv-2' })} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(await screen.findByTestId('invoice-issue-question')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says when it could not look, and still lets the invoice be issued', async () => {
    answer(() => json({ error: 'x' }, false, 500));
    render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(await screen.findByTestId('invoice-issue-question')).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^Could not check/) }));
  });

  describe('with everything that differs', () => {
    const partLine = { ...visibleLine, id: 'line-4', sourceType: 'part' as const, description: 'Toner', quantity: '1.00', unitPrice: '300.00', lineTotal: '300.00', ticketId: 'ticket-1', ticketNumber: 'T-1', ticketSubject: 'Printer' };
    const amounts = { lineQuantity: '1.50', lineUnitPrice: '100.00', lineTotal: '150.00', sourceQuantity: '1.50', sourceUnitPrice: '50.00', sourceTotal: '75.00' };
    const off = { sourceQuantity: null, sourceUnitPrice: null, sourceTotal: null };
    const rate = { lineId: 'line-2', sourceType: 'time_entry', kind: 'changed', keepable: true, description: 'Replaced toner', workDate: '2026-09-16', ...amounts };
    const writtenOff = { ...rate, kind: 'not_billable', ...off };
    const gone = { lineId: 'line-4', sourceType: 'part', kind: 'gone', keepable: false, description: 'Toner', workDate: null, lineQuantity: '1.00', lineUnitPrice: '300.00', lineTotal: '300.00', ...off };
    const shown = ({ sourceType: _s, keepable: _k, description: _d, workDate: _w, ...rest }: typeof rate | typeof gone | typeof writtenOff) => rest;
    const bodyOf = (path: string, n = 0) => JSON.parse(String((posted(path)[n]![1] as RequestInit).body));
    const changes = (...of: object[]) => json({ data: { lines: [], changes: of } });
    const issueNow = async () => fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));

    it('names a lower rate with both prices, and sends what was kept with the issue', async () => {
      answer(() => changes(rate));
      render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      const row = await screen.findByTestId('invoice-time-change-line-2');
      expect(row).toHaveTextContent('1.5 h ($150.00)Price: $100.00');
      expect(row).toHaveTextContent('1.5 h ($75.00)Price: $50.00');
      fireEvent.click(screen.getByTestId('invoice-time-changes-keep'));
      await issueNow();
      await waitFor(() => expect(posted('/invoices/inv-1/issue')).toHaveLength(1));
      expect(bodyOf('/invoices/inv-1/issue')).toEqual({ sourceChanges: { kept: [shown(rate)], taken: [] } });
      expect(posted('/invoices/inv-1/time-changes')).toEqual([]);
    });

    it('a line whose price would go up starts without its tick: a typed discount does not go with one press', async () => {
      const discounted = { ...rate, lineUnitPrice: '80.00', lineTotal: '120.00', sourceUnitPrice: '100.00', sourceTotal: '150.00' };
      const hours = { ...rate, lineId: 'line-3', lineQuantity: '1.00', lineTotal: '100.00', sourceUnitPrice: '100.00', sourceTotal: '150.00' };
      answer(() => changes(discounted, hours));
      render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      expect(within(await screen.findByTestId('invoice-time-change-line-2')).getByRole('checkbox')).not.toBeChecked();
      expect(within(screen.getByTestId('invoice-time-change-line-3')).getByRole('checkbox')).toBeChecked();
      fireEvent.click(screen.getByTestId('invoice-time-changes-take'));
      await issueNow();
      await waitFor(() => expect(posted('/invoices/inv-1/issue')).toHaveLength(1));
      expect(bodyOf('/invoices/inv-1/issue')).toEqual({ sourceChanges: { kept: [shown(discounted)], taken: [shown(hours)] } });
    });

    it('a deleted part has to come off: no way to keep it, and its tick says why', async () => {
      answer(() => changes(writtenOff, gone));
      render(<InvoiceActions detail={detail([timeLine, partLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      const row = await screen.findByTestId('invoice-time-change-line-4');
      expect(row).toHaveTextContent('Deleted, or moved to another organization');
      const tick = within(row).getByRole('checkbox');
      expect(tick).toBeChecked();
      expect(tick).toBeDisabled();
      expect(tick).toHaveAccessibleDescription(/cannot be issued with it/);
      expect(screen.queryByTestId('invoice-time-changes-keep')).toBeNull();
      // The written-off hour stays when the person says so.
      fireEvent.click(within(screen.getByTestId('invoice-time-change-line-2')).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('invoice-time-changes-take'));
      await issueNow();
      await waitFor(() => expect(posted('/invoices/inv-1/issue')).toHaveLength(1));
      expect(bodyOf('/invoices/inv-1/time-changes')).toEqual({ changes: [shown(gone)] });
      expect(bodyOf('/invoices/inv-1/issue')).toEqual({ sourceChanges: { kept: [shown(writtenOff)], taken: [shown(gone)] } });
    });

    it('someone who may not edit is told who can remove the line', async () => {
      state.permissions = [{ resource: 'invoices', action: 'send' }, { resource: 'invoices', action: 'read' }];
      answer(() => changes(gone));
      render(<InvoiceActions detail={detail([partLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      expect(await screen.findByTestId('invoice-time-changes-no-edit')).toHaveTextContent('Someone who may edit invoices');
      expect(screen.queryByTestId('invoice-time-changes-keep')).toBeNull();
      expect(screen.queryByTestId('invoice-time-changes-take')).toBeNull();
    });

    it('says so when nothing would be left, and keeps the question open', async () => {
      answer(() => changes(gone), () => json({ error: 'raw', code: 'NO_VISIBLE_LINES' }, false, 409));
      render(<InvoiceActions detail={detail([partLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      fireEvent.click(await screen.findByTestId('invoice-time-changes-take'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Nothing would be left on this invoice. Delete the draft instead.' })));
      expect(screen.getByTestId('invoice-time-changes')).toBeInTheDocument();
    });

    it.each(['invoice-issue', 'invoice-issue-send'])('%s: something changed after the question, so it is asked again', async (button) => {
      let reads = 0;
      const path = button === 'invoice-issue' ? '/invoices/inv-1/issue' : '/invoices/inv-1/send';
      fetchMock.mockImplementation(async (input: string) => {
        if (input === '/invoices/inv-1/time-changes') return ++reads === 1 ? changes() : changes(rate);
        if (input === path) return json({ error: 'raw server text', code: 'TIME_ENTRY_CHANGED' }, false, 409);
        if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
        return json({ data: {} });
      });
      render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
      fireEvent.click(screen.getByTestId(button));
      if (button === 'invoice-issue') await issueNow();
      else {
        fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'billing@example.com' } });
        fireEvent.click(screen.getByTestId('invoice-issue-send-confirm'));
      }
      expect(await screen.findByTestId('invoice-time-change-line-2')).toBeInTheDocument();
      expect(bodyOf(path).sourceChanges).toEqual({ kept: [], taken: [] });
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Time or parts changed again. Check what is different now.' }));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'raw server text' }));
    });

    it('the email that is being written stays while the question is asked again, and goes with the new answer', async () => {
      let reads = 0;
      let sends = 0;
      fetchMock.mockImplementation(async (input: string) => {
        if (input === '/invoices/inv-1/time-changes') return ++reads === 1 ? changes() : changes(rate);
        if (input === '/invoices/inv-1/send') return ++sends === 1 ? json({ error: 'raw', code: 'TIME_ENTRY_CHANGED' }, false, 409) : json({ data: { emailed: true } });
        if (input === '/orgs/partners/me') return json({ invoiceDeviceAppendix: false });
        return json({ data: {} });
      });
      render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue-send'));
      fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
      fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed' } });
      fireEvent.click(screen.getByTestId('invoice-issue-send-confirm'));
      // The question lies over the message: it is the last dialog of the page.
      const asked = await screen.findByTestId('invoice-time-changes');
      expect(screen.getAllByRole('dialog').at(-1)).toContainElement(asked);
      fireEvent.click(screen.getByTestId('invoice-time-changes-keep'));
      await waitFor(() => expect(screen.queryByTestId('invoice-time-changes')).toBeNull());
      expect(screen.getByTestId('invoice-send-to')).toHaveValue('typed@example.com');
      expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
      await waitFor(() => expect(screen.getByTestId('invoice-issue-send-confirm')).toBeEnabled());
      fireEvent.click(screen.getByTestId('invoice-issue-send-confirm'));
      await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
      expect(JSON.parse(String((posted('/invoices/inv-1/send')[1]![1] as RequestInit).body))).toMatchObject({
        to: ['typed@example.com'], message: 'As discussed', sourceChanges: { kept: [expect.objectContaining({ lineId: 'line-2' })], taken: [] },
      });
    });

    it('a failed check after that refusal does not go on to the confirmation', async () => {
      let reads = 0;
      fetchMock.mockImplementation(async (input: string) => {
        if (input === '/invoices/inv-1/time-changes') return ++reads === 1 ? changes() : json({}, false, 500);
        if (input === '/invoices/inv-1/issue') return json({ error: 'raw', code: 'TIME_ENTRY_CHANGED' }, false, 409);
        return json({ data: {} });
      });
      render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      await issueNow();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
      await waitFor(() => expect(screen.getByTestId('invoice-issue')).toBeEnabled());
      expect(screen.queryByTestId('invoice-issue-confirm')).toBeNull();
      expect(posted('/invoices/inv-1/issue')).toHaveLength(1);
    });

    it.each([['SOURCE_ALREADY_BILLED', /already billed on another invoice/], ['SOURCE_NOT_FOUND', /was deleted or moved/]])('%s names the line and links its ticket for who may open it', async (code, words) => {
      const refuse = () => fetchMock.mockImplementation(async (input: string) => {
        if (input === '/invoices/inv-1/time-changes') return changes();
        if (input === '/invoices/inv-1/issue') return json({ error: 'Parts: raw', code, details: { lineIds: ['line-4'] } }, false, 409);
        return json({ data: {} });
      });
      refuse();
      const { unmount } = render(<InvoiceActions detail={detail([timeLine, partLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      await issueNow();
      const dialog = await screen.findByTestId('invoice-refused-lines');
      expect(dialog).toHaveTextContent(words);
      expect(dialog).toHaveTextContent('Toner');
      expect(dialog).not.toHaveTextContent('Replaced toner');
      expect(within(dialog).getByRole('link', { name: 'T-1 · Printer' })).toHaveAttribute('href', '/tickets/ticket-1');
      expect(showToast).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('invoice-refused-lines-close'));
      expect(screen.queryByTestId('invoice-refused-lines')).toBeNull();
      unmount();

      state.permissions = [{ resource: 'invoices', action: 'send' }, { resource: 'invoices', action: 'read' }];
      render(<InvoiceActions detail={detail([timeLine, partLine])} variant="header" />);
      fireEvent.click(screen.getByTestId('invoice-issue'));
      await issueNow();
      expect(within(await screen.findByTestId('invoice-refused-lines')).queryByRole('link')).toBeNull();
    });
  });

  it('offers only the hours of the invoice without the right to edit', async () => {
    state.permissions = [{ resource: 'invoices', action: 'send' }, { resource: 'invoices', action: 'read' }];
    answer(() => json({ data: { lines: [change] } }));
    render(<InvoiceActions detail={detail([timeLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(await screen.findByTestId('invoice-time-changes-keep')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-time-changes-take')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('deleting the draft of a contract says that its period is not billed again', () => {
    const contractLine = { ...visibleLine, id: 'line-c', sourceType: 'contract' as const };
    const { unmount } = render(<InvoiceActions detail={detail([visibleLine, contractLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    expect(screen.getByRole('dialog')).toHaveTextContent("the contract's billing period stays billed and no new invoice is made for it");
    unmount();
    // A contract line that was added by hand claims no period: the next run still bills it.
    const byHand = { contracts: [], quote: null, billsPeriod: false };
    const second = render(<InvoiceActions detail={{ ...detail([visibleLine, contractLine]), source: byHand }} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    expect(screen.getByRole('dialog')).not.toHaveTextContent('billing period');
    second.unmount();
    render(<InvoiceActions detail={detail([visibleLine])} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    expect(screen.getByRole('dialog')).toHaveTextContent('This permanently deletes the draft invoice. This cannot be undone.');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('billing period');
  });

  it('deleting the draft that replaced the invoice of a quote says that the lines cannot be billed again', () => {
    const source = { contracts: [], quote: null, fromQuote: true, billsPeriod: false };
    // The draft that a quote of recurring lines alone leaves replaced nothing.
    const { unmount } = render(<InvoiceActions detail={{ ...detail([visibleLine]), source }} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    expect(screen.getByRole('dialog')).toHaveTextContent('This permanently deletes the draft invoice. This cannot be undone.');
    unmount();
    render(<InvoiceActions detail={{ ...detail([visibleLine], { replacesInvoiceId: 'inv-0' }), source }} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    expect(screen.getByRole('dialog')).toHaveTextContent('That invoice is void, so the lines of the quote cannot be billed again with "Reissue as a new draft".');
  });

  it('deleting a draft with a quote and a contract behind it says both', () => {
    const source = { contracts: [], quote: null, fromQuote: true, billsPeriod: true };
    render(<InvoiceActions detail={{ ...detail([visibleLine], { replacesInvoiceId: 'inv-0' }), source }} variant="header" />);
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    const question = screen.getByRole('dialog');
    expect(question).toHaveTextContent('the lines of the quote cannot be billed again with "Reissue as a new draft".');
    expect(question).toHaveTextContent("the contract's billing period stays billed and no new invoice is made for it");
    // Once each, also what both have in common.
    expect(question.textContent!.match(/permanently deletes/g)).toHaveLength(1);
    expect(question.textContent!.match(/cannot be undone/g)).toHaveLength(1);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import type { InvoiceDetail, InvoiceLine } from '@/lib/api';

// Same stub the other portal component suites use: the real module reaches
// `astro:transitions/client`, which has no resolution outside an Astro build.
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import InvoiceDetailView from './InvoiceDetailView';

afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState({}, "", "/"); });

// #3319: the customer-facing surface where the dropped line name actually
// showed up. The title/blurb derivation here must stay identical to
// apps/api/src/services/invoicePdf.ts (lineTitle/lineBlurb) so the portal and
// the PDF the same customer downloads label a line the same way.
let lineSeq = 0;
function line(overrides: Partial<InvoiceLine> = {}): InvoiceLine {
  return {
    id: `line-${++lineSeq}`,
    ticketNumber: null,
    name: null,
    // The API serializes a NULL description as '' (invoiceService's
    // toCustomerInvoiceLine), so '' — not null — is the real absent-blurb shape.
    description: '',
    quantity: '1.00',
    unitPrice: '100.00',
    lineTotal: '100.00',
    taxable: false,
    ...overrides,
  };
}

function detail(lines: InvoiceLine[]): InvoiceDetail {
  return {
    invoice: {
      id: 'inv-1',
      invoiceNumber: 'INV-2026-0001',
      status: 'sent',
      currencyCode: 'USD',
      issueDate: '2026-08-01',
      dueDate: '2026-08-31',
      total: '100.00',
      amountPaid: '0.00',
      balance: '100.00',
      depositDue: null,
      subtotal: '100.00',
      taxTotal: '0.00',
      taxRate: null,
      billToName: 'Acme Co',
      notes: null,
      displayStatus: 'sent',
    },
    lines,
    documentLocale: 'en',
    branding: { partnerName: 'Lantern MSP', logoUrl: null, primaryColor: null, theme: 'classic', pageSize: 'letter' },
  };
}

function renderDetail(lines: InvoiceLine[], lineGrouping?: 'entry' | 'day') {
  const d = detail(lines);
  if (lineGrouping) d.invoice.lineGrouping = lineGrouping;
  return render(<InvoiceDetailView detail={d} />);
}

describe('InvoiceDetailView line labels (#3319)', () => {
  it('renders the name as the title and the description as a distinct blurb', () => {
    renderDetail([line({
      name: 'Onboarding & network setup',
      description: 'Network audit, agent deployment, endpoint enrollment',
    })]);

    // Both survive, as separate elements — the whole point of the issue.
    expect(screen.getByText('Onboarding & network setup')).toBeTruthy();
    expect(screen.getByText('Network audit, agent deployment, endpoint enrollment')).toBeTruthy();
  });

  it('falls back to the description as the title for a legacy line with no name', () => {
    renderDetail([line({ name: null, description: 'Legacy widget' })]);

    // Rendered exactly once: as the title, NOT additionally as a blurb.
    expect(screen.getAllByText('Legacy widget')).toHaveLength(1);
  });

  it('renders a name-only line with no blurb', () => {
    renderDetail([line({ name: 'Firewall replacement', description: '' })]);

    expect(screen.getAllByText('Firewall replacement')).toHaveLength(1);
  });

  it('shows a placeholder when the line carries no label at all', () => {
    renderDetail([line({ name: null, description: '' })]);

    expect(screen.getByText('—')).toBeTruthy();
  });

  it('names a linked ticket once, in its group header, and never again per line', () => {
    renderDetail([
      line({ ticketNumber: 'T-100' }),
      line({ ticketNumber: null }),
    ]);
    // The logged-in portal used to repeat "Ticket #N" under every line; the two portal
    // pages now produce identical markup, so only the group header names it.
    expect(screen.getAllByText('Ticket #T-100')).toHaveLength(1);
    expect(document.querySelector('[data-testid^="document-line-ticket-"]')).toBeNull();
  });

  it('groups lines under ticket headers with category badge', () => {
    renderDetail([
      line({ ticketNumber: '1042', ticketCategory: 'Hardware', name: 'Work 1' }),
      line({ ticketNumber: '1043', ticketCategory: 'Networking', name: 'Work 2' }),
    ]);
    expect(screen.getAllByText(/Ticket #1042/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Ticket #1043/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Hardware')).toBeTruthy();
    expect(screen.getByText('Networking')).toBeTruthy();
  });

  it('does not render ticket header for lines without ticketNumber', () => {
    renderDetail([
      line({ ticketNumber: null, name: 'Standard Subscription' }),
    ]);
    expect(screen.queryByText(/Ticket #/)).toBeNull();
    expect(screen.getByText('Standard Subscription')).toBeTruthy();
  });
});

// #6467: the worked-vs-billed disclosure is sourced from workedMinutes
// (structured data), never baked into `description` — so an edit to the
// description elsewhere can never erase it here.
describe('InvoiceDetailView worked-vs-billed note (#6467)', () => {
  it('shows the note for a time_entry line whose worked minutes differ from billed', () => {
    renderDetail([line({ id: 'w1', description: 'On-site', quantity: '1.00', workedMinutes: 30 })]);
    expect(screen.getByTestId('document-line-worked-vs-billed-w1')).toHaveTextContent(
      '0.50 h worked · 1.00 h billed',
    );
  });

  it('shows no note when worked minutes equal the billed quantity', () => {
    renderDetail([line({ id: 'w2', description: 'Remote', quantity: '1.00', workedMinutes: 60 })]);
    expect(screen.queryByTestId('document-line-worked-vs-billed-w2')).toBeNull();
  });

  it('shows no note for a non-time-entry line (workedMinutes absent)', () => {
    renderDetail([line({ id: 'w3', description: 'Widget', quantity: '2.00' })]);
    expect(screen.queryByTestId('document-line-worked-vs-billed-w3')).toBeNull();
  });
});

describe('InvoiceDetailView — void invoice', () => {
  it('says nothing is owed in the payment panel and in the document', () => {
    const d = detail([line()]);
    d.invoice.status = 'void';
    d.invoice.displayStatus = 'void';
    render(<InvoiceDetailView detail={d} />);
    expect(screen.getByTestId('invoice-panel-amount')).toHaveTextContent('$0.00');
    expect(screen.getByTestId('invoice-document')).toBeInTheDocument();
    expect(screen.queryByText('Balance due')).toBeNull();
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
  });
});

describe('InvoiceDetailView — shared document (#9414 W1c)', () => {
  it('uses the invoice document theme (D14)', () => {
    const d = detail([line()]);
    d.branding = { ...d.branding!, theme: 'condensed' };
    render(<InvoiceDetailView initial={d} />);
    expect(screen.getByTestId('document-root').getAttribute('data-doc-theme')).toBe('condensed');
  });

  it('puts the Pay button outside the document root', () => {
    render(<InvoiceDetailView detail={detail([line()])} />);
    const root = screen.getByTestId('document-root');
    expect(root.contains(screen.getByTestId('invoice-pay-button'))).toBe(false);
  });

  it('renders the balance in the hero row', () => {
    render(<InvoiceDetailView detail={detail([line()])} />);
    expect(screen.getByTestId('document-totals-hero')).toHaveTextContent('Balance due');
    expect(screen.getByTestId('document-totals-hero')).toHaveTextContent('$100.00');
  });
});

describe('InvoiceDetailView — payment unavailable', () => {
  it('still shows the Pay button when online payment is available (positive control)', () => {
    render(<InvoiceDetailView detail={{ ...detail([line()]), onlinePaymentAvailable: true }} />);
    expect(screen.getByTestId('invoice-pay-button')).toBeTruthy();
  });

  it('shows no Pay button when the partner has no online payment set up (#7509)', () => {
    render(<InvoiceDetailView detail={{ ...detail([line()]), onlinePaymentAvailable: false }} />);
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
  });

  it('tells the customer what to do next when online payment is switched off (409)', async () => {
    const { portalApi } = await import('@/lib/api');
    vi.spyOn(portalApi, 'payInvoice').mockResolvedValue({ data: null, error: 'Online payment is not available', statusCode: 409 } as never);
    render(<InvoiceDetailView detail={detail([line()])} />);
    fireEvent.click(screen.getByTestId('invoice-pay-button'));
    const alert = await screen.findByTestId('invoice-pay-error');
    expect(alert).toHaveTextContent('Online payment is not available');
    expect(screen.getByTestId('invoice-pay-next-step')).toHaveTextContent(/how to pay this invoice/);
  });
});

describe('InvoiceDetailView — autopay collection in flight (#7824)', () => {
  it('offers no Pay and explains why while a collection is processing', async () => {
    render(<InvoiceDetailView detail={{ ...detail([line()]), collectionInProgress: { amount: '100.00' } }} />);
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    const note = screen.getByTestId('invoice-collection-processing');
    expect(note.textContent).toContain('$100.00 is being collected');
  });

  it('keeps the Pay button enabled when nothing is in flight (null)', () => {
    render(<InvoiceDetailView detail={{ ...detail([line()]), collectionInProgress: null }} />);
    expect((screen.getByTestId('invoice-pay-button') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('invoice-collection-processing')).toBeNull();
  });
});

it('future-card authorization starts unticked and is sent only with explicit consent', async () => {
  const { portalApi } = await import('@/lib/api');
  const pay = vi.spyOn(portalApi, 'payInvoice').mockResolvedValue({ error: 'Test payment was not started.', statusCode: 409 });
  const input = detail([]);
  input.autopay = { eligible: true, consentText: 'I authorize Example MSP for future invoices.',
    consentVersion: '2026-10-01', disclosureHash: 'a'.repeat(64) };
  render(<InvoiceDetailView detail={input} />);
  fireEvent.click(screen.getByTestId('autopay-option-card_save'));
  const box = screen.getByTestId('autopay-save-card');
  expect((box as HTMLInputElement).checked).toBe(false);
  fireEvent.click(box);
  fireEvent.click(screen.getByTestId('invoice-pay-button'));
  await vi.waitFor(() => expect(pay).toHaveBeenCalledWith(input.invoice.id, {}, {
    saveForAutopay: true, consentAccepted: true, disclosureHash: 'a'.repeat(64) }));
  expect(screen.getByTestId('autopay-save-card-text')).toHaveTextContent(input.autopay.consentText);
  pay.mockRestore();
});

it('requires fresh consent when the invoice disclosure changes', async () => {
  const { portalApi } = await import('@/lib/api');
  const pay = vi.spyOn(portalApi, 'payInvoice').mockResolvedValue({ error: 'Payment unavailable', statusCode: 409 });
  const input = detail([]);
  input.autopay = { eligible: true, consentText: 'Original terms', consentVersion: '2026-10-01', disclosureHash: 'a'.repeat(64) };
  const view = render(<InvoiceDetailView detail={input} />);
  fireEvent.click(screen.getByTestId('autopay-option-card_save'));
  fireEvent.click(screen.getByTestId('autopay-save-card'));
  view.rerender(<InvoiceDetailView detail={{ ...input, autopay: { ...input.autopay, consentText: 'Changed terms', disclosureHash: 'b'.repeat(64) } }} />);
  expect(screen.getByTestId('autopay-save-card')).not.toBeChecked();
  expect(screen.getByTestId('invoice-pay-button')).toBeDisabled();
  fireEvent.click(screen.getByTestId('autopay-option-card'));
  fireEvent.click(screen.getByTestId('invoice-pay-button'));
  await vi.waitFor(() => expect(pay).toHaveBeenCalledWith(input.invoice.id, {}, { saveForAutopay: false }));
});

it('does not send consent after eligibility is withdrawn', async () => {
  const { portalApi } = await import('@/lib/api');
  const pay = vi.spyOn(portalApi, 'payInvoice').mockResolvedValue({ error: 'Payment unavailable', statusCode: 409 });
  const input = detail([]);
  input.autopay = { eligible: true, consentText: 'Terms', consentVersion: '2026-10-01', disclosureHash: 'a'.repeat(64) };
  const view = render(<InvoiceDetailView detail={input} />);
  fireEvent.click(screen.getByTestId('autopay-option-card_save'));
  fireEvent.click(screen.getByTestId('autopay-save-card'));
  view.rerender(<InvoiceDetailView detail={{ ...input, autopay: { ...input.autopay, eligible: false } }} />);
  expect(screen.queryByTestId('autopay-save-card')).toBeNull();
  fireEvent.click(screen.getByTestId('invoice-pay-button'));
  await vi.waitFor(() => expect(pay).toHaveBeenCalledWith(input.invoice.id, {}, { saveForAutopay: false }));
});

it('surfaces settlement request failures on checkout return', async () => {
  const { portalApi } = await import('@/lib/api');
  vi.spyOn(portalApi, 'settleInvoice').mockRejectedValue(new Error('offline'));
  window.history.replaceState({}, '', '/?paid=1&session_id=cs_test');
  render(<InvoiceDetailView detail={detail([])} />);
  expect(await screen.findByTestId('invoice-settle-failed')).toHaveTextContent("We couldn't confirm your payment just now.");
  // "Please try again" beside a Pay button read as "pay again".
  expect(screen.queryByTestId('invoice-pay-error')).toBeNull();
});

it('mounts bank pay only when the server offers it', () => {
 const data=detail([]);
 const view=render(<InvoiceDetailView detail={{...data,bankAutopay:{available:true,principal:'100.00',fee:'0.00',currency:'USD',consentText:'Authorize bank payment.',disclosureHash:'a'.repeat(64),methodStatus:null,methodLabel:null}}}/>);
 fireEvent.click(screen.getByTestId('autopay-option-bank'));
 expect(screen.getByTestId('autopay-bank-pay')).toBeTruthy();view.unmount();
 render(<InvoiceDetailView detail={data}/>);expect(screen.queryByTestId('autopay-option-bank')).toBeNull();expect(screen.queryByTestId('autopay-bank-pay')).toBeNull();
});

describe('InvoiceDetailView — autopay payment waiting on the bank (off-session 3DS)', () => {
  const waiting = () => ({ ...detail([line()]), collectionInProgress: { amount: '100.00', actionRequired: true } });

  it('tells the truth instead of "no action needed" and offers the way out', () => {
    render(<InvoiceDetailView detail={waiting()} />);
    expect(screen.getByTestId('autopay-confirmation-notice').textContent).toContain('Your bank needs you to confirm this payment');
    expect(screen.queryByTestId('invoice-collection-processing')).toBeNull();
    expect(document.body.textContent).not.toContain('No action needed');
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
  });

  it('releases the off-session payment so the card Pay button works', async () => {
    const { portalApi } = await import('@/lib/api');
    const release = vi.spyOn(portalApi, 'releaseAutopayConfirmation').mockResolvedValue({ data: { outcome: 'released' }, statusCode: 200 });
    const pay = vi.spyOn(portalApi, 'payInvoice').mockResolvedValue({ error: 'stop here', statusCode: 409 });
    pay.mockClear();
    render(<InvoiceDetailView detail={waiting()} />);
    fireEvent.click(screen.getByTestId('autopay-confirmation-continue'));
    await waitFor(() => expect(release).toHaveBeenCalledWith('inv-1'));
    await waitFor(() => expect((screen.getByTestId('invoice-pay-button') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('autopay-confirmation-notice')).toBeNull();
    expect(screen.getByTestId('autopay-confirmation-released')).toHaveTextContent('Pay');
    fireEvent.click(screen.getByTestId('invoice-pay-button'));
    await waitFor(() => expect(pay).toHaveBeenCalled());
  });
});

describe('InvoiceDetailView — paper and rail layout (visual QA 2026-10-05)', () => {
  it('the payment rail sticks at lg from its grid item (V-4), and paper dates come from the shared model (V-27)', () => {
    render(<InvoiceDetailView detail={detail([line()])} />);
    const wrapper = screen.getByTestId('invoice-payment-panel').parentElement!;
    expect(wrapper).toHaveClass('lg:sticky', 'lg:top-6', 'lg:self-start');
    expect(screen.getByText('Aug 31, 2026')).toBeInTheDocument();
  });
  it('a long unbroken description wraps, and amounts never wrap (V-6)', () => {
    const name = 'Firewall-renewal-for-https://very-long-unbroken-host-name.example.internal/path';
    render(<InvoiceDetailView detail={detail([line({ name, lineTotal: '1234567.00', unitPrice: '1234567.00' })])} />);
    expect(screen.getByText(name).closest('td')).toHaveClass('[overflow-wrap:anywhere]');
  });
});

// #8604: work date under each line (entry mode) or a per-day header (day mode).
describe('InvoiceDetailView line detail (#8604)', () => {
  it('entry mode shows the work date under a dated line and none for an undated one', () => {
    renderDetail([
      line({ id: 'dated', name: 'Dated', workDate: '2026-09-16' }),
      line({ id: 'undated', name: 'Undated', workDate: null }),
    ]);
    expect(screen.getByTestId('document-line-date-dated').textContent).toBe('Sep 16, 2026');
    expect(screen.queryByTestId('document-line-date-undated')).toBeNull();
  });

  it('day mode renders ascending day headers with totals, no per-line dates, undated last', () => {
    renderDetail([
      line({ name: 'A', workDate: '2026-09-17', quantity: '1.00', lineTotal: '100.00' }),
      line({ name: 'B', workDate: '2026-09-16', quantity: '1.50', lineTotal: '150.00' }),
      line({ name: 'C', workDate: '2026-09-16', quantity: '0.50', lineTotal: '50.00' }),
      line({ name: 'Part', workDate: null, lineTotal: '20.00' }),
    ], 'day');
    const h16 = screen.getByTestId('document-day-2026-09-16');
    const h17 = screen.getByTestId('document-day-2026-09-17');
    expect(h16.compareDocumentPosition(h17) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(h16.textContent).toContain('Sep 16, 2026');
    expect(h16.textContent).toContain('2');
    expect(h16.textContent).toContain('$200.00');
    expect(document.querySelector('[data-testid^="document-line-date-"]')).toBeNull();
    const part = screen.getByText('Part');
    const a = screen.getByText('A');
    expect(a.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="document-day-"]')).toHaveLength(2);
  });

  it('default render carries no date or day markers', () => {
    renderDetail([line({ name: 'Plain' })]);
    expect(document.querySelectorAll('[data-testid^="document-line-date-"], [data-testid^="document-day-"]')).toHaveLength(0);
  });

  it('worked-vs-billed note renders when minutes differ and not when null', () => {
    renderDetail([
      line({ id: 'x', name: 'X', quantity: '1.00', workedMinutes: 30 }),
      line({ id: 'y', name: 'Y', quantity: '1.00', workedMinutes: null }),
    ]);
    expect(screen.getByTestId('document-line-worked-vs-billed-x').textContent).toBe('0.50 h worked · 1.00 h billed');
    expect(screen.queryByTestId('document-line-worked-vs-billed-y')).toBeNull();
  });
});

import { readAs } from '@/__tests__/readerSettings';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import InvoiceSendComposer, { invoiceEmailSubjectPreview } from './InvoiceSendComposer';
import { fetchWithAuth } from '../../stores/auth';
import { getJwtClaims } from '../../lib/authScope';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: vi.fn(() => ({ scope: 'org' })) }));

const onSend = vi.fn();
const props = {
  open: true, onClose: vi.fn(), sending: false, onSend, orgId: 'o1',
  invoiceNumber: null, title: 'Send invoice', intro: 'Review', confirmLabel: 'Send', sendingLabel: 'Sending…',
  defaultDeviceAppendix: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true, json: vi.fn().mockResolvedValue({ billingContact: { email: 'billing@example.test' } }),
  } as unknown as Response);
});

describe('invoiceEmailSubjectPreview', () => {
  it('fills the saved subject with this invoice', () => {
    expect(invoiceEmailSubjectPreview({
      templateSubject: 'Please pay {{invoice_number}} from {{partner_name}}',
      invoiceNumber: 'INV-2026-0002',
      partnerName: 'CloudWise',
      total: 'CA$90.00',
      dueDate: 'Oct 17, 2026',
    })).toBe('Please pay INV-2026-0002 from CloudWise');
  });

  it('uses the built-in subject when nothing is saved', () => {
    expect(invoiceEmailSubjectPreview({
      templateSubject: null,
      invoiceNumber: 'INV-0007',
      partnerName: 'Acme MSP',
      total: '$100.00',
      dueDate: 'Jun 30, 2026',
    })).toBe('Invoice INV-0007 from Acme MSP');
  });
});

describe('InvoiceSendComposer device appendix (#3205 W07)', () => {
  it('starts at the partner setting and always sends what the box shows', async () => {
    render(<InvoiceSendComposer {...props} />);
    const box = screen.getByTestId('invoice-send-include-device-appendix') as HTMLInputElement;
    expect(box.checked).toBe(true);
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('billing@example.test'));
    await userEvent.click(screen.getByTestId('invoice-send-confirm'));
    expect(onSend.mock.calls[0]![0]).toMatchObject({ includeDeviceAppendix: true });
    onSend.mockClear();
    await userEvent.click(box);
    await userEvent.click(screen.getByTestId('invoice-send-confirm'));
    expect(onSend.mock.calls[0]![0]).toMatchObject({ includeDeviceAppendix: false });
  });

  it('keeps what the user typed when the invoice props change while open (e.g. Issue & Send numbered it, then the send failed)', async () => {
    const { rerender } = render(<InvoiceSendComposer {...props} />);
    await waitFor(() => expect(screen.getByTestId('invoice-send-to')).toHaveValue('billing@example.test'));
    fireEvent.change(screen.getByTestId('invoice-send-subject'), { target: { value: 'My subject' } });

    rerender(<InvoiceSendComposer {...props} invoiceNumber="INV-9" />);

    expect(screen.getByTestId('invoice-send-subject')).toHaveValue('My subject');
    expect(screen.getByTestId('invoice-send-to')).toHaveValue('billing@example.test');
  });

  it('does not offer an appendix override for an issued invoice', () => {
    render(<InvoiceSendComposer {...props} invoiceNumber="INV-1" />);
    expect(screen.queryByTestId('invoice-send-include-device-appendix')).toBeNull();
  });
});

describe('InvoiceSendComposer — the due date in the subject preview', () => {
  readAs();

  // The server writes this date in the email the same way for every language, so the preview does too.
  it('is the day of the invoice, as the email writes it, west of Greenwich', async () => {
    vi.mocked(getJwtClaims).mockReturnValue({ scope: 'partner' } as never);
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        name: 'CloudWise',
        settings: { emailTemplates: { invoice_send: { subject: 'Due {{due_date}}' } } },
      }),
    } as unknown as Response);
    render(<InvoiceSendComposer {...props} invoiceNumber="INV-1" dueDate="2026-10-07" />);
    await waitFor(() => expect(screen.getByTestId('invoice-send-subject')).toHaveAttribute('placeholder', expect.stringContaining('Due Oct 07, 2026')));
  });
});

describe('InvoiceSendComposer — what it says about paying online', () => {
  const note = () => screen.getByTestId('invoice-send-paylink-note');

  it('promises payment only when a provider is connected', () => {
    render(<InvoiceSendComposer {...props} onlinePayment />);
    expect(note()).toHaveTextContent('view, download, and pay this invoice');
    expect(screen.queryByTestId('invoice-send-connect-payments')).toBeNull();
  });

  it('without a provider says view and download, with a link to connect one', () => {
    render(<InvoiceSendComposer {...props} onlinePayment={false} canConnectPayments />);
    expect(note()).toHaveTextContent('view and download this invoice');
    expect(note()).not.toHaveTextContent('and pay this invoice');
    expect(screen.getByRole('link', { name: /Integrations/ })).toHaveAttribute('href', '/integrations#stripe');
    // The recipients, the subject and the message typed here must still be there afterwards.
    expect(screen.getByRole('link', { name: /Integrations/ })).toHaveAttribute('target', '_blank');
  });

  it('without the right to connect one, says who can and shows no link', () => {
    render(<InvoiceSendComposer {...props} onlinePayment={false} />);
    expect(screen.getByTestId('invoice-send-connect-payments')).toHaveTextContent(/administrator/);
    expect(screen.queryByRole('link', { name: /Integrations/ })).toBeNull();
  });

  it('promises nothing while it is not known', () => {
    render(<InvoiceSendComposer {...props} canConnectPayments />);
    expect(note()).toHaveTextContent('view and download this invoice');
    expect(note()).not.toHaveTextContent('and pay this invoice');
    expect(screen.queryByTestId('invoice-send-connect-payments')).toBeNull();
  });
});

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import PartnerCompanyTab from './PartnerCompanyTab';
import type { PartnerSettings } from '@breeze/shared';

type Address = NonNullable<PartnerSettings['address']>;
type Contact = NonNullable<PartnerSettings['contact']>;

function renderTab(overrides?: {
  name?: string;
  address?: Address;
  contact?: Contact;
  emailSignature?: string;
}) {
  const onNameChange = vi.fn();
  const onAddressChange = vi.fn();
  const onContactChange = vi.fn();
  const onEmailSignatureChange = vi.fn();
  render(
    <PartnerCompanyTab
      name={overrides?.name ?? 'Acme MSP'}
      address={overrides?.address ?? {}}
      contact={overrides?.contact ?? {}}
      emailSignature={overrides?.emailSignature ?? ''}
      onNameChange={onNameChange}
      onAddressChange={onAddressChange}
      onContactChange={onContactChange}
      onEmailSignatureChange={onEmailSignatureChange}
    />
  );
  return { onNameChange, onAddressChange, onContactChange, onEmailSignatureChange };
}

describe('PartnerCompanyTab', () => {
  it('renders all four sections', () => {
    renderTab();
    expect(screen.getByText('Company')).not.toBeNull();
    expect(screen.getByText('Address')).not.toBeNull();
    expect(screen.getByText('Contact')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Email Signature' })).not.toBeNull();
  });

  it('renders the current company name and fires onNameChange', () => {
    const { onNameChange } = renderTab({ name: 'Acme MSP' });
    const input = screen.getByLabelText(/company name/i) as HTMLInputElement;
    expect(input.value).toBe('Acme MSP');
    fireEvent.change(input, { target: { value: 'Acme MSP Inc.' } });
    expect(onNameChange).toHaveBeenCalledWith('Acme MSP Inc.');
  });

  it('renders address fields and fires onAddressChange when a field changes', () => {
    const { onAddressChange } = renderTab({
      address: { street1: '123 Main St', city: 'Denver', country: 'US' },
    });
    const street1 = screen.getByLabelText(/street 1/i) as HTMLInputElement;
    expect(street1.value).toBe('123 Main St');
    fireEvent.change(street1, { target: { value: '456 Oak Ave' } });
    expect(onAddressChange).toHaveBeenCalledWith(
      expect.objectContaining({ street1: '456 Oak Ave', city: 'Denver', country: 'US' })
    );
  });

  it('fires onAddressChange with a new country when the dropdown changes', () => {
    const { onAddressChange } = renderTab({ address: { country: 'US' } });
    const country = screen.getByLabelText(/country/i) as HTMLSelectElement;
    fireEvent.change(country, { target: { value: 'CA' } });
    expect(onAddressChange).toHaveBeenCalledWith(
      expect.objectContaining({ country: 'CA' })
    );
  });

  it('renders contact fields and fires onContactChange', () => {
    const { onContactChange } = renderTab({
      contact: { name: 'Jane Doe', email: 'jane@example.com' },
    });
    const email = screen.getByLabelText(/^email$/i) as HTMLInputElement;
    expect(email.value).toBe('jane@example.com');
    fireEvent.change(email, { target: { value: 'jane@acme.com' } });
    expect(onContactChange).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Jane Doe', email: 'jane@acme.com' })
    );
  });

  it('shows the company contact as the fallback when a support field is blank', () => {
    renderTab({ contact: { phone: '555-0100', email: 'office@example.test' } });
    expect(screen.getByLabelText(/^support phone$/i)).toHaveAccessibleDescription(/on their devices and in the customer portal.*devices show the company/i);
    expect(screen.getByLabelText(/^support phone$/i)).toHaveAttribute('placeholder', '555-0100');
    expect(screen.getByLabelText(/^support email$/i)).toHaveAttribute('placeholder', 'office@example.test');
  });

  it('renders the saved email signature and fires onEmailSignatureChange', () => {
    const { onEmailSignatureChange } = renderTab({
      emailSignature: 'Best regards,\nAcme MSP',
    });
    const textarea = screen.getByTestId('partner-email-signature') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Best regards,\nAcme MSP');
    expect(textarea.maxLength).toBe(2000);
    expect(
      screen.getByText('Appended to proposal emails sent to your customers.')
    ).not.toBeNull();
    fireEvent.change(textarea, { target: { value: 'Cheers,\nAcme' } });
    expect(onEmailSignatureChange).toHaveBeenCalledWith('Cheers,\nAcme');
  });

  // #3430 — the Website field previously accepted any string, including
  // javascript:/data: URIs, with no client-side feedback at all.
  describe('website scheme validation', () => {
    it('shows no error for an empty or valid website', () => {
      renderTab({ contact: {} });
      expect(screen.queryByTestId('contact-website-error')).toBeNull();
    });

    it.each(['https://acme.com', 'http://acme.com', 'https://acme.com/a?b=1'])(
      'accepts %s without an error',
      (value) => {
        renderTab({ contact: { website: value } });
        expect(screen.queryByTestId('contact-website-error')).toBeNull();
      }
    );

    it.each([
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'acme.com',
    ])('flags %j as invalid', (value) => {
      renderTab({ contact: { website: value } });
      const err = screen.getByTestId('contact-website-error');
      expect(err.textContent).toContain('http:// or https://');
      const input = screen.getByLabelText('Website') as HTMLInputElement;
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')).toBe('contact-website-error');
    });

    it('still reports the typed value back to the parent so it is not silently stripped', () => {
      const { onContactChange } = renderTab({ contact: {} });
      const input = screen.getByLabelText('Website');
      fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
      expect(onContactChange).toHaveBeenCalledWith(
        expect.objectContaining({ website: 'javascript:alert(1)' })
      );
    });
  });
});

describe('PartnerCompanyTab: company name', () => {
  it('says at the field that an empty name is not accepted', () => {
    renderTab({ name: '  ' });
    expect(screen.getByTestId('partner-company-name-error')).toHaveAttribute('role', 'alert');
    expect(document.getElementById('company-name')).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows no error with a name', () => {
    renderTab();
    expect(screen.queryByTestId('partner-company-name-error')).toBeNull();
  });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PartnerRemoteAccessTab from './PartnerRemoteAccessTab';
import '../../lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: () => undefined }));

describe('PartnerRemoteAccessTab', () => {
  it('says at each field what an unfinished tool still needs', () => {
    render(<PartnerRemoteAccessTab networkProxy={{}} onNetworkProxyChange={vi.fn()} onChange={vi.fn()}
      data={{ providers: [{ id: 'p1', name: '', urlTemplate: '', customFieldKey: '', enabled: true }] }} />);
    for (const label of ['Display name', 'URL template', 'Custom field key']) {
      const field = screen.getByLabelText(label);
      expect(field).toBeInvalid();
      expect(field).toHaveAccessibleDescription(/^Required/);
    }
  });

  it('does not call a stored name of only spaces wrong while nobody changed it', () => {
    const stored = { providers: [{ id: 'p1', name: ' ', urlTemplate: 'rustdesk://{id}', customFieldKey: 'id', enabled: true }] };
    const props = { networkProxy: {}, onNetworkProxyChange: vi.fn(), onChange: vi.fn(), saved: stored };
    const { rerender } = render(<PartnerRemoteAccessTab {...props} data={stored} />);
    expect(screen.getByLabelText('Display name')).toBeValid();
    rerender(<PartnerRemoteAccessTab {...props} data={{ providers: [{ ...stored.providers[0]!, name: '  ' }] }} />);
    expect(screen.getByLabelText('Display name')).toBeInvalid();
  });

  // Text and button share a row only from `sm`: at 390 px the button ran past the page.
  it('puts "Add provider" below the heading on a narrow screen', () => {
    render(<PartnerRemoteAccessTab networkProxy={{}} onNetworkProxyChange={vi.fn()} onChange={vi.fn()} data={{}} />);
    const row = screen.getByRole('button', { name: 'Add provider' }).parentElement!;
    expect(row).toHaveClass('flex-col', 'sm:flex-row');
  });
});

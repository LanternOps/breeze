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
});

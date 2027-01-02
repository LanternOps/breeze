import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ElevationRequest } from './types';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import PamRevokeModal from './PamRevokeModal';

const request: ElevationRequest = {
  id: 'er-1',
  orgId: 'org-1',
  deviceId: 'dev-1',
  deviceHostname: 'WS-001',
  flowType: 'uac_intercept',
  subjectUsername: 'device-user',
  reason: 'Install printer driver',
  status: 'approved',
  requestedAt: '2026-06-14T12:00:00.000Z',
};

describe('PamRevokeModal device name (#14760)', () => {
  it.each([
    ['the display name with the hostname beside it', { deviceDisplayName: 'Front Desk PC' }, 'Front Desk PC (WS-001)'],
    ['the hostname alone without a display name', { deviceDisplayName: null }, 'WS-001'],
    ['the id when neither is known', { deviceHostname: null }, 'dev-1'],
  ])('shows %s', (_case, over, expected) => {
    render(<PamRevokeModal request={{ ...request, ...over }} onClose={() => {}} onActioned={() => {}} />);
    expect(screen.getByText(expected)).toBeInTheDocument();
  });
});

describe('PamRevokeModal asks before it closes', () => {
  const window = (onClose = vi.fn()) => ({ named: 'Revoke active elevation', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) });
  const type = () => fireEvent.change(screen.getByTestId('pam-revoke-reason'), { target: { value: 'No longer needed' } });

  it('with a typed reason, and not without one', async () => {
    const w = window();
    render(<PamRevokeModal request={request} onClose={w.onClose} onActioned={() => {}} />);
    expectClosesFreely(w);
    type();
    await expectAsks(w);
  });

  it('stays while it is sent, and keeps the reason after a refusal', async () => {
    const w = window();
    let answer = (_: Response) => {};
    vi.mocked(fetchWithAuth).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<PamRevokeModal request={request} onClose={w.onClose} onActioned={() => {}} />);
    type();
    fireEvent.click(screen.getByTestId('pam-revoke-submit'));
    expectStays(w);
    await act(async () => answer(new Response('{"error":"No"}', { status: 500 })));
    expect(screen.getByTestId('pam-revoke-reason')).toHaveValue('No longer needed');
    await expectAsks(w);
  });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ElevationRequest } from './types';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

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

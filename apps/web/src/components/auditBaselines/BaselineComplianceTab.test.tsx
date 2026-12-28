import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({
    totalDevices: 5, compliant: 3, nonCompliant: 2, averageScore: 80,
    baselines: [{ baselineId: 'b1', baselineName: 'Windows audit', osType: 'windows', total: 5, compliant: 3, nonCompliant: 2, averageScore: 80 }],
  }), { status: 200 })),
}));

import BaselineComplianceTab from './BaselineComplianceTab';

describe('BaselineComplianceTab', () => {
  it('shows the counts and offers no filter: the server lists no devices to filter', async () => {
    render(<BaselineComplianceTab baseline={{
      id: 'b1', orgId: 'org-1', name: 'Windows audit', osType: 'windows', profile: 'cis_l1', settings: {}, isActive: true,
      createdBy: null, createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);
    expect(await screen.findByText(/3 compliant and 2 non-compliant/)).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});

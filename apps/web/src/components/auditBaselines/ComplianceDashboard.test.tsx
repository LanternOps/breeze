import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ totalDevices: 4, compliant: 3, nonCompliant: 1, averageScore: 80, baselines: [] }), { status: 200 })),
}));

import ComplianceDashboard from './ComplianceDashboard';

// The answer has one result for each device and baseline, so its total is no number of devices.
it('does not call the number of results a number of devices', async () => {
  render(<ComplianceDashboard />);
  expect(await screen.findByText('One for each device and baseline')).toBeInTheDocument();
  expect(screen.queryByText('Devices Evaluated')).toBeNull();
});

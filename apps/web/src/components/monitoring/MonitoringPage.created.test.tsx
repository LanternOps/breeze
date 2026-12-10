import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// #11824: a manual asset starts unmonitored, so the default "monitored"
// list hid it and the page never re-read it. After a create the Assets list
// remounts (a fresh read) showing all assets.
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
let mounts = 0;
vi.mock('./MonitoringAssetsDashboard', async () => {
  const { useEffect } = await import('react');
  return {
    default: ({ showAllInitially }: { showAllInitially?: boolean }) => {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <div data-testid="assets-tab" data-show-all={String(!!showAllInitially)} />;
    },
  };
});
vi.mock('../devices/AddNetworkAssetModal', () => ({
  default: ({ onCreated }: { onCreated?: (id: string) => void }) => (
    <button type="button" data-testid="stand-in-created" onClick={() => onCreated?.('asset-new')}>
      created
    </button>
  ),
}));
vi.mock('../monitors/NetworkMonitorList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateEditor', () => ({ default: () => null }));

import MonitoringPage from './MonitoringPage';

describe('MonitoringPage — after Add network asset (#11824)', () => {
  it('re-reads the Assets list showing all assets', () => {
    window.history.pushState({}, '', '/monitoring');
    render(<MonitoringPage />);
    expect(screen.getByTestId('assets-tab')).toHaveAttribute('data-show-all', 'false');
    const before = mounts;

    fireEvent.click(screen.getByTestId('stand-in-created'));

    expect(screen.getByTestId('assets-tab')).toHaveAttribute('data-show-all', 'true');
    expect(mounts).toBe(before + 1);
  });
});

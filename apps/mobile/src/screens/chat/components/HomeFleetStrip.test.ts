import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  summary: vi.fn(), findings: vi.fn(),
  state: { alerts: { alerts: [] as unknown[], lastFetched: 'now' as string | null } },
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('../screenHarness')).hooks,
}));
vi.mock('react-native', async () => ({
  AppState: (await import('../screenHarness')).appState, Pressable: 'Pressable', Text: 'Text', View: 'View',
}));
vi.mock('@react-navigation/native', async () => ({
  useFocusEffect: (await import('../screenHarness')).useFocusEffect, useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock('../../../theme', () => ({ useApprovalTheme: () => ({}), radii: {}, spacing: {}, type: {} }));
vi.mock('../../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));
vi.mock('../../../lib/errorReporting', () => ({ safeReportInternalError: vi.fn() }));
vi.mock('../../../components/FleetBar', () => ({ FleetBar: 'FleetBar' }));
vi.mock('../../../services/systems', () => ({ getMobileSummary: h.summary }));
vi.mock('../../../services/api', () => ({ getFleetFindingCounts: h.findings }));
vi.mock('../../../store', () => ({
  selectAlerts: (s: typeof h.state) => s.alerts.alerts,
  useAppSelector: (select: (s: unknown) => unknown) => select(h.state),
}));

import { appState, mount, refocus } from '../screenHarness';
import { HomeFleetStrip } from './HomeFleetStrip';

const summary = (online: number, active = 0) => ({
  devices: { total: 10, online, offline: 10 - online, maintenance: 0 },
  alerts: { total: active, active, acknowledged: 0, resolved: 0, critical: 0 },
});
let screen: ReturnType<typeof mount>;
beforeEach(() => {
  h.state = { alerts: { alerts: [], lastFetched: 'now' } };
  h.summary.mockReset().mockResolvedValue(summary(10));
  h.findings.mockReset().mockResolvedValue({ total: 0 });
});
afterEach(() => screen.unmount());
const open = async () => { screen = mount(() => HomeFleetStrip()); await screen.settle(); };

describe('HomeFleetStrip (M12)', () => {
  it('says no issues for three low alerts, as Systems does', async () => {
    h.summary.mockResolvedValue(summary(10, 3));
    h.state.alerts.alerts = ['low', 'low', 'low'].map((severity) => ({ severity, acknowledged: false }));
    await open();
    expect(screen.text()).toBe('10 online · 0 offline · no issues');
  });

  it('is read again when Home gets the focus and when the app comes back', async () => {
    await open();
    h.summary.mockResolvedValue(summary(8));
    refocus();
    await screen.settle();
    expect(screen.text()).toMatch(/^8 online · 2 offline/);
    h.summary.mockResolvedValue(summary(7));
    appState.go('background');
    appState.go('active');
    await screen.settle();
    expect(screen.text()).toMatch(/^7 online/);
  });

  it('an older read never replaces a newer one', async () => {
    let old!: (v: unknown) => void;
    h.summary.mockReturnValueOnce(new Promise((r) => { old = r; })).mockResolvedValueOnce(summary(8));
    await open();
    refocus();
    await screen.settle();
    old(summary(3));
    await screen.settle();
    expect(screen.text()).toMatch(/^8 online/);
  });

  it('hides when it cannot be read, and comes back with the next read', async () => {
    h.summary.mockRejectedValueOnce(new Error('offline'));
    await open();
    expect(screen.text()).toBe('');
    refocus();
    await screen.settle();
    expect(screen.text()).toMatch(/^10 online/);
  });
});

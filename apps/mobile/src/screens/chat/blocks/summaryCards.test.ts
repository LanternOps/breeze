import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()), ...(await import('../screenHarness')).hooks,
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-reanimated', () => ({ default: { View: 'Animated.View' }, FadeIn: {}, FadeOut: {} }));
vi.mock('../../../theme', () => ({ useApprovalTheme: () => ({}), palette: {}, spacing: {}, type: {} }));
vi.mock('../../../lib/motion', () => ({ haptic: { tap: vi.fn() } }));
vi.mock('./DeviceCard', () => ({ DeviceCard: 'DeviceCard' }));
vi.mock('./AlertCard', () => ({ AlertCard: 'AlertCard' }));

import { mount } from '../screenHarness';
import { AlertSummaryRow, alertCardState } from './AlertSummaryRow';
import { FleetStatusRow, fleetCardState } from './FleetStatusRow';

const devices = (...states: [string, number][]) =>
  states.flatMap(([status, n]) => Array.from({ length: n }, () => ({ status })));

describe('fleet card', () => {
  it('a part of the fleet says so and is never "all healthy"', () => {
    const { copy } = fleetCardState(devices(['online', 20]), 150);
    expect(copy).toBe('20 of 150 devices shown · all 20 online.');
    expect(copy).not.toMatch(/healthy/);
  });

  it('the whole fleet online is "all online": the card knows no alerts, so never "all healthy"', () => {
    expect(fleetCardState(devices(['online', 12]), 12).copy).toBe('12 devices · all online.');
  });

  it('names a device state as it is, not as an issue', () => {
    expect(fleetCardState(devices(['online', 10], ['offline', 3], ['maintenance', 1], ['updating', 2]), 16).copy).toBe(
      '16 devices · 3 offline · 1 in maintenance · 2 in another state.',
    );
    expect(fleetCardState(devices(['online', 17], ['offline', 3]), 150).copy).toBe('20 of 150 devices shown · 3 offline.');
  });

  it('paints offline amber, as Home and Systems do', () => {
    expect(fleetCardState(devices(['online', 7], ['offline', 3]), 10).segments).toEqual({
      healthy: 7, warning: 3, critical: 0,
    });
  });

  it('never claims fewer devices than it shows', () => {
    expect(fleetCardState(devices(['online', 5]), 0).copy).toBe('5 devices · all online.');
  });
});

describe('alert card', () => {
  const alerts = (...severities: string[]) => severities.map((severity) => ({ severity }));

  it('counts a high alert as a warning, as the pill in the header does', () => {
    const { copy, segments } = alertCardState(alerts('high', 'high', 'medium', 'low'), 4);
    expect(copy).toBe('4 alerts · 3 warning.');
    expect(segments).toEqual({ healthy: 1, warning: 3, critical: 0 });
  });

  it('shows both tiers', () => {
    expect(alertCardState(alerts('critical', 'high', 'info'), 3).copy).toBe('3 alerts · 1 critical · 1 warning.');
  });

  it('says when it shows a part', () => {
    expect(alertCardState(alerts('critical', 'high', 'info'), 40).copy).toBe('3 of 40 alerts shown · 1 critical · 1 warning.');
  });

  it('has nothing to add about low and info alerts', () => {
    expect(alertCardState(alerts('low', 'info', 'low'), 3).copy).toBe('3 alerts.');
  });
});

describe('the cards as they are drawn', () => {
  const drawn = (render: () => unknown) => mount(render).text();

  it('a fleet card of 20 out of 150 devices', () => {
    const text = drawn(() => FleetStatusRow({ devices: devices(['online', 20]), total: 150 }));
    expect(text).not.toMatch(/all healthy/);
    expect(text).toContain('20 of 150');
  });

  it('an alert card of two high alerts and a critical one', () => {
    const alerts = ['high', 'high', 'critical'].map((severity) => ({ severity }));
    expect(drawn(() => AlertSummaryRow({ alerts, total: 3 }))).toContain('1 critical · 2 warning');
  });
});

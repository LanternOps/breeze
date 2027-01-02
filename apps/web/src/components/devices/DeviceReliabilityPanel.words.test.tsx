import { i18n, loadLocale } from '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceReliabilityPanel from './DeviceReliabilityPanel';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [] } }),
}));
vi.mock('../../hooks/useMlFeatureFlags', () => ({
  useMlFeatureFlags: () => ({ flags: {}, loaded: true, error: null, isDisabled: () => false, reload: vi.fn() }),
}));

const driver = (factor: string, weight: number, lostPoints: number, evidence: Record<string, number>) =>
  ({ factor, label: factor, score: lostPoints > 0 ? 20 : 100, weight, lostPoints, evidence });

const show = async (drivers: unknown[], serviceFailureCount30d = 24) => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => url.endsWith('/baselines') ? { baselines: [] }
      : url.endsWith('/offenders') ? { offenders: { services: [], hardware: [], hangs: [] } }
        : {
          snapshot: {
            deviceId: 'dev-1', reliabilityScore: 44, trendDirection: 'stable', trendConfidence: 1, uptime30d: 94.2,
            crashCount30d: 4, hangCount30d: 1, serviceFailureCount30d, hardwareErrorCount30d: 2, mtbfHours: 72,
            topIssues: [], drivers, computedAt: '2026-06-18T12:00:00.000Z',
          },
        },
  }) as Response);
  render(<DeviceReliabilityPanel deviceId="dev-1" />);
  await screen.findByTestId('reliability-factors');
};
const row = (factor: string) => screen.getByTestId(`reliability-factor-${factor}`).textContent;

const faults = [
  driver('serviceFailures', 21, 17, { serviceFailureCount30d: 24, serviceFailureCount7d: 11, recoveredServiceCount30d: 1, selfServiceFailureCount30d: 3 }),
  driver('hangs', 21, 17, { hangCount30d: 1, unresolvedHangCount30d: 1 }),
  driver('hardwareErrors', 22, 18, { hardwareErrorCount30d: 2, criticalHardwareCount30d: 2 }),
  driver('crashes', 20, 0, { crashCount30d: 0 }),
  driver('uptime', 16, 13, { uptime90d: 88.6, uptime30d: 94.2 }),
];

describe('the words of the reliability panel', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says the evidence of each factor in German', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    await show(faults);
    expect(row('serviceFailures')).toContain('24 in 30 Tagen · 11 in den letzten 7 Tagen · 1 wiederhergestellt · 3 von Breeze-Diensten, nicht bewertet');
    expect(row('hangs')).toContain('1 in 30 Tagen · 1 ungelöst');
    expect(row('hardwareErrors')).toContain('2 in 30 Tagen · 2 kritisch');
    expect(row('crashes')).toContain('Keine in 30 Tagen');
    expect(row('uptime')).toMatch(/88,6\s?% in 90 Tagen \(bewerteter Zeitraum\) · 94,2\s?% in 30 Tagen/);
    expect(screen.getByTestId('reliability-uptime-window')).toHaveTextContent('Betriebszeit in 30 Tagen');
  });

  it('says the biggest drag and the list of causes in German', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    await show([faults[0], driver('uptime', 0, 0, { uptime30d: 94.2 })]);
    expect(screen.getByTestId('reliability-top-drag').parentElement!.parentElement).toHaveTextContent('Dienstausfälle · 24 in 30 Tagen');
    screen.getByTestId('reliability-offenders-toggle').click();
    expect(await screen.findByText('In den letzten 30 Tagen wurden keine fehlerhaften Dienste oder Komponenten erfasst.')).toBeInTheDocument();
  });

  it('bends the word after the number where the language does', async () => {
    await loadLocale('it-IT');
    await i18n.changeLanguage('it-IT');
    await show(faults);
    expect(row('hangs')).toContain('1 non risolto');
    expect(row('hardwareErrors')).toContain('2 critici');
    expect(row('serviceFailures')).toContain('1 ripristinato');
  });

  it('keeps the plural of a number that is shown as 999+', async () => {
    await loadLocale('it-IT');
    await i18n.changeLanguage('it-IT');
    await show([driver('hardwareErrors', 22, 18, { hardwareErrorCount30d: 1500, criticalHardwareCount30d: 1200 })]);
    expect(row('hardwareErrors')).toContain('999+ in 30 giorni · 999+ critici');
  });
});

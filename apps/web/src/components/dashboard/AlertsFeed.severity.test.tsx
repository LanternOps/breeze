import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import AlertsFeed from './AlertsFeed';
import { severityConfig } from '../alerts/alertConfig';
import { colorRgb, type Theme } from '../../testUtils/themeContrast';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertRow, AlertsFeedData, AlertsSummary, DeviceStats } from './types';

const COUNTED = ['critical', 'high', 'medium'] as const;
const COUNTS = { critical: 2, high: 13, medium: 7 };
const THEMES: Theme[] = ['light', 'dark'];

function loaded<T>(data: T): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const summary: AlertsSummary = {
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  openBySeverity: { ...COUNTS, low: 0, info: 0 },
  byStatus: { active: 22, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
  total: 22,
};

const devices: DeviceStats = {
  total: 40,
  online: 25,
  offline: 15,
  byStatus: { online: 25, offline: 15 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};

const row = (severity: string): AlertRow => ({
  id: severity,
  title: `${severity} alert`,
  severity,
  status: 'active',
  deviceId: 'd1',
  deviceHostname: 'SRV-01',
  orgId: 'org-1',
  orgName: 'Example organization',
  createdAt: '2026-09-16T00:00:00.000Z',
  triggeredAt: '2026-09-16T00:00:00.000Z',
});

function renderFeed(severities: string[] = []) {
  return render(
    <AlertsFeed
      alerts={loaded<AlertsFeedData>({ rows: severities.map(row), total: severities.length })}
      summary={loaded(summary)}
      devices={loaded(devices)}
      showOrg
      onRetry={() => {}}
    />,
  );
}

const metric = (container: HTMLElement, severity: string) =>
  container.querySelector<HTMLElement>(`[data-metric="alerts.${severity}Count"]`)!;

const dotClass = (container: HTMLElement, severity: string) => {
  const dot = metric(container, severity).parentElement!.querySelector('[aria-hidden="true"].rounded-full')!;
  return [...dot.classList].find((name) => name.startsWith('bg-'))!;
};

/** The painted colour, so two class names for one value count as the same. */
const painted = (theme: Theme, className: string) => {
  const rgb = colorRgb(theme, className.replace(/^bg-/, ''));
  expect(rgb, `${className} (${theme})`).not.toBeNull();
  return rgb!.map((channel) => Math.round(channel * 255)).join(',');
};

describe('AlertsFeed severities', () => {
  it.each(THEMES)('gives critical, high and medium three different dot colours in the %s theme', (theme) => {
    const { container } = renderFeed();
    const colours = COUNTED.map((severity) => painted(theme, dotClass(container, severity)));
    expect(new Set(colours).size).toBe(3);
  });

  it.each(COUNTED)('takes the %s dot from the Alerts page', (severity) => {
    const { container } = renderFeed();
    expect(dotClass(container, severity)).toBe(severityConfig[severity].dotColor);
  });

  it.each([
    ['en', { critical: 'Critical', high: 'High', medium: 'Medium' }],
    ['de-DE', { critical: 'Kritisch', high: 'Hoch', medium: 'Mittel' }],
  ] as const)('shows the name of each severity beside its count (%s)', async (language, names) => {
    const before = i18n.language;
    await loadLocale(language);
    await i18n.changeLanguage(language);
    try {
      const { container } = renderFeed();
      for (const severity of COUNTED) {
        const name = names[severity];
        const entry = metric(container, severity).parentElement!;
        const label = within(entry).getByText(new RegExp(name));
        expect(label.closest('.sr-only')).toBeNull();
        expect(label.closest('.truncate')).toBeNull();
        expect(metric(container, severity).textContent).toBe(`${name} ${COUNTS[severity]}`);
      }
    } finally {
      await i18n.changeLanguage(before);
    }
  });

  it('lets the severities wrap instead of overflowing the header', () => {
    const { container } = renderFeed();
    expect(metric(container, 'critical').parentElement!.parentElement).toHaveClass('flex-wrap');
  });

  it.each(['critical', 'high', 'medium', 'low', 'info'] as const)('draws the %s row chip in the Alerts page colours', (severity) => {
    const { container } = renderFeed([severity]);
    const icon = container.querySelector('svg.lucide.h-4.w-4')!;
    expect(screen.getByText(`${severity} alert`)).toBeInTheDocument();
    expect(icon).toHaveClass(...severityConfig[severity].color.split(' '));
    expect(icon.parentElement).toHaveClass(severityConfig[severity].bg);
  });
});

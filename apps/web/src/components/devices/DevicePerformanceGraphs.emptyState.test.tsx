/** Chart empty state replaces blank axes (#9029). */
import { i18n, loadLocale } from '@/lib/i18n';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? ResizeObserverStub;

import DevicePerformanceGraphs from './DevicePerformanceGraphs';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: any[]) => fetchWithAuth(...a) }));

const okJson = (payload: unknown) => ({ ok: true, json: () => Promise.resolve(payload) }) as Response;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe('DevicePerformanceGraphs empty state (#9029)', () => {
  beforeEach(() => {
    window.location.hash = '';
    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue(okJson({ data: [] }));
  });

  it('says there are no samples instead of drawing empty axes, at the chart height', async () => {
    render(<DevicePerformanceGraphs deviceId="dev-1" compact />);
    const empty = await screen.findByTestId('device-performance-empty');
    expect(empty).toHaveTextContent('No samples in the last 24 hours');
    expect(empty.className).toContain('h-36');
    expect(document.querySelector('.recharts-responsive-container')).toBeNull();
  });

  it('adds when an offline device was last seen', async () => {
    render(<DevicePerformanceGraphs deviceId="dev-1" offlineSince={minutesAgo(25)} />);
    const empty = await screen.findByTestId('device-performance-empty');
    expect(empty).toHaveTextContent('No samples in the last 24 hours');
    expect(empty).toHaveTextContent('Device offline · last seen 25 minutes ago');
    expect(empty.className).toContain('h-80');
  });
});

describe('the range of the performance chart', () => {
  beforeEach(() => {
    window.location.hash = '';
    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue(okJson({ data: [] }));
  });
  afterEach(async () => {
    window.location.hash = '';
    await act(async () => { await i18n.changeLanguage('en'); });
  });

  it('opens with the range of the address and writes another choice there', async () => {
    window.location.hash = '#performance&perfRange=7d';
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    expect(await screen.findByText('No samples in the last 7 days')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'true');
    expect(String(fetchWithAuth.mock.lastCall![0])).toContain('interval=1h');
    fireEvent.click(screen.getByRole('button', { name: '30d' }));
    expect(await screen.findByText('No samples in the last 30 days')).toBeInTheDocument();
    expect(window.location.hash).toBe('#performance&perfRange=30d');
  });

  it('leaves the address alone in the small chart of the Overview', async () => {
    window.location.hash = '#overview';
    render(<DevicePerformanceGraphs deviceId="dev-1" compact />);
    fireEvent.click(await screen.findByRole('button', { name: '7d' }));
    expect(await screen.findByText('No samples in the last 7 days')).toBeInTheDocument();
    expect(window.location.hash).toBe('#overview');
  });

  it('writes the ranges, the empty text and an error in the language of the page', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    const { unmount } = render(<DevicePerformanceGraphs deviceId="dev-1" />);
    expect(await screen.findByText('Keine Messwerte in den letzten 24 Stunden')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '7 Tage' })).toBeInTheDocument();
    unmount();
    fetchWithAuth.mockResolvedValue({ ok: false, status: 500 } as Response);
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    expect(await screen.findByText('Die Leistungsdaten konnten nicht geladen werden.')).toBeInTheDocument();
  });
});

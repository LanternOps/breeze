import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DevicePerformanceGraphs from './DevicePerformanceGraphs';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('./ProcessDrilldownPanel', () => ({ default: () => null }));

const point = (at: string, cpu: number) => ({
  timestamp: at, cpu, ram: 50, disk: 70, bandwidthInBps: 1000, bandwidthOutBps: 2000,
  diskActivityAvailable: true, diskReadBps: 10, diskWriteBps: 20, diskReadOps: 1, diskWriteOps: 1,
});
const box = (width: number, height: number) => ({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ data: [point('2026-08-29T18:00:00.000Z', 20), point('2026-08-29T19:00:00.000Z', 90)] }),
  } as Response);
  // What the charts measure on a wide screen; jsdom lays nothing out, and no one measures for the sheet.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('recharts-responsive-container') ? box(1566, 320) : box(0, 0);
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const charts = () => [...document.querySelectorAll('.recharts-wrapper > .recharts-surface')];
const widths = () => charts().map((chart) => Number(chart.getAttribute('width')));

describe('the charts of a device on paper', () => {
  it.each([false, true])('are drawn as wide as a sheet for the print, and as before after it (compact: %s)', async (compact) => {
    render(<DevicePerformanceGraphs deviceId="device-1" compact={compact} />);
    await screen.findByText('Network Bandwidth');
    await act(async () => {});
    expect(widths()).toEqual([1566, 1566, 1566]);
    // The browser takes its picture as soon as the event returns.
    fireEvent(window, new Event('beforeprint'));
    expect(widths()).toEqual([620, 620, 620]);
    fireEvent(window, new Event('afterprint'));
    expect(widths()).toEqual([1566, 1566, 1566]);
  });

  it('have their lines at once: a chart that is drawn anew does not begin an animation', async () => {
    render(<DevicePerformanceGraphs deviceId="device-1" />);
    await screen.findByText('Network Bandwidth');
    await act(async () => {});
    fireEvent(window, new Event('beforeprint'));
    const lines = [...document.querySelectorAll('.recharts-line-curve, .recharts-area-curve')];
    expect(lines).toHaveLength(7);
    for (const line of lines) expect(line).not.toHaveAttribute('stroke-dasharray');
    // An area is uncovered from the left by a mask while it is animated.
    expect(document.querySelectorAll('[id^="animationClipPath"]')).toHaveLength(0);
  });
});

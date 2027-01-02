import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { PatchComplianceSummaryBar, parseComplianceSummary } from './PatchComplianceSummaryBar';

const show = (data: Record<string, unknown>) => render(
  <PatchComplianceSummaryBar summary={parseComplianceSummary(data)} loading={false} exporting={false} canExport onExport={vi.fn()} onRefresh={vi.fn()} />,
);

describe('PatchComplianceSummaryBar', () => {
  it('shows the device percentage of the API, for every device in scope (#9791 C)', () => {
    show({ totalDevices: 450, compliantDevices: 300, devicePercent: 67 });
    expect(screen.getByTestId('patch-compliance-device-percent')).toHaveTextContent('67% compliant');
    expect(screen.getByText('300 of 450 scanned devices')).toBeInTheDocument();
  });

  it('derives the percentage from the counts when devicePercent is absent', () => {
    show({ totalDevices: 3, compliantDevices: 1 });
    expect(screen.getByText('33% compliant')).toBeInTheDocument();
  });

  it('claims no percentage of an empty fleet', () => {
    show({ totalDevices: 0, compliantDevices: 0, devicePercent: 0 });
    expect(screen.queryByTestId('patch-compliance-device-percent')).toBeNull();
  });

  it('gives the devices that were never scanned beside the percentage, not in it', () => {
    show({ totalDevices: 9, compliantDevices: 3, notScannedDevices: 5, devicePercent: 75 });
    expect(screen.getByTestId('patch-compliance-device-percent')).toHaveTextContent('75% compliant');
    expect(screen.getByText('3 of 4 scanned devices')).toBeInTheDocument();
    expect(screen.getByTestId('patch-compliance-not-scanned')).toHaveTextContent('5 devices not scanned');
  });

  it('claims no percentage when no device was scanned', () => {
    show({ totalDevices: 9, compliantDevices: 0, notScannedDevices: 9, devicePercent: null });
    expect(screen.queryByTestId('patch-compliance-device-percent')).toBeNull();
    expect(screen.getByTestId('patch-compliance-none-scanned')).toBeInTheDocument();
    expect(screen.getByTestId('patch-compliance-not-scanned')).toHaveTextContent('9 devices not scanned');
  });

  it('writes the numbers of a large company with their groups', () => {
    const { container } = show({
      totalDevices: 14000, compliantDevices: 9630, notScannedDevices: 1370, devicePercent: 76,
      containerImages: { stale: 0, current: 0, unknown: 2345 },
    });
    expect(container).toHaveTextContent('9,630 of 12,630 scanned devices');
    expect(container).toHaveTextContent('1,370 devices not scanned');
    expect(container).toHaveTextContent('3,000 have pending patches');
    expect(container).toHaveTextContent('2,345 container images not checked');
    expect(container).not.toHaveTextContent(/\d{4}/);
  });

  it('says how many container images were not checked (W06), and nothing without any', () => {
    const { unmount } = show({ totalDevices: 3, compliantDevices: 1, containerImages: { stale: 1, current: 0, unknown: 2 } });
    expect(screen.getByText('2 container images not checked')).toBeInTheDocument();
    unmount();
    show({ totalDevices: 3, compliantDevices: 2 });
    expect(screen.queryByText(/container image/)).toBeNull();
  });
});

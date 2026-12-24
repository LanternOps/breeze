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
    expect(screen.getByText('300 of 450 devices')).toBeInTheDocument();
  });

  it('derives the percentage from the counts when devicePercent is absent', () => {
    show({ totalDevices: 3, compliantDevices: 1 });
    expect(screen.getByText('33% compliant')).toBeInTheDocument();
  });

  it('claims no percentage of an empty fleet', () => {
    show({ totalDevices: 0, compliantDevices: 0, devicePercent: 0 });
    expect(screen.queryByTestId('patch-compliance-device-percent')).toBeNull();
  });

  it('says how many container images were not checked (W06), and nothing without any', () => {
    const { unmount } = show({ totalDevices: 3, compliantDevices: 1, containerImages: { stale: 1, current: 0, unknown: 2 } });
    expect(screen.getByText('2 container images not checked')).toBeInTheDocument();
    unmount();
    show({ totalDevices: 3, compliantDevices: 2 });
    expect(screen.queryByText(/container image/)).toBeNull();
  });
});

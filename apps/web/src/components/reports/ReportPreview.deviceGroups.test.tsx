import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReportPreview from './ReportPreview';
import { formatDateTime } from '@/lib/dateTimeFormat';

const dataWith = (deviceGroups: unknown[]) => ({
  type: 'device_inventory' as const,
  format: 'pdf',
  generatedAt: '2026-12-19T15:30:00.000Z',
  data: { rows: [{ hostname: 'a' }], rowCount: 1, deviceGroups } as never,
});

describe('ReportPreview device group line (#13138)', () => {
  it("shows 'Device group: <name>' and the evaluated time from data.deviceGroups through formatDateTime", () => {
    render(
      <ReportPreview
        timezone="UTC"
        data={dataWith([{ id: 'g1', name: 'Kiosks', owner: 'organization', evaluationState: 'current', evaluatedAt: '2026-12-19T10:04:00.000Z', static: false }])}
      />,
    );
    const line = screen.getByTestId('report-preview-device-group-g1');
    expect(line.textContent).toContain('Device group: Kiosks');
    expect(line.textContent).toContain(formatDateTime('2026-12-19T10:04:00.000Z', { timeZone: 'UTC' }));
  });

  it('says Static group and Evaluation pending', () => {
    render(
      <ReportPreview
        timezone="UTC"
        data={dataWith([
          { id: 's', name: 'Hand', owner: 'organization', evaluationState: 'current', evaluatedAt: null, static: true },
          { id: 'p', name: 'New', owner: 'partner', evaluationState: 'pending', evaluatedAt: null, static: false },
        ])}
      />,
    );
    expect(screen.getByTestId('report-preview-device-group-s').textContent).toMatch(/Static group/);
    expect(screen.getByTestId('report-preview-device-group-p').textContent).toMatch(/Evaluation pending/);
  });

  it('shows no group line when the report names none', () => {
    render(<ReportPreview timezone="UTC" data={dataWith([])} />);
    expect(screen.queryByTestId('report-preview-device-groups')).toBeNull();
  });
});

import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/lib/i18n';
import { FindingEvidence } from './FindingEvidence';
import type { FleetFindingMember } from '@/services/fleetFindings';

const members = [
  { deviceId: 'dev-1', hostname: 'host-1', displayName: 'Front desk' },
  { deviceId: 'dev-2', hostname: 'host-2', displayName: null },
] as FleetFindingMember[];
const value = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling!.textContent;

describe('FindingEvidence', () => {
  it('a metric anomaly: values with their names, each device with what was observed and what is usual', () => {
    render(<FindingEvidence kind="metric_anomaly_pattern" members={members} evidence={{
      totalDevices: 12, metricFamily: 'cpu', anomalyType: 'sustained_high', maxScore: 5.257,
      samples: [{ deviceId: 'dev-1', score: 5.257, observedValue: 97, baselineValue: 20, metricName: 'cpu_percent' }],
    }} />);
    expect(value('Devices')).toBe('12');
    expect(value('Metric')).toBe('CPU');
    expect(value('Pattern')).toBe('sustained high');
    expect(value('Highest score')).toBe('5.26');
    const row = screen.getByRole('link', { name: 'Front desk' }).closest('li')!;
    expect(row).toHaveTextContent('97.0% (usual 20.0%), score 5.26');
    expect(screen.getByText('1 of 12 devices as examples')).toBeInTheDocument();
    // The raw text is one click away, not on the page.
    expect(screen.getByTestId('finding-evidence-raw')).not.toHaveAttribute('open');
  });

  it('a log pattern: how often it occurred, in all and on each device', () => {
    render(<FindingEvidence kind="log_correlation" members={members} evidence={{
      totalDevices: 2, totalOccurrences: 1234,
      samples: [{ deviceId: 'dev-2', hostname: 'host-2', count: 1200 }, { deviceId: 'gone', hostname: 'old-host', count: 34 }],
    }} />);
    expect(value('Occurrences')).toBe('1,234');
    expect(screen.getByRole('link', { name: 'host-2' }).closest('li')).toHaveTextContent('1,200 occurrences');
    // No longer a device of this finding: its name, without a link.
    expect(screen.queryByRole('link', { name: 'old-host' })).toBeNull();
    expect(screen.getByText('old-host')).toBeInTheDocument();
  });

  it('low reliability: the limit and the score of each device', () => {
    render(<FindingEvidence kind="reliability_offenders" members={members} evidence={{
      totalDevices: 1, threshold: 70, samples: [{ deviceId: 'dev-1', reliabilityScore: 31 }],
    }} />);
    expect(value('Listed below a score of')).toBe('70');
    expect(screen.getByRole('link', { name: 'Front desk' }).closest('li')).toHaveTextContent('score 31');
  });

  it('the raw text is whole, however long', () => {
    const samples = Array.from({ length: 300 }, (_, i) => ({ deviceId: `dev-${i}`, reliabilityScore: i }));
    render(<FindingEvidence kind="reliability_offenders" members={[]} evidence={{ totalDevices: 300, threshold: 70, samples }} />);
    const raw = within(screen.getByTestId('finding-evidence-raw')).getByTestId('finding-evidence').textContent!;
    expect(raw.length).toBeGreaterThan(4000);
    expect(JSON.parse(raw).samples).toHaveLength(300);
  });

  it.each([
    ['an unknown form', { window: '7d', crashThreshold: 5 }],
    ['known names with values of another type', { totalDevices: 'many', samples: 'none' }],
    ['a list', ['a', 'b']],
  ])('%s stays raw text, in view', (_name, evidence) => {
    render(<FindingEvidence kind="reliability_offenders" members={[]} evidence={evidence} />);
    expect(screen.queryByTestId('finding-evidence-raw')).toBeNull();
    expect(JSON.parse(screen.getByTestId('finding-evidence').textContent!)).toEqual(evidence);
  });
});

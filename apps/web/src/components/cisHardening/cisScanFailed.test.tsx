import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CisComplianceRow from './CisComplianceRow';
import CisSummaryCards from './CisSummaryCards';
import type { CisSummary, ComplianceEntry } from './types';

const row = (result: Partial<ComplianceEntry['result']>) => {
  const entry: ComplianceEntry = {
    result: {
      id: 'r1', orgId: 'o', deviceId: 'd', baselineId: 'b', checkedAt: '2026-10-01T00:00:00.000Z',
      totalChecks: 1, passedChecks: 0, failedChecks: 1, score: null, findings: [], ...result,
    },
    baseline: { id: 'b', orgId: 'o', name: 'Windows L1', osType: 'windows', level: 'l1' },
    device: { id: 'd', hostname: 'pc-01', osType: 'windows', status: 'online' },
  };
  render(<table><tbody><CisComplianceRow entry={entry} /></tbody></table>);
  return screen.getByTestId('cis-compliance-row-r1');
};

describe('a CIS scan that measured nothing', () => {
  it('says that the scan failed and why, without a percentage or a failed check', () => {
    const line = row({
      scanFailure: { kind: 'failed', reason: 'command timed out' },
      findings: [{ checkId: 'collector.runtime', title: 'CIS collector execution', status: 'fail' }],
    });
    expect(line).toHaveTextContent('Scan failed');
    expect(line).toHaveTextContent('command timed out');
    expect(line).not.toHaveTextContent('%');
    fireEvent.click(line);
    expect(screen.queryByText('CIS collector execution')).toBeNull();
    expect(screen.queryByText('No failed findings.')).toBeNull();
  });

  it('says so when no check was evaluated', () => {
    expect(row({ totalChecks: 0, failedChecks: 0, scanFailure: { kind: 'nothing_evaluated', reason: null } }))
      .toHaveTextContent('The scan evaluated no check.');
  });

  it('keeps a real 0 %', () => {
    const line = row({ score: 0, totalChecks: 4, failedChecks: 4, scanFailure: null });
    expect(line).toHaveTextContent('0%');
    expect(line).not.toHaveTextContent('Scan failed');
  });

  it('counts the devices with a failed scan beside the failing ones', () => {
    const summary: CisSummary = { devicesAudited: 4, averageScore: 80, failingDevices: 2, compliantDevices: 2, scanFailedDevices: 3 };
    const { rerender } = render(<CisSummaryCards summary={summary} baselinesCount={1} pendingRemediations={0} />);
    expect(screen.getByTestId('cis-summary-failing-devices')).toHaveTextContent('2');
    expect(screen.getByTestId('cis-summary-scan-failed')).toHaveTextContent('Scan failed on 3 devices');
    rerender(<CisSummaryCards summary={{ ...summary, averageScore: null, devicesAudited: 0 }} baselinesCount={1} pendingRemediations={0} />);
    expect(screen.getByTestId('cis-summary-average-score')).toHaveTextContent('Scan failed');
    rerender(<CisSummaryCards summary={{ ...summary, scanFailedDevices: 0 }} baselinesCount={1} pendingRemediations={0} />);
    expect(screen.queryByTestId('cis-summary-scan-failed')).toBeNull();
  });
});

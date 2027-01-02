import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CisComplianceRow from './CisComplianceRow';
import type { CisFinding, ComplianceEntry } from './types';

// 9 checks in the order an agent might report them: 5 failed (#15933).
const findings: CisFinding[] = [
  'pass', 'fail', 'error', 'fail', 'not_applicable', 'fail', 'pass', 'fail', 'fail',
].map((status, i) => ({ checkId: `c${i}`, title: `Check ${i}`, severity: 'low', status }));

const open = (list: CisFinding[]) => {
  const entry: ComplianceEntry = {
    result: {
      id: 'r1', orgId: 'o', deviceId: 'd', baselineId: 'b', checkedAt: '2026-10-01T00:00:00.000Z',
      totalChecks: list.length, passedChecks: 2, failedChecks: 5, score: 29, findings: list,
    },
    baseline: { id: 'b', orgId: 'o', name: 'Windows L1', osType: 'windows', level: 'l1' },
    device: { id: 'd', hostname: 'pc-01', osType: 'windows', status: 'online' },
  };
  render(<table><tbody><CisComplianceRow entry={entry} /></tbody></table>);
  fireEvent.click(screen.getByTestId('cis-compliance-row-r1'));
};

const rows = () => screen.queryAllByTestId('cis-finding');
const statuses = () => rows().map((r) => r.firstElementChild?.textContent);

describe('an expanded CIS scan result', () => {
  it('lists every check with its status, failed ones first', () => {
    open(findings);
    expect(statuses()).toEqual([
      'Failed', 'Failed', 'Failed', 'Failed', 'Failed', 'Not evaluated', 'Not applicable', 'Passed', 'Passed',
    ]);
  });

  it('can show only the failed checks', () => {
    open(findings);
    fireEvent.click(screen.getByLabelText('Show failed only'));
    expect(statuses()).toEqual(Array(5).fill('Failed'));
  });

  it('says so when the filter leaves nothing', () => {
    open([{ checkId: 'c0', title: 'Check 0', status: 'pass' }]);
    fireEvent.click(screen.getByLabelText('Show failed only'));
    expect(rows()).toHaveLength(0);
    expect(screen.getByText('No failed findings.')).toBeInTheDocument();
  });
});


import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import DriftPanel from './DriftPanel';

it('names the kind of a drifted item in words', () => {
  render(
    <DriftPanel
      drift={{
        appliedAt: '2026-12-01T00:00:00.000Z',
        missing: [{ functionKey: 'dc', kind: 'group_member', name: 'Servers' }, { functionKey: 'dc', kind: 'assignment', name: 'Policy' }],
        extra: [{ policyId: 'p', policyName: 'Policy', kind: 'watch', name: 'CPU', deviceCount: 2 }],
        changed: [{ functionKey: 'dc', kind: 'rule', name: 'Disk', field: 'threshold', approved: '90', live: '95' }],
      } as never}
    />,
  );
  const table = screen.getByTestId('fleet-design-drift-table');
  for (const word of ['Group member', 'Assignment', 'Watch', 'Rule']) expect(table).toHaveTextContent(word);
  expect(table).not.toHaveTextContent('group_member');
});

it('names the function and what changed in words', () => {
  render(
    <DriftPanel
      functionLabels={{ 'custom:kiosk': 'Lobby kiosk' }}
      drift={{
        appliedAt: '2026-12-01T00:00:00.000Z',
        missing: [{ functionKey: 'file_server', kind: 'watch', name: 'Spooler' }],
        extra: [],
        changed: [
          { functionKey: 'custom:kiosk', kind: 'watch', name: 'Kiosk app', field: 'enabled', approved: 'true', live: 'false' },
          { functionKey: 'custom:kiosk', kind: 'rule', name: 'Disk', field: 'severity', approved: 'high', live: 'medium' },
          { functionKey: 'custom:kiosk', kind: 'rule', name: 'Disk', field: 'cooldownMinutes', approved: '30', live: '60' },
        ],
      } as never}
    />,
  );
  const rows = screen.getAllByRole('row').map((row) => row.textContent);
  expect(rows[1]).toContain('File server');
  expect(rows[2]).toContain('Lobby kiosk');
  expect(rows[2]).toContain('Enabled: On → Off');
  expect(rows[3]).toContain('Severity: High → Medium');
  expect(rows[4]).toContain('Cooldown (minutes): 30 → 60');
});

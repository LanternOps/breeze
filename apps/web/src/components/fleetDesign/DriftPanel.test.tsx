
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

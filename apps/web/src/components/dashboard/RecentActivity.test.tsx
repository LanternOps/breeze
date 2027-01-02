import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/lib/i18n';
import RecentActivity from './RecentActivity';
import { DEFAULT_DASHBOARD_EXCLUDE_ACTIONS } from '@/lib/auditFormat';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AuditLogEntry } from './types';

function loaded(data: AuditLogEntry[]): DashboardQueryState<AuditLogEntry[]> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const ts = new Date().toISOString();
const table = () => within(screen.getByTestId('responsive-table-desktop'));

describe('RecentActivity target column (#9856)', () => {
  it('labels a nameless row by its resource type instead of the raw token', () => {
    render(
      <RecentActivity
        onRetry={() => {}}
        activity={loaded([
          { id: '1', action: 'filter.create', timestamp: ts, resource: { type: 'saved_filter', id: 'f1', name: '' } },
        ])}
      />,
    );
    expect(screen.queryByText('saved_filter')).toBeNull();
    expect(table().getByText('Saved view')).toBeInTheDocument();
  });

  it('prefers the target name when the API returns one', () => {
    render(
      <RecentActivity
        onRetry={() => {}}
        activity={loaded([
          { id: '1', action: 'filter.create', timestamp: ts, resource: { type: 'saved_filter', id: 'f1', name: 'Offline laptops' } },
        ])}
      />,
    );
    expect(table().getByText('Offline laptops')).toBeInTheDocument();
    expect(screen.queryByText('Saved view')).toBeNull();
  });

  it('shows "-" when there is neither a name nor a type', () => {
    render(
      <RecentActivity onRetry={() => {}} activity={loaded([{ id: '1', action: 'user.login', timestamp: ts }])} />,
    );
    const rows = screen.getAllByRole('row');
    expect(rows[1]).toHaveTextContent('-');
  });

  it('keeps a long action off the symbol of the next column', () => {
    render(<RecentActivity onRetry={() => {}} activity={loaded([{ id: '1', action: 'user.login', timestamp: ts }])} />);
    expect(table().getAllByRole('cell')[1]).toHaveClass('pr-3');
  });

  it('keeps filter previews out of the widget', () => {
    expect(DEFAULT_DASHBOARD_EXCLUDE_ACTIONS).toContain('filter.preview');
  });

  it.each(['api.post.devices.query', 'api.post.devices.query.counts'])(
    'keeps the stored device list read %s out of the widget',
    (action) => {
      expect(DEFAULT_DASHBOARD_EXCLUDE_ACTIONS).toContain(action);
    },
  );

  it('leaves the export of a device list in the widget', () => {
    expect(DEFAULT_DASHBOARD_EXCLUDE_ACTIONS).not.toContain('api.post.devices.query.export');
  });
});

describe('RecentActivity on a phone', () => {
  it('draws a card with what happened, when, on what and by whom', () => {
    render(
      <RecentActivity
        onRetry={() => {}}
        activity={loaded([{
          id: '1', action: 'filter.create', result: 'failure', timestamp: ts, userName: 'Sam Example',
          resource: { type: 'saved_filter', id: 'f1', name: 'Offline laptops' },
        }])}
      />,
    );
    const cards = within(screen.getByTestId('responsive-table-cards'));
    for (const text of ['now', 'Offline laptops', 'Sam Example', 'Failed']) expect(cards.getByText(text)).toBeInTheDocument();
  });
});

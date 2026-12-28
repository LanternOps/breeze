import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) })) }));

import ConfigPolicyList, { type ConfigPolicy } from './ConfigPolicyList';

const policy = (id: string, name: string): ConfigPolicy => ({
  id,
  name,
  status: 'inactive',
  orgId: 'o1',
  orgName: 'Acme',
  updatedAt: '2026-05-04T12:00:00.000Z',
  featureLinks: [{ id: `l-${id}`, featureType: 'monitors' }],
  appliesTo: {
    assignmentCount: 1,
    allOrganizations: false,
    childPolicyCount: 0,
    targets: [{ assignmentId: 'a', level: 'site', targetId: 's1', name: 'HQ', roleFilter: null, osFilter: null }],
  },
});

describe('ConfigPolicyList layout', () => {
  it('the table has the name of the list, and a column for the actions of a row', () => {
    render(<ConfigPolicyList policies={[policy('p1', 'Servers')]} onEdit={vi.fn()} />);
    const table = screen.getByRole('table', { name: 'Configuration Policies' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Name', 'Applies to', 'Status', 'Managed by', 'Features', 'Updated', 'Row actions',
    ]);
  });

  it('on a phone each policy is a card that says the same as its row and has the same actions', async () => {
    const onEdit = vi.fn();
    const onCopy = vi.fn();
    const rows = [policy('p1', 'Servers'), policy('p2', 'Laptops')];
    render(<ConfigPolicyList policies={rows} onEdit={onEdit} onCopy={onCopy} onDelete={vi.fn()} canChange={(p) => p.id === 'p2'} />);
    const cards = within(screen.getByTestId('responsive-table-cards'));
    const card = (id: string) => within(cards.getByTestId(`config-policies-cards-card-${id}`));

    expect(card('p2').getByRole('link', { name: 'Laptops' })).toHaveAttribute('href', '/configuration-policies/p2');
    expect(card('p2').getByRole('link', { name: 'HQ' })).toHaveAttribute('href', '/settings/sites/s1');
    expect(card('p2').getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/o1');
    expect(card('p2').getByText('Inactive')).toBeInTheDocument();
    expect(card('p2').getByText('Monitors')).toBeInTheDocument();

    await userEvent.click(card('p2').getByRole('button', { name: 'Edit: Laptops' }));
    expect(onEdit).toHaveBeenCalledWith(rows[1]);
    // The first one may only be read: it can be copied, and nothing else.
    expect(card('p1').getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Copy: Servers']);
  });

  it('a row without any action has no empty action bar', () => {
    render(<ConfigPolicyList policies={[policy('p1', 'Servers')]} onEdit={vi.fn()} canChange={() => false} />);
    expect(screen.getByTestId('config-policies-cards-card-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-cards-card-actions-p1')).toBeNull();
  });
});

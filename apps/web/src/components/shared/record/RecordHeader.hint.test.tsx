/** One line under an action in the menu: what it does while it can run, why not while it cannot. */
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import { ActionMenu } from '../ActionMenu';
import { recordAction } from './recordAction';
import { RecordHeader } from './RecordHeader';
import type { RecordAction } from './types';

const HINT = 'Restores the policy as Inactive.';
const restore = { id: 'restore', label: 'Restore', appliesTo: () => true as const, surfaces: ['record' as const], run: async () => undefined };
const open = (...actions: RecordAction<object>[]) => {
  render(<RecordHeader kind="policy" id="p" record={{}} spec={{ title: 'Baseline', scope: { orgId: null }, actions }} can={() => true} testId="rec" />);
  fireEvent.click(screen.getByTestId('rec-more'));
};

it('an action that can run is named by its label and described by its hint', () => {
  open({ ...restore, hint: HINT });
  const item = screen.getByRole('menuitem', { name: 'Restore' });
  expect(item).toHaveTextContent(HINT);
  expect(item).toHaveAccessibleDescription(HINT);
  expect(item).not.toHaveAttribute('aria-disabled');
});

it('a blocked action gives its reason in place of the hint', () => {
  open({ ...restore, hint: HINT, blockedReason: 'A change is running.' });
  const item = screen.getByTestId('rec-action-restore');
  expect(item).toHaveTextContent('A change is running.');
  expect(item).not.toHaveTextContent(HINT);
  expect(item).toHaveAttribute('aria-disabled', 'true');
});

it('a registry action takes one too', () => {
  open(recordAction<object>(restore, { hint: HINT, confirm: 'none' }));
  expect(screen.getByRole('menuitem', { name: 'Restore' })).toHaveAccessibleDescription(HINT);
});

it('a link and an on/off option of the menu have theirs; an item without one is as it was', () => {
  render(
    <ActionMenu
      label="Row"
      testId="row"
      items={[
        { id: 'l', label: 'Open', href: '/x', hint: 'In a new page.' },
        { id: 'c', label: 'Collapse', checked: true, onSelect: () => undefined, hint: 'One row for each machine.' },
        { id: 'd', label: 'Contact', description: 'Dana', onSelect: () => undefined },
      ]}
    />,
  );
  fireEvent.click(screen.getByTestId('row'));
  expect(screen.getByRole('menuitem', { name: 'Open' })).toHaveAccessibleDescription('In a new page.');
  expect(screen.getByRole('menuitemcheckbox', { name: 'Collapse' })).toHaveAccessibleDescription('One row for each machine.');
  const plain = screen.getByRole('menuitem', { name: /^Contact\s*Dana$/ });
  expect(plain).not.toHaveAttribute('aria-describedby');
  expect(plain).not.toHaveAttribute('aria-labelledby');
});

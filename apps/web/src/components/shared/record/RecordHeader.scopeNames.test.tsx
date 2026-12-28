/** The scope line needs the names it is made of; without one it draws nothing. */
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';
import { RecordHeader } from './RecordHeader';
import type { RecordHeaderSpec } from './types';

vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

const draw = (names: Record<string, string>, currentOrgId: string | null, scope: Partial<RecordHeaderSpec<object>['scope']> = {}) => {
  const organizations = Object.entries(names).map(([id, name]) => ({ id, name }));
  useOrgStore.setState({ organizations: organizations as never, organizationsLoaded: true, currentOrgId, allOrgs: currentOrgId === null, error: null });
  return render(
    <RecordHeader kind="device" id="d" record={{}} spec={{ title: 'PC', scope: { orgId: 'mine', ...scope }, actions: [] }} can={() => true} testId="rec" />,
  );
};
const line = () => screen.queryByTestId('rec-scope-line')?.textContent ?? null;

it.each<[string, Record<string, string>, string | null, Partial<RecordHeaderSpec<object>['scope']>]>([
  ["the header's organization", { mine: 'Acme Corp' }, 'other', {}],
  ["the record's organization", { other: 'Other Co' }, 'other', {}],
  ['both', {}, 'other', {}],
  ["the record's organization, with all organizations selected", {}, null, { line: { show: true } }],
  ["the record's organization, which the page has only as an empty text", { other: 'Other Co' }, 'other', { orgName: '' }],
])('nothing while it does not know %s', (_name, names, current, scope) => {
  draw(names, current, scope);
  expect(line()).toBeNull();
});

it('comes with the name', () => {
  draw({ mine: 'Acme Corp' }, 'other');
  act(() => useOrgStore.setState({ organizations: [{ id: 'mine', name: 'Acme Corp' }, { id: 'other', name: 'Other Co' }] as never }));
  expect(line()).toBe('The header shows Other Co; this page shows Acme Corp');
});

it('needs no more than its sentence does', () => {
  const all = draw({ mine: 'Acme Corp' }, null);
  expect(line()).toBe('The header shows all organizations; this page shows Acme Corp');
  all.unmount();
  draw({}, 'other', { line: { text: 'Viewing a device of a customer' } });
  expect(line()).toBe('Viewing a device of a customer');
});

it('an empty name from the page is no name: the store has it', () => {
  draw({ mine: 'Acme Corp', other: 'Other Co' }, 'other', { orgName: '' });
  expect(line()).toBe('The header shows Other Co; this page shows Acme Corp');
});

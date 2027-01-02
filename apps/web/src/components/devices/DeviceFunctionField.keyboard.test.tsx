import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import DeviceFunctionField from './DeviceFunctionField';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');

function Host() {
  const [key, setKey] = useState<string | null>('file_server');
  return <dl><DeviceFunctionField deviceId="d1" functionKey={key} functionSource="manual" onChanged={(next) => setKey(next.functionKey)} /></dl>;
}

let answer: (r: Response) => void;
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
});
const open = async () => {
  render(<Host />);
  const user = userEvent.setup();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Change function' })).toHaveFocus();
  await user.keyboard('{Enter}');
  return user;
};
const dto = (functionKey: string | null) => ({ deviceId: 'd1', functionKey, label: null, source: functionKey && 'manual', confidence: null, evidence: [] });

it.each([
  ['Save: Function', 'file_server'],
  ['Clear: Function', null],
])('"%s" keeps the focus while it runs, takes no second press, and then goes back to the pencil', async (name, saved) => {
  const user = await open();
  const control = screen.getByRole('button', { name });
  control.focus();
  await user.keyboard('{Enter}{Enter}');
  expect(control).toHaveFocus();
  expect(control).toHaveAttribute('aria-disabled', 'true');
  expect(puts()).toHaveLength(1);
  await act(async () => answer(json(dto(saved))));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Change function' })).toHaveFocus());
});

it('a refused save keeps the focus and the field', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const user = await open();
  screen.getByRole('button', { name: 'Save: Function' }).focus();
  await user.keyboard('{Enter}');
  await act(async () => answer(json({ error: 'no' }, 400)));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save: Function' })).not.toHaveAttribute('aria-disabled', 'true'));
  expect(screen.getByRole('button', { name: 'Save: Function' })).toHaveFocus();
});

it('names the two fields of a custom function', async () => {
  const user = await open();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Function' }), '__custom__');
  await user.tab();
  expect(screen.getByRole('textbox', { name: 'Key of the custom function (a-z, 0-9, -)' })).toHaveFocus();
  await user.keyboard('pos');
  await user.tab();
  expect(screen.getByRole('textbox', { name: 'Label of the custom function' })).toHaveFocus();
});

it.each(['combobox', 'button'] as const)('Escape leaves the field from its %s without a change, and the focus goes back to the pencil', async (role) => {
  const user = await open();
  screen.getByRole(role, { name: role === 'button' ? 'Save: Function' : 'Function' }).focus();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Change function' })).toHaveFocus());
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(puts()).toHaveLength(0);
});

it('Escape does not leave the field while it saves', async () => {
  const user = await open();
  screen.getByRole('button', { name: 'Save: Function' }).focus();
  await user.keyboard('{Enter}{Escape}');
  expect(screen.getByRole('combobox', { name: 'Function' })).toBeInTheDocument();
  await act(async () => answer(json(dto('file_server'))));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Change function' })).toHaveFocus());
});

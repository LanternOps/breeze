import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import { fetchWithAuth } from '../../../stores/auth';
import CombineDialog from './CombineDialog';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const group = (key: string, suggestedName: string) => ({
  groupKey: key, type: 'alert_summary', format: 'pdf', schedule: 'weekly', suggestedName, orgs: [], sharedCc: [],
  conflictingCc: [{ email: 'extra@example.com', reportIds: [] }], planFingerprint: 'f',
}) as never;
const onClose = vi.fn();
const win = { named: 'Combine into one multi-org report', onClose, cancel: () => screen.getByTestId('combine-cancel') };
const name = () => screen.getByTestId('combine-name');

it('asks before the name or a decision is lost, not for what another group proposes', async () => {
  render(<CombineDialog open groups={[group('a', 'Weekly alerts'), group('b', 'Weekly patches')]} timezone="UTC" onClose={onClose} onChanged={() => {}} />);
  expectClosesFreely(win);
  fireEvent.change(name(), { target: { value: 'All alerts' } });
  await expectAsks(win);
  fireEvent.change(screen.getByTestId('combine-group-select'), { target: { value: 'b' } });
  expect(name()).toHaveValue('Weekly patches');
  expectClosesFreely(win);
  fireEvent.click(screen.getByTestId('combine-cc-include-extra@example.com'));
  await expectAsks(win);
});

it('stays while it combines, and keeps the name after a refusal', async () => {
  let answer!: (r: Response) => void;
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise((r) => { answer = r; }));
  render(<CombineDialog open groups={[group('a', 'Weekly alerts')]} timezone="UTC" onClose={onClose} onChanged={() => {}} />);
  fireEvent.change(name(), { target: { value: 'All alerts' } });
  fireEvent.click(screen.getByTestId('combine-cc-drop-extra@example.com'));
  fireEvent.click(screen.getByTestId('combine-confirm'));
  expectStays(win);
  await act(async () => answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) } as Response));
  expect(name()).toHaveValue('All alerts');
  await expectAsks(win);
});

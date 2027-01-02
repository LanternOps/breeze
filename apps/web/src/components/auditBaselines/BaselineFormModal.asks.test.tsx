import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import BaselineFormModal, { type Baseline } from './BaselineFormModal';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const org = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null, allOrgs: false }));
vi.mock('../../stores/orgStore', () => {
  const organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
  const state = { get currentOrgId() { return org.currentOrgId; }, get allOrgs() { return org.allOrgs; }, organizations, organizationsLoaded: true, error: null };
  return { useOrgStore: (pick?: (s: typeof state) => unknown) => (pick ? pick(state) : state) };
});

const baseline = {
  id: 'b1', orgId: 'org-1', name: 'Windows CIS L1', osType: 'windows', profile: 'custom', settings: { a: 1 }, isActive: true,
} as unknown as Baseline;
const onClose = vi.fn();
const win = { named: 'Edit Baseline', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const settings = () => screen.getByLabelText(/Settings/);
beforeEach(() => { onClose.mockClear(); Object.assign(org, { currentOrgId: 'org-1', allOrgs: false }); });

it('asks before typed settings are lost, with the X of the window too', async () => {
  render(<BaselineFormModal baseline={baseline} onClose={onClose} onSaved={() => {}} />);
  const stored = (settings() as HTMLTextAreaElement).value;
  fireEvent.change(settings(), { target: { value: '{"a":2}' } });
  fireEvent.change(settings(), { target: { value: stored } });
  expectClosesFreely(win);
  fireEvent.change(settings(), { target: { value: '{"a":2}' } });
  fireEvent.click(screen.getAllByRole('button')[0]!);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
  await expectAsks(win);
});

it('stays while it saves, and keeps the text after a refusal', async () => {
  let answer!: (r: Response) => void;
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise((r) => { answer = r; }));
  render(<BaselineFormModal baseline={baseline} onClose={onClose} onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Servers' } });
  fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
  expectStays(win);
  answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) } as Response);
  await screen.findByText('no');
  expect(screen.getByLabelText('Name')).toHaveValue('Servers');
  await expectAsks(win);
});

it('a chosen organization counts as well, the one in view does not', async () => {
  Object.assign(org, { currentOrgId: null, allOrgs: true });
  const view = render(<BaselineFormModal onClose={onClose} onSaved={() => {}} />);
  const create = { ...win, named: 'New Baseline' };
  expectClosesFreely(create);
  fireEvent.change(screen.getByTestId('audit-baseline-org'), { target: { value: 'org-2' } });
  await expectAsks(create);
  view.unmount();
  Object.assign(org, { currentOrgId: 'org-1', allOrgs: false });
  render(<BaselineFormModal onClose={onClose} onSaved={() => {}} />);
  expectClosesFreely(create);
});

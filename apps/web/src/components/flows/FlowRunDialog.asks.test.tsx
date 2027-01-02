import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';

const api = vi.hoisted(() => ({ startFlowRun: vi.fn() }));
vi.mock('./api', () => api);
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(() => new Promise(() => {})), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./FlowTargetCount', () => ({ FlowTargetCount: () => null }));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => nav);
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme', status: 'active' }, { id: 'org-2', name: 'Globex', status: 'active' }] };
  return { useOrgStore: (pick: (s: typeof state) => unknown) => pick(state) };
});
import { FlowRunDialog } from './FlowRunDialog';

const onClose = vi.fn();
const win = { named: 'Run flow', onClose, cancel: () => screen.getByTestId('flow-run-cancel') };
const flow = (over = {}) => ({
  id: 'f1', name: 'Clean up', ownerScope: 'organization', orgId: 'org-1',
  definition: { version: 1, name: 'n', trigger: { type: 'manual' }, steps: [], inputs: [{ name: 'host', type: 'string' }, { name: 'force', type: 'boolean' }] }, ...over,
}) as never;
const host = () => screen.getByTestId('flow-run-input-host');
beforeEach(() => vi.clearAllMocks());

it('asks before the inputs of a run are lost', async () => {
  render(<FlowRunDialog open flow={flow()} onClose={onClose} />);
  expectClosesFreely(win);
  fireEvent.change(host(), { target: { value: 'host-01' } });
  await expectAsks(win);
  fireEvent.change(host(), { target: { value: '' } });
  fireEvent.click(screen.getByTestId('flow-run-input-force'));
  await expectAsks(win);
});

it('another organization counts, the one it proposes does not', async () => {
  render(<FlowRunDialog open flow={flow({ ownerScope: 'partner', orgId: null })} earlierOrgId="org-2" onClose={onClose} />);
  expectClosesFreely(win);
  fireEvent.change(screen.getByTestId('flow-run-org'), { target: { value: 'org-1' } });
  await expectAsks(win);
});

it('stays while it starts and after a refusal, and goes to the run without a question', async () => {
  let refuse!: (e: Error) => void;
  api.startFlowRun.mockReturnValueOnce(new Promise((_, no) => { refuse = no; }));
  render(<FlowRunDialog open flow={flow()} onClose={onClose} />);
  fireEvent.change(host(), { target: { value: 'host-01' } });
  fireEvent.click(screen.getByTestId('flow-run-submit'));
  expectStays(win);
  await act(async () => refuse(new Error('no')));
  expect(host()).toHaveValue('host-01');
  expect(pageAsks()).toBe(true);
  api.startFlowRun.mockResolvedValueOnce({ runId: 'r1' });
  nav.navigateTo.mockImplementation(async () => { expect(pageAsks()).toBe(false); });
  await act(async () => { fireEvent.click(screen.getByTestId('flow-run-submit')); });
  expect(nav.navigateTo).toHaveBeenCalledWith('/flows/runs/r1');
  expect(onClose).toHaveBeenCalledOnce();
});

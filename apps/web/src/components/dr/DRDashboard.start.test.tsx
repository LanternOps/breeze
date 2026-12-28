import '@/lib/i18n';
import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRDashboard from './DRDashboard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope };
});
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }),
}));
// The phone cards repeat the rows of the table; DRDashboard.lists.test.tsx covers them.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('./DRPlanEditor', () => ({ default: () => null }));
vi.mock('./DRExecutionView', () => ({
  default: ({ executionId }: { executionId: string | null }) => (executionId ? <div>Viewing {executionId}</div> : null),
}));
vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    (open ? <div role="dialog" aria-label={title}>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const plan = (id: string, status = 'active') => ({
  id, name: `Head office ${id}`, description: null, status, rpoTargetMinutes: null, rtoTargetMinutes: null,
  createdAt: '2026-03-29T00:00:00.000Z', updatedAt: '2026-03-29T00:00:00.000Z',
});

/** Only a plan whose groups all have a rebuild step can be rehearsed. */
const REBUILD = { commandType: 'BARE_METAL_REBUILD' };

let answerExecute: () => Response;
/** What reading the plan p-1 answers now; the list keeps what it read first. */
let answerPlan: () => Response | Promise<Response>;
const LATER = '2026-03-30T08:00:00.123Z';
const planNow = (overrides: Record<string, unknown> = {}) => json({
  data: {
    ...plan('p-1'),
    updatedAt: LATER,
    groups: [
      { id: 'g-1', name: 'Domain controllers', devices: ['d-1', 'd-2'] },
      { id: 'g-2', name: 'Databases', devices: ['d-2', 'd-3'] },
    ],
    ...overrides,
  },
});
const started = () => fetchMock.mock.calls
  .filter(([input]) => String(input).endsWith('/execute'))
  .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  answerExecute = () => json({ data: { id: 'e-9' } }, 201);
  answerPlan = () => planNow({ updatedAt: plan('p-1').updatedAt, groups: [{ id: 'g-1', name: 'Domain controllers', devices: ['d-1', 'd-2'], restoreConfig: REBUILD }] });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/dr/plans') return json({ data: [plan('p-1'), plan('p-2', 'archived')] });
    if (url.endsWith('/execute')) return answerExecute();
    if (url === '/dr/plans/p-1') return answerPlan();
    if (url.startsWith('/dr/plans/')) return json({ data: { groups: [] } });
    if (url === '/dr/executions?limit=100') return json({ data: [], page: { hasMore: false, nextCursor: null } });
    return json({}, 404);
  });
});

const row = (name: string) => within(screen.getByText(name).closest('tr')!);
async function openLaunch() {
  render(<DRDashboard />);
  await screen.findByText('Head office p-1');
  await waitFor(() => expect(row('Head office p-1').getByTestId('dr-plan-group-count')).toHaveTextContent('1'));
  fireEvent.click(row('Head office p-1').getByRole('button', { name: 'Execute' }));
  await screen.findByRole('dialog', { name: 'Execute recovery plan' });
}

const chooseFailover = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Failover/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
};

describe('starting a recovery plan (#14917 F9)', () => {
  it('starts a rehearsal with one click', async () => {
    await openLaunch();
    fireEvent.click(screen.getByRole('button', { name: 'Start execution' }));
    expect(await screen.findByText('Viewing e-9')).toBeInTheDocument();
    expect(started()).toEqual([{ executionType: 'rehearsal' }]);
  });

  it.each([['failover', 'Failover', 'Start failover'], ['failback', 'Failback', 'Start failback']])(
    'asks before a %s, and starts it only once the plan name is typed',
    async (type, option, confirmLabel) => {
      await openLaunch();
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${option}`) }));
      expect(screen.queryByRole('button', { name: 'Start execution' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

      const dialog = within(await screen.findByTestId('dr-start-confirm'));
      expect(dialog.getAllByText(/Head office p-1/).length).toBeGreaterThan(0);
      expect(dialog.getByText(/covers 2 devices/)).toBeInTheDocument();
      expect(dialog.getByText(/Aborting does not undo/)).toBeInTheDocument();
      const confirm = screen.getByRole('button', { name: confirmLabel });
      fireEvent.click(confirm);
      fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Head office' } });
      fireEvent.click(confirm);
      expect(started()).toEqual([]);

      fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Head office p-1' } });
      fireEvent.click(confirm);
      expect(await screen.findByText('Viewing e-9')).toBeInTheDocument();
      expect(started()).toEqual([{ executionType: type, updatedAt: '2026-03-29T00:00:00.000Z' }]);
    },
  );

  it('asks for the name again the next time', async () => {
    await openLaunch();
    chooseFailover();
    fireEvent.change(await screen.findByRole('textbox', { name: /to confirm$/ }), { target: { value: 'Head office p-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('textbox', { name: /to confirm$/ })).toHaveValue('');
    expect(started()).toEqual([]);
  });
});

describe('the confirmed plan is the plan that runs (#14917)', () => {
  it('shows the plan as it is now, not as the page read it, and sends that revision', async () => {
    await openLaunch();
    answerPlan = () => planNow({ name: 'Head office new' });
    chooseFailover();
    const dialog = within(await screen.findByTestId('dr-start-confirm'));
    expect(dialog.getByText(/"Head office new" covers 3 devices/)).toBeInTheDocument();
    const groups = dialog.getAllByRole('listitem').map((item) => item.textContent);
    expect(groups).toEqual([expect.stringMatching(/Domain controllers.*2 devices/), expect.stringMatching(/Databases.*2 devices/)]);

    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Head office new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start failover' }));
    await waitFor(() => expect(started()).toEqual([{ executionType: 'failover', updatedAt: LATER }]));
  });

  it.each([
    ['could not be read', () => json({}, 500), /plan could not be read/],
    ['is not whole', () => json({ data: { name: 'Head office p-1' } }), /plan could not be read/],
    ['is gone', () => json({}, 404), /no longer exists/],
    ['was archived', () => planNow({ status: 'archived' }), /Archived plans cannot be executed/],
  ])('asks nothing about a plan that %s, and reads it again on Continue', async (_case, answer, reason) => {
    await openLaunch();
    answerPlan = answer;
    chooseFailover();
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(screen.queryByTestId('dr-start-confirm')).toBeNull();

    answerPlan = () => planNow();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('dr-start-confirm')).toBeInTheDocument();
    expect(started()).toEqual([]);
  });

  it('says when the plan changed after it was shown, and shows it again before the next try', async () => {
    await openLaunch();
    chooseFailover();
    fireEvent.change(await screen.findByRole('textbox', { name: /to confirm$/ }), { target: { value: 'Head office p-1' } });
    answerExecute = () => json({ error: 'dr_plan_changed' }, 409);
    fireEvent.click(screen.getByRole('button', { name: 'Start failover' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/plan was changed after it was shown/);

    answerPlan = () => planNow();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(within(await screen.findByTestId('dr-start-confirm')).getByText(/covers 3 devices/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /to confirm$/ })).toHaveValue('');
  });

  it('cannot be started, or asked for twice, while the plan is being read', async () => {
    await openLaunch();
    let answer!: (response: Response) => void;
    answerPlan = () => new Promise<Response>((resolve) => { answer = resolve; });
    chooseFailover();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Rehearsal/ })).toBeDisabled();
    answer(planNow());
    expect(await screen.findByTestId('dr-start-confirm')).toBeInTheDocument();
  });
});

describe('a refused start (#14917 F18)', () => {
  it.each(['rehearsal', 'failover'])('shows its reason in the dialog, which stays open (%s)', async (type) => {
    answerExecute = () => json({ error: 'no_restorable_snapshot' }, 409);
    await openLaunch();
    if (type === 'failover') {
      chooseFailover();
      fireEvent.change(await screen.findByRole('textbox', { name: /to confirm$/ }), { target: { value: 'Head office p-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Start failover' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Start execution' }));
    }
    const dialog = await screen.findByRole('dialog', { name: 'Execute recovery plan' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/no restorable backup snapshot/);
    expect(screen.getAllByText(/no restorable backup snapshot/)).toHaveLength(1);

    // It belongs to this attempt, not to the next one.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(row('Head office p-1').getByRole('button', { name: 'Execute' }));
    await screen.findByRole('dialog', { name: 'Execute recovery plan' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['dr_plan_execution_in_progress', /already has an execution under way/],
    ['site_access_denied', /cannot reach every device/],
    ['some_new_code', /Failed to start execution\. \(some_new_code\)/],
  ])('is a sentence, not a bare code (%s)', async (code, sentence) => {
    answerExecute = () => json({ error: code }, 409);
    await openLaunch();
    fireEvent.click(screen.getByRole('button', { name: 'Start execution' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
  });
});

describe('an archived plan (#14917 F10)', () => {
  it('cannot be executed, and the row says why', async () => {
    render(<DRDashboard />);
    await screen.findByText('Head office p-2');
    const archived = row('Head office p-2');
    fireEvent.click(archived.getByRole('button', { name: 'Execute' }));
    expect(archived.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
    expect(archived.getByText('Archived plans cannot be executed.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row('Head office p-1').getByRole('button', { name: 'Execute' })).not.toHaveAttribute('aria-disabled');
    expect(row('Head office p-1').queryByText('Archived plans cannot be executed.')).toBeNull();
  });
});

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';

// Where the keyboard is after a decision, and what a screen reader hears of it.

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
  decideBatch: vi.fn(),
  onEvent: undefined as undefined | ((event: { type: string }) => void),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: () => true }));
// The same functions at every render, as the real hook gives them: new ones would cancel a reload that is due.
vi.mock('@/hooks/useEventStream', () => {
  const stream = { connected: true, subscribe: () => {}, unsubscribe: () => {} };
  return {
    useEventStream: ({ onEvent }: { onEvent: (event: { type: string }) => void }) => {
      mocks.onEvent = onEvent;
      return stream;
    },
  };
});
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: true, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/intentApprovals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/intentApprovals')>()),
  decideIntentApproval: (...args: unknown[]) => mocks.decide(...args),
  decideIntentApprovalBatch: (...args: unknown[]) => mocks.decideBatch(...args),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: () => Promise.resolve(payload) }) as unknown as Response;

/** A request that is decided on its own. */
const card = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  requestingClientLabel: 'Helpdesk Copilot',
  requestingMachineLabel: null,
  actionLabel: `Restart ${id}`,
  actionToolName: 'restart_device',
  actionArguments: {},
  riskTier: 'high',
  riskSummary: 'Interrupts active sessions',
  customerTenant: null,
  status: 'pending',
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  executionId: null,
  intentId: `intent-${id}`,
  approvalScope: 'four_eyes',
  isRecursive: false,
  createdAt: '2026-08-23T12:00:00.000Z',
  origin: 'human',
  agentName: null,
  orgId: 'org-1',
  orgName: 'Example Org',
  action: null,
  targetDevice: null,
  ...overrides,
});
/** A request that is grouped with its like. */
const patch = (id: string, overrides: Record<string, unknown> = {}) => card(id, {
  origin: 'ai_agent',
  approvalScope: 'supervised',
  actionLabel: 'Install updates',
  actionToolName: 'manage_patches',
  action: 'install',
  targetDevice: { id: `device-${id}`, hostname: `HOST-${id}` },
  ...overrides,
});
const GROUP = 'org-1--manage_patches--install';

/** What the server has waiting. */
let waiting: ReturnType<typeof card>[];
let pageSize: number;
const settle = (...ids: string[]) => { waiting = waiting.filter((row) => !ids.includes(row.id)); };
const nudge = () => act(() => mocks.onEvent!({ type: 'notification.created' }));
const pause = () => act(() => new Promise((resolve) => { setTimeout(resolve, 150); }));

const button = (id: string, what: 'approve' | 'deny' | 'deny-confirm' | 'deny-cancel' | 'always-allow' = 'approve') =>
  screen.getByTestId(`approval-${what}-${id}`);
const heading = (id: string) => within(screen.getByTestId(`approval-row-${id}`)).getByRole('heading', { level: 2 });

let user: ReturnType<typeof userEvent.setup>;
async function show(...rows: ReturnType<typeof card>[]) {
  waiting = rows;
  render(<ApprovalsInbox />);
  await screen.findByTestId(`approval-row-${rows[0]!.id}`);
}
/** Walks there with Tab, as a person does, and presses Enter. */
async function press(target: () => HTMLElement) {
  for (let step = 0; document.activeElement !== target(); step += 1) {
    if (step > 60) throw new Error('Tab does not reach the control');
    await user.tab();
  }
  await user.keyboard('{Enter}');
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  user = userEvent.setup();
  pageSize = 25;
  mocks.decide.mockImplementation(async (id: string) => { settle(id); return 'decided'; });
  mocks.decideBatch.mockImplementation(async (ids: string[]) => {
    settle(...ids);
    return { outcome: 'decided', results: ids.map((id) => ({ id, httpStatus: 200, body: {} })) };
  });
  fetchMock.mockImplementation((async (url: string) => {
    if (url.includes('/graduation/promote')) return json({ success: true });
    if (url.includes('/graduation')) {
      return json({ policyDecideEnabled: true, rows: [{ opKey: 'manage_patches:install', state: 'eligible' }] });
    }
    if (url.includes('/pending/count')) return json({ count: waiting.length });
    if (url.startsWith('/approvals/pending')) {
      const one = new URL(url, 'http://local').searchParams.get('approvalId');
      if (one) return json({ approvals: waiting.filter((row) => row.id === one), nextCursor: null });
      return json({ approvals: waiting.slice(0, pageSize), nextCursor: waiting.length > pageSize ? 'next' : null });
    }
    return json({});
  }) as unknown as typeof fetchWithAuth);
});

describe('ApprovalsInbox: the keyboard after a decision', () => {
  it('goes to the heading of the next request, and one more Enter decides nothing', async () => {
    await show(card('a'), card('b'), card('c'));
    await press(() => button('a'));
    await waitFor(() => expect(heading('b')).toHaveFocus());
    expect(screen.queryByTestId('approval-row-a')).toBeNull();
    await user.keyboard('{Enter}');
    await pause();
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(heading('b')).toHaveFocus();
  });

  it('goes to the last request when the one after it is missing', async () => {
    await show(card('a'), card('b'));
    await press(() => button('b'));
    await waitFor(() => expect(heading('a')).toHaveFocus());
  });

  it('goes to the sentence that says so when none is left', async () => {
    await show(card('a'));
    await press(() => button('a'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No approvals waiting' })).toHaveFocus());
  });

  it('goes to the sentence about the filter when none is left that it shows', async () => {
    window.history.replaceState(null, '', '/#q=Restart%20a');
    await show(card('a'), card('b'));
    await press(() => button('a'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No approvals match your filters' })).toHaveFocus());
  });

  it('goes on after a denial too', async () => {
    await show(card('a'), card('b'));
    await press(() => button('a', 'deny'));
    expect(button('a', 'deny')).toHaveFocus();
    button('a', 'deny-confirm').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(heading('b')).toHaveFocus());
  });

  it('gives the focus back to Deny when the denial is cancelled', async () => {
    await show(card('a'), card('b'));
    await press(() => button('a', 'deny'));
    button('a', 'deny-cancel').focus();
    await user.keyboard('{Enter}');
    expect(button('a', 'deny')).toHaveFocus();
  });

  it('goes on at once, and a list that cannot be read again does not bring the request back', async () => {
    await show(card('a'), card('b'));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((async (url: string, init?: RequestInit) => {
      if (url.startsWith('/approvals/pending?')) throw new Error('offline');
      return answer(url, init);
    }) as unknown as typeof fetchWithAuth);
    await press(() => button('a'));
    await waitFor(() => expect(heading('b')).toHaveFocus());
    await screen.findByTestId('approvals-stale');
    expect(screen.queryByTestId('approval-row-a')).toBeNull();
  });

  it('keeps the focus on the button while it decides, and sends one decision for two presses', async () => {
    let answer!: () => void;
    mocks.decide.mockImplementation(() => new Promise((resolve) => { answer = () => { settle('a'); resolve('decided'); }; }));
    await show(card('a'), card('b'));
    await press(() => button('a'));
    expect(button('a')).toHaveFocus();
    expect(button('a')).toHaveAttribute('aria-disabled', 'true');
    expect(button('a')).not.toBeDisabled();
    expect(button('b')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    await waitFor(() => expect(heading('b')).toHaveFocus());
  });

  it('leaves the focus where the person went while the answer was on its way', async () => {
    let answer!: () => void;
    mocks.decide.mockImplementation(() => new Promise((resolve) => { answer = () => { settle('a'); resolve('decided'); }; }));
    await show(card('a'), card('b'), card('c'));
    await press(() => button('a'));
    button('c', 'deny').focus();
    await act(async () => answer());
    await pause();
    expect(button('c', 'deny')).toHaveFocus();
  });
});

describe('ApprovalsInbox: a refused decision', () => {
  it('leaves the focus on the button and reads the reason once, in a region that was there before', async () => {
    mocks.decide.mockResolvedValue('needs_device');
    await show(card('a'), card('b'));
    const region = screen.getByTestId('approvals-announcement');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
    await press(() => button('a'));
    await screen.findByTestId('approval-error-a');
    expect(button('a')).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toBe(region);
    expect(region).toHaveTextContent('Register an approver device in your profile, then try again.');
    expect(screen.getAllByRole('alert')).toEqual([region]);
    expect(button('a')).toHaveAccessibleDescription(/Register an approver device/);
  });

  it('leaves the reading to the toast where that has the reason already', async () => {
    mocks.decide.mockRejectedValue(new ActionError('no', 500));
    await show(card('a'), card('b'));
    await press(() => button('a'));
    await screen.findByTestId('approval-error-a');
    expect(button('a')).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toBeEmptyDOMElement();
  });

  it('reads out that the password is needed, which no toast says', async () => {
    mocks.decide.mockRejectedValue(new ActionError('no', 401, undefined, { error: 'reauth_required' }));
    await show(card('a', { riskTier: 'critical', approvalScope: 'supervised' }), card('b'));
    await press(() => button('a'));
    await screen.findByTestId('approval-error-a');
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent(/critical request/i);
  });

  it('keeps the focus on Approve when the card now asks for more before it can be approved', async () => {
    mocks.decide.mockRejectedValue(new ActionError('no', 401, undefined, { error: 'reauth_required' }));
    await show(card('a', { riskTier: 'critical', approvalScope: 'supervised' }), card('b'));
    await press(() => button('a'));
    await screen.findByTestId(/^approval-reauth-(field|unavailable)-a$/);
    expect(button('a')).toHaveFocus();
    expect(button('a')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(mocks.decide).toHaveBeenCalledTimes(1);
  });

  it('keeps the focus on Confirm denial', async () => {
    mocks.decide.mockRejectedValue(new ActionError('no', 500));
    await show(card('a'), card('b'));
    await press(() => button('a', 'deny'));
    button('a', 'deny-confirm').focus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('approval-error-a');
    expect(button('a', 'deny-confirm')).toHaveFocus();
  });
});

describe('ApprovalsInbox: a request that somebody else settled', () => {
  it('hands the focus to the next request and says what happened', async () => {
    await show(card('a'), card('b'), card('c'));
    button('b').focus();
    settle('b');
    await nudge();
    await waitFor(() => expect(heading('c')).toHaveFocus());
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('This request is no longer waiting for your decision.');
    await user.keyboard('{Enter}');
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('says it again for the next one', async () => {
    await show(card('a'), card('b'), card('c'));
    button('a').focus();
    settle('a');
    await nudge();
    await waitFor(() => expect(heading('b')).toHaveFocus());
    const said = screen.getByTestId('approvals-announcement').firstElementChild;
    settle('b');
    await nudge();
    await waitFor(() => expect(heading('c')).toHaveFocus());
    expect(screen.getByTestId('approvals-announcement').firstElementChild).not.toBe(said);
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('no longer waiting');
  });

  it('does not say so of a request that only moved to a later page', async () => {
    pageSize = 2;
    await show(card('a'), card('b'));
    button('b').focus();
    fetchMock.mockClear();
    waiting = [card('urgent'), ...waiting];
    await nudge();
    await waitFor(() => expect(screen.queryByTestId('approval-row-b')).toBeNull());
    await pause();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/approvals/pending?approvalId=b')).toBe(true);
    expect(screen.getByTestId('approvals-announcement')).toBeEmptyDOMElement();
  });

  it('says so with more pages waiting too', async () => {
    pageSize = 2;
    await show(card('a'), card('b'), card('c'));
    button('b').focus();
    settle('b');
    waiting = [...waiting, card('d')];
    await nudge();
    await waitFor(() => expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('no longer waiting'));
  });

  it('says nothing and moves nothing when the focus is in another request', async () => {
    await show(card('a'), card('b'), card('c'));
    button('a').focus();
    settle('b');
    await nudge();
    await waitFor(() => expect(screen.queryByTestId('approval-row-b')).toBeNull());
    await pause();
    expect(button('a')).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toBeEmptyDOMElement();
  });

  it('keeps the same button when its request leaves the group around it', async () => {
    await show(patch('a'), patch('b'), card('c'));
    button('b').focus();
    settle('a');
    await nudge();
    await waitFor(() => expect(screen.queryByTestId(`approval-group-${GROUP}`)).toBeNull());
    await waitFor(() => expect(button('b')).toHaveFocus());
  });
});

describe('ApprovalsInbox: groups', () => {
  const approveAll = () => screen.getByTestId(`approval-group-approve-${GROUP}`);

  it('goes to the next request of the group, not to its buttons', async () => {
    await show(patch('a'), patch('b'), patch('c'), card('d'));
    await press(() => button('a'));
    await waitFor(() => expect(heading('b')).toHaveFocus());
  });

  it('goes to the one that is left of a pair', async () => {
    await show(patch('a'), patch('b'), card('d'));
    await press(() => button('a'));
    await waitFor(() => expect(heading('b')).toHaveFocus());
  });

  it('goes to the request after the group once it is decided', async () => {
    await show(patch('a'), patch('b'), card('d'));
    await press(approveAll);
    await waitFor(() => expect(heading('d')).toHaveFocus());
    expect(mocks.decideBatch).toHaveBeenCalledTimes(1);
  });

  it('does not stay on "Approve all" when others came into the group meanwhile', async () => {
    let answer!: () => void;
    mocks.decideBatch.mockImplementation((ids: string[]) => new Promise((resolve) => {
      answer = () => { settle(...ids); resolve({ outcome: 'decided', results: ids.map((id) => ({ id, httpStatus: 200, body: {} })) }); };
    }));
    await show(patch('a'), patch('b'));
    await press(approveAll);
    expect(approveAll()).toHaveFocus();
    waiting = [...waiting, patch('x'), patch('y')];
    await nudge();
    await screen.findByTestId('approval-row-y');
    await act(async () => answer());
    await waitFor(() => expect(heading('x')).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(mocks.decideBatch).toHaveBeenCalledTimes(1);
  });

  it('does not stay on it either when one of the batch was refused', async () => {
    let answer!: () => void;
    mocks.decideBatch.mockImplementation((ids: string[]) => new Promise((resolve) => {
      answer = () => {
        settle('b');
        resolve({ outcome: 'decided', results: ids.map((id) => ({ id, httpStatus: id === 'b' ? 200 : 403, body: { error: 'self_approval_forbidden' } })) });
      };
    }));
    await show(patch('a'), patch('b'));
    await press(approveAll);
    waiting = [...waiting, patch('x')];
    await nudge();
    await screen.findByTestId('approval-row-x');
    await pause();
    await act(async () => answer());
    await waitFor(() => expect(heading('a')).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(mocks.decideBatch).toHaveBeenCalledTimes(1);
  });

  it('leaves the reading of a refused denial to the toast', async () => {
    mocks.decideBatch.mockResolvedValue({ outcome: 'batch_step_up' });
    await show(patch('a'), patch('b'));
    await press(() => screen.getByTestId(`approval-group-decline-${GROUP}`));
    await press(() => screen.getByTestId(`approval-group-deny-confirm-${GROUP}`));
    await screen.findByTestId(`approval-group-error-${GROUP}`);
    expect(screen.getByTestId(`approval-group-deny-confirm-${GROUP}`)).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toBeEmptyDOMElement();
  });

  it('reads the reason when the panel across organizations goes with its refusal', async () => {
    mocks.decideBatch.mockResolvedValue({ outcome: 'batch_not_homogeneous', offending: ['a'] });
    await show(patch('a'), patch('b', { orgId: 'org-2', orgName: 'Second Org' }));
    await press(() => screen.getByTestId(/^cross-org-batch-review-/));
    await press(() => screen.getByTestId(/^cross-org-batch-approve-/));
    await waitFor(() => expect(heading('a')).toHaveFocus());
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('can no longer be decided together');
  });

  it('leaves the focus on the button of a refused batch and reads the reason', async () => {
    mocks.decideBatch.mockResolvedValue({ outcome: 'batch_step_up' });
    await show(patch('a'), patch('b'));
    await press(approveAll);
    await screen.findByTestId(`approval-group-error-${GROUP}`);
    expect(approveAll()).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('This batch needs a stronger sign-in.');
  });

  it('reads the reason of a request that the batch could not decide', async () => {
    mocks.decideBatch.mockImplementation(async (ids: string[]) => {
      settle('a');
      return { outcome: 'decided', results: ids.map((id) => ({ id, httpStatus: id === 'a' ? 200 : 403, body: { error: 'self_approval_forbidden' } })) };
    });
    await show(patch('a'), patch('b'), card('d'));
    await press(approveAll);
    await waitFor(() => expect(heading('b')).toHaveFocus());
    expect(screen.getByTestId('approvals-announcement')).not.toBeEmptyDOMElement();
  });

  it('goes to the first request after a decision across organizations', async () => {
    const other = { orgId: 'org-2', orgName: 'Second Org' };
    await show(patch('a'), patch('b', other), card('d'));
    await press(() => screen.getByTestId(/^cross-org-batch-review-/));
    await press(() => screen.getByTestId(/^cross-org-batch-approve-/));
    await waitFor(() => expect(heading('d')).toHaveFocus());
  });

  it('keeps the focus on the button of a refused decision across organizations', async () => {
    mocks.decideBatch.mockResolvedValue({ outcome: 'needs_device' });
    await show(patch('a'), patch('b', { orgId: 'org-2', orgName: 'Second Org' }));
    await press(() => screen.getByTestId(/^cross-org-batch-review-/));
    await press(() => screen.getByTestId(/^cross-org-batch-approve-/));
    await screen.findByTestId(/^cross-org-batch-error-/);
    expect(screen.getByTestId(/^cross-org-batch-approve-/)).toHaveFocus();
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('Register an approver device');
  });
});

describe('ApprovalsInbox: "always allow"', () => {
  const open = async () => {
    await show(patch('a'), card('b'));
    await screen.findByTestId('approval-always-allow-a');
    await press(() => button('a', 'always-allow'));
    return screen.findByTestId('approval-always-allow-confirm-a');
  };

  it('goes to the next request once the question has been answered', async () => {
    (await open()).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(heading('b')).toHaveFocus());
  });

  it('goes back to its button when the question is closed', async () => {
    const question = (await open()).closest<HTMLElement>('[role="dialog"]');
    // Escape is for the window only once it has the focus.
    await waitFor(() => expect(question).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button('a', 'always-allow')).toHaveFocus());
  });

  it('goes back to its button when the approval is refused, and reads the reason', async () => {
    mocks.decide.mockResolvedValue('needs_device');
    (await open()).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(button('a', 'always-allow')).toHaveFocus());
    expect(screen.getByTestId('approvals-announcement')).toHaveTextContent('Register an approver device');
  });
});

describe('ApprovalsInbox: names of the buttons', () => {
  it('say what they do and to what', async () => {
    await show(card('a'), card('b', { targetDevice: { id: 'device-b', hostname: 'HOST-b' } }));
    const names = screen.getAllByRole('button', { name: /^(Approve|Deny)/ }).map((el) => el.getAttribute('aria-label'));
    expect(names).toEqual([
      'Deny: Restart a, Example Org',
      'Approve: Restart a, Example Org',
      'Deny: Restart b, HOST-b, Example Org',
      'Approve: Restart b, HOST-b, Example Org',
    ]);
  });

  it('tell two requests of one group apart, and the group from them', async () => {
    await show(patch('a'), patch('b'));
    await screen.findByTestId('approval-always-allow-b');
    expect(screen.getByRole('button', { name: 'Approve: Install updates, HOST-a, Example Org' })).toBe(button('a'));
    expect(screen.getByRole('button', { name: 'Approve: Install updates, HOST-b, Example Org' })).toBe(button('b'));
    expect(screen.getByRole('button', { name: 'Approve and always allow: Install updates, HOST-b, Example Org' })).toBe(button('b', 'always-allow'));
    expect(screen.getByRole('button', { name: 'Approve all (2): Manage patches: Install a patch, Example Org' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny all (2): Manage patches: Install a patch, Example Org' })).toBeInTheDocument();
  });

  it('the heading says of which organization and device the request is', async () => {
    await show(patch('a'));
    expect(heading('a')).toHaveAccessibleDescription(/Example Org.*HOST-a/);
  });
});

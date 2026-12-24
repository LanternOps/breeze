/**
 * The flow record on the shared record layout (#14900): its states, the links
 * that open it, where its actions stand and in which order its banners are drawn.
 * What the page did before is in FlowDetailPage.test.tsx.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getFlow: vi.fn(), disableFlow: vi.fn(), enableFlow: vi.fn(), startFlowRun: vi.fn(), deleteFlowDraft: vi.fn(),
  listFlowRuns: vi.fn(), listWebhookDeliveries: vi.fn(), rotateWebhookSecret: vi.fn(),
}));
vi.mock('./api', () => api);
const perms = vi.hoisted(() => ({ list: [] as Array<{ resource: string; action: string }> }));
vi.mock('@/lib/permissions', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({ permissions: perms.list, can: (r: never, a: never) => real.hasPermission(perms.list as never, r, a) }),
  };
});
const navigation = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => navigation);
const gate = vi.hoisted(() => ({ value: { enabled: true, loaded: true } }));
vi.mock('../../stores/featuresStore', () => ({
  useFlowsGate: () => gate.value,
  // A read of /config that failed is in FlowDetailPage.config.test.tsx, on the real store.
  useFeaturesStore: (sel: (s: unknown) => unknown) => sel({ configOk: true }),
}));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));

const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...toast }));

import { ActionError } from '@/lib/runAction';
import { useAiStore } from '../../stores/aiStore';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import FlowDetailPage from './FlowDetailPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const WEBHOOK = {
  url: 'https://api.example.com/hook', authMode: 'hmac', secretFingerprint: 'fp', secretRotatedAt: null,
  lastAuthFailureAt: null, lastAuthFailureReason: null,
};

function flow(over: Record<string, unknown> = {}, trigger: Record<string, unknown> = { type: 'manual' }) {
  return {
    flow: {
      id: ID, slug: 'nightly_offline', name: 'Nightly offline report', description: 'Lists offline devices',
      ownerScope: 'organization', orgId: 'org-1', partnerId: null, status: 'draft', pausedReason: null, effectiveTier: 2,
      triggerType: 'manual', definitionVersion: 3, updatedAt: '2026-10-20T02:00:00.000Z', createdAt: '2026-10-19T02:00:00.000Z',
      createdByUserId: 'u-1', aiSessionId: null, enabledPublicationSeq: null, convertedFrom: null, webhook: null, usage: null,
      lastAdmissionRefusal: null, preApprovalEligibility: {}, preApprovedStepIds: [],
      definition: {
        version: 1, name: 'Nightly offline report', trigger, inputs: [],
        steps: [{ id: 'notify', tool: 'ghost_tool', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
      },
      ...over,
    },
    validation: {
      valid: false, effectiveTier: 2,
      steps: [{ id: 'notify', tool: 'ghost_tool', source: 'tenant', tier: 2, approval: 'default' }],
      issues: [{ code: 'tool_not_found', severity: 'error', message: 'Tool ghost_tool was not found', stepId: 'notify' }],
    },
  };
}
const webhookFlow = (over: Record<string, unknown> = {}) => flow({ webhook: WEBHOOK, ...over }, { type: 'webhook', auth: 'hmac' });
const failure = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

const open = async (hash = '') => {
  window.history.replaceState(null, '', `/flows/${ID}${hash}`);
  render(<FlowDetailPage flowId={ID} />);
  await screen.findByTestId('flow-name');
};
const openMore = () => userEvent.click(screen.getByTestId('flow-more'));
const menu = () => screen.getAllByRole('menuitem').map((item) => item.getAttribute('data-testid'));

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  window.history.replaceState(null, '', `/flows/${ID}`);
  gate.value = { enabled: true, loaded: true };
  perms.list = [{ resource: 'automations', action: '*' }];
  useOrgStore.setState({
    organizations: [{ id: 'org-1', name: 'Acme Dental' }] as never, organizationsLoaded: true, currentOrgId: 'org-1', allOrgs: false, error: null,
  });
  api.getFlow.mockResolvedValue(flow());
  api.listFlowRuns.mockResolvedValue({ runs: [], total: 0 });
  api.listWebhookDeliveries.mockResolvedValue({ deliveries: [], identifiersHidden: false });
});

describe('Created in Breeze AI', () => {
  const chatFlow = () => api.getFlow.mockResolvedValue(flow({ aiSessionId: 's-1', createdByUserId: 'u-1' }));
  const signIn = (id: string) => useAuthStore.setState({ user: { id } as never });
  const ai = { switchSession: vi.fn(), open: vi.fn() };
  beforeEach(() => {
    ai.switchSession.mockImplementation(async (id: string) => { useAiStore.setState({ sessionId: id }); });
    useAiStore.setState({ sessionId: null, ...ai });
    perms.list = [{ resource: 'automations', action: '*' }, { resource: 'ai_sessions', action: 'use' }];
    signIn('u-1');
    chatFlow();
  });
  afterEach(() => useAuthStore.setState({ user: null }));

  it('opens the chat for the person who created the flow in it', async () => {
    await open();
    await userEvent.click(screen.getByTestId('flow-open-chat'));
    expect(ai.switchSession).toHaveBeenCalledWith('s-1');
    await waitFor(() => expect(ai.open).toHaveBeenCalled());
    expect(toast.showToast).not.toHaveBeenCalled();
  });

  it('says so when the chat is gone, and opens no empty panel', async () => {
    ai.switchSession.mockResolvedValue(undefined);
    await open();
    await userEvent.click(screen.getByTestId('flow-open-chat'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(ai.open).not.toHaveBeenCalled();
  });

  it.each([
    ['another person', () => signIn('u-2')],
    ['a role without Breeze AI', () => { perms.list = [{ resource: 'automations', action: '*' }]; }],
  ])('stays text for %s', async (_who, arrange) => {
    arrange();
    await open();
    expect(screen.getByText('Created in Breeze AI')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-open-chat')).toBeNull();
  });
});

describe('states', () => {
  it('a 403 shows access denied with a way to the list, and Retry reads the flow again', async () => {
    api.getFlow.mockRejectedValue(failure(403));
    render(<FlowDetailPage flowId={ID} />);
    expect(await screen.findByTestId('flow-forbidden')).toBeInTheDocument();
    expect(screen.getByTestId('flow-forbidden-action')).toHaveAttribute('href', '/flows');
    expect(screen.queryByTestId('flow-error-action')).toBeNull();
    expect(screen.queryByTestId('flow-not-found')).toBeNull();
    api.getFlow.mockRejectedValue(failure(404));
    await userEvent.click(screen.getByTestId('flow-forbidden-retry'));
    expect(await screen.findByTestId('flow-not-found')).toBeInTheDocument();
  });

  it('a 404 names the object and links the list', async () => {
    api.getFlow.mockRejectedValue(failure(404));
    render(<FlowDetailPage flowId={ID} />);
    expect(await screen.findByTestId('flow-not-found')).toHaveTextContent('This flow was not found');
    expect(screen.getByTestId('flow-not-found-home')).toHaveAttribute('href', '/flows');
  });

  it('a server fault offers Retry, which reads the flow again', async () => {
    api.getFlow.mockRejectedValueOnce(failure(500));
    render(<FlowDetailPage flowId={ID} />);
    await userEvent.click(await screen.findByTestId('flow-error-action'));
    expect(await screen.findByTestId('flow-name')).toHaveTextContent('Nightly offline report');
    expect(api.getFlow).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, 'flow-forbidden'],
    [404, 'flow-not-found'],
    [500, 'flow-error'],
  ])('a %i has exactly one first-level heading, and so has the loading state before it', async (status, testId) => {
    api.getFlow.mockRejectedValue(failure(status));
    render(<FlowDetailPage flowId={ID} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await screen.findByTestId(testId);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Flow');
  });

  it('says that it is loading, also while it is not known yet whether flows are on', () => {
    api.getFlow.mockReturnValue(new Promise(() => {}));
    gate.value = { enabled: false, loaded: false };
    const { rerender } = render(<FlowDetailPage flowId={ID} />);
    expect(screen.getByTestId('flow-loading')).toBeInTheDocument();
    expect(api.getFlow).not.toHaveBeenCalled();
    gate.value = { enabled: true, loaded: true };
    rerender(<FlowDetailPage flowId={ID} />);
    expect(screen.getByTestId('flow-loading')).toBeInTheDocument();
    expect(api.getFlow).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('flow-detail')).toBeNull();
  });

  it('a refresh that fails after an action keeps the flow on screen and says so', async () => {
    api.getFlow.mockResolvedValueOnce(flow({ status: 'enabled' })).mockRejectedValueOnce(failure(500));
    api.disableFlow.mockResolvedValue({ ok: true, cancelledRuns: 0 });
    await open();
    await openMore();
    await userEvent.click(screen.getByTestId('flow-disable'));
    await userEvent.click(screen.getByTestId('flow-disable-confirm'));
    expect(await screen.findByTestId('flow-refresh-failed')).toBeInTheDocument();
    expect(screen.getByTestId('flow-name')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-error')).toBeNull();
  });
});

describe('the next flow, and an ended session', () => {
  it('a dialog of one flow is not open on the next', async () => {
    const next = '9f1c0f4e-0000-4000-8000-000000000002';
    api.getFlow.mockImplementation(async (id: string) => flow(id === next ? { id: next, name: 'Second flow' } : {}));
    const { rerender } = render(<FlowDetailPage flowId={ID} />);
    await screen.findByTestId('flow-name');
    await openMore();
    await userEvent.click(screen.getByTestId('flow-delete'));
    expect(screen.getByTestId('flow-delete-confirm')).toBeInTheDocument();
    rerender(<FlowDetailPage flowId={next} />);
    await waitFor(() => expect(screen.getByTestId('flow-name')).toHaveTextContent('Second flow'));
    expect(screen.queryByTestId('flow-delete-confirm')).toBeNull();
    expect(api.deleteFlowDraft).not.toHaveBeenCalled();
  });

  it('a 401 draws no error: the sign-in redirect handles it', async () => {
    api.getFlow.mockRejectedValue(failure(401));
    render(<FlowDetailPage flowId={ID} />);
    await act(async () => {});
    expect(screen.getByTestId('flow-loading')).toBeInTheDocument();
    for (const id of ['flow-error', 'flow-forbidden', 'flow-not-found']) expect(screen.queryByTestId(id)).toBeNull();
  });
});

describe('links to the record', () => {
  it.each([
    ['', 'flow-steps', ''],
    ['#overview', 'flow-steps', '#overview'],
    ['#runs', 'flow-runs-tab', '#runs'],
    ['#webhook', 'flow-webhook-panel', '#webhook'],
    ['#step-notify', 'flow-steps', '#step-notify'],
  ])('/flows/<id>%s opens %s and keeps the address', async (hash, panel, kept) => {
    api.getFlow.mockResolvedValue(webhookFlow());
    await open(hash);
    expect(screen.getByRole('tabpanel')).toContainElement(await screen.findByTestId(panel));
    expect(screen.getAllByRole('tab', { selected: true })).toHaveLength(1);
    expect(window.location.hash).toBe(kept);
  });

  it('#step-<id> stays in the hash and shows the overview with that step selected', async () => {
    await open('#step-notify');
    expect(screen.getByTestId('flow-tab-overview')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('flow-step-notify')).toHaveAttribute('aria-current', 'true');
    expect(window.location.hash).toBe('#step-notify');
  });

  it('the step link of an issue selects the step and stays on the overview', async () => {
    await open();
    await userEvent.click(within(screen.getByTestId('flow-issues')).getByRole('link', { name: 'notify' }));
    await waitFor(() => expect(screen.getByTestId('flow-step-notify')).toHaveAttribute('aria-current', 'true'));
    expect(window.location.hash).toBe('#step-notify');
    expect(screen.getByTestId('flow-tab-overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('a tab opened from a selected step takes its place in the hash, and Back returns to the step', async () => {
    await open('#step-notify');
    await userEvent.click(screen.getByTestId('flow-tab-runs'));
    expect(window.location.hash).toBe('#runs');
    expect(await screen.findByTestId('flow-runs-tab')).toBeInTheDocument();
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe('#step-notify'));
    expect(await screen.findByTestId('flow-step-notify')).toHaveAttribute('aria-current', 'true');
  });

  it('#webhook on a flow without a webhook becomes the overview, without a history entry', async () => {
    const before = window.history.length;
    await open('#webhook');
    expect(await screen.findByTestId('flow-steps')).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#overview'));
    expect(window.history.length).toBe(before);
    expect(screen.queryByTestId('flow-tab-webhook')).toBeNull();
    expect(api.listWebhookDeliveries).not.toHaveBeenCalled();
  });
});

describe('actions', () => {
  const primary = () =>
    [...within(screen.getByTestId('flow-actions')).queryAllByRole('button')].map((b) => b.getAttribute('data-testid')).filter((id) => id !== 'flow-more');

  it.each([
    ['a draft', flow(), ['flow-enable'], ['flow-delete']],
    ['an enabled flow', flow({ status: 'enabled' }), ['flow-run-now'], ['flow-disable']],
    ['a paused flow', flow({ status: 'paused', pausedReason: 'drift' }), ['flow-enable'], ['flow-disable']],
  ])('%s has one primary action, the others are under More', async (_name, answer, front, more) => {
    api.getFlow.mockResolvedValue(answer);
    await open();
    expect(primary()).toEqual(front);
    expect(screen.getByTestId('flow-edit')).toHaveAttribute('href', `/flows/${ID}/edit`);
    for (const id of more) expect(screen.queryByTestId(id)).toBeNull();
    await openMore();
    expect(menu()).toEqual(more);
  });

  it('a disabled flow has nothing under More, so there is no menu', async () => {
    api.getFlow.mockResolvedValue(flow({ status: 'disabled', enabledPublicationSeq: 1 }));
    await open();
    expect(primary()).toEqual(['flow-enable']);
    expect(screen.queryByTestId('flow-more')).toBeNull();
  });

  it.each([
    ['flow-delete', flow(), 'flow-delete-confirm', 'Delete this draft?', api.deleteFlowDraft],
    ['flow-disable', flow({ status: 'enabled' }), 'flow-disable-confirm', 'Disable flow', api.disableFlow],
  ])('%s asks its own question once, and Cancel sends nothing', async (id, answer, confirm, title, send) => {
    api.getFlow.mockResolvedValue(answer);
    await open();
    await openMore();
    await userEvent.click(screen.getByTestId(id));
    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toContainElement(screen.getByTestId(confirm));
    expect(dialogs[0]).toHaveTextContent(title);
    await userEvent.click(within(dialogs[0]!).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(send).not.toHaveBeenCalled();
    expect(api.getFlow).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a draft', flow()],
    ['an enabled flow, which could run now', flow({ status: 'enabled' })],
  ])('a read-only viewer has no action at all on %s', async (_name, answer) => {
    api.getFlow.mockResolvedValue(answer);
    perms.list = [{ resource: 'automations', action: 'read' }];
    await open();
    expect(screen.queryByTestId('flow-run-now')).toBeNull();
    expect(screen.queryByTestId('flow-actions')).toBeNull();
    expect(screen.queryByTestId('flow-more')).toBeNull();
  });
});

describe('delete', () => {
  const askDelete = async () => {
    await openMore();
    await userEvent.click(screen.getByTestId('flow-delete'));
  };
  const confirmDelete = () => userEvent.click(screen.getByTestId('flow-delete-confirm'));
  const held = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };

  it('sends the version that was on screen when the question opened, not one read behind it', async () => {
    const second = held<unknown>();
    api.getFlow.mockResolvedValueOnce(flow()).mockReturnValueOnce(second.promise);
    api.enableFlow.mockRejectedValue(new ActionError('x', 409, 'version_conflict', { error: 'version_conflict' }));
    api.deleteFlowDraft.mockRejectedValue(new ActionError('x', 409, 'version_conflict', { error: 'version_conflict' }));
    await open();
    // A refused enable reads the flow again; the answer comes while the delete question is open.
    await userEvent.click(screen.getByTestId('flow-enable'));
    await userEvent.click(screen.getByTestId('flow-enable-confirm'));
    await waitFor(() => expect(api.getFlow).toHaveBeenCalledTimes(2));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await askDelete();
    await act(async () => second.resolve(flow({ definitionVersion: 4, name: 'Changed by somebody else' })));
    expect(screen.getByTestId('flow-name')).toHaveTextContent('Changed by somebody else');

    api.getFlow.mockResolvedValue(flow({ definitionVersion: 4, name: 'Changed by somebody else' }));
    await confirmDelete();
    expect(api.deleteFlowDraft).toHaveBeenCalledWith(ID, 3);
    // The refusal closes the question and reads the flow again; asked anew, it is about what is on screen now.
    await waitFor(() => expect(screen.queryByTestId('flow-delete-confirm')).toBeNull());
    expect(api.getFlow).toHaveBeenCalledTimes(3);
    expect(navigation.navigateTo).not.toHaveBeenCalled();
    await askDelete();
    await confirmDelete();
    expect(api.deleteFlowDraft).toHaveBeenLastCalledWith(ID, 4);
  });

  it.each([
    ['closed', (view: ReturnType<typeof render>) => view.unmount()],
    ['showing another flow', (view: ReturnType<typeof render>) => view.rerender(<FlowDetailPage flowId="9f1c0f4e-0000-4000-8000-000000000002" />)],
  ])('an answer that comes when the page is %s does not navigate', async (_name, leave) => {
    const answer = held<void>();
    api.deleteFlowDraft.mockReturnValue(answer.promise);
    const view = render(<FlowDetailPage flowId={ID} />);
    await screen.findByTestId('flow-name');
    await askDelete();
    await confirmDelete();
    leave(view);
    await act(async () => answer.resolve());
    expect(api.deleteFlowDraft).toHaveBeenCalledTimes(1);
    expect(navigation.navigateTo).not.toHaveBeenCalled();
  });

  it('a 401 says nothing and goes nowhere: the sign-in redirect handles it', async () => {
    api.deleteFlowDraft.mockRejectedValue(new ActionError('Unauthorized', 401));
    await open();
    await askDelete();
    await confirmDelete();
    await waitFor(() => expect(screen.getByTestId('flow-delete-confirm')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(api.deleteFlowDraft).toHaveBeenCalledTimes(1);
    expect(toast.showToast).not.toHaveBeenCalled();
    expect(navigation.navigateTo).not.toHaveBeenCalled();
    expect(api.getFlow).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('flow-delete-has-history')).toBeNull();
  });
});

describe('header', () => {
  it('gives the description a line of its own, and limits only its text', async () => {
    await open();
    const text = screen.getByText('Lists offline devices');
    expect(text).toHaveClass('max-w-2xl');
    expect(text).not.toHaveClass('basis-full');
    expect(text.parentElement).toHaveClass('basis-full');
    expect(text.parentElement).not.toHaveClass('max-w-2xl');
  });

  it('names the organization with a link to its record, and copies the slug alone', async () => {
    await open();
    expect(screen.getByTestId('flow-org-link')).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('flow-org-link')).toHaveTextContent('Acme Dental');
    expect(screen.getByTestId('flow-slug').textContent).toBe('nightly_offline');
    expect(screen.getByTestId('flow-status')).toHaveTextContent('Draft');
    expect(within(screen.getByRole('navigation')).getByRole('link')).toHaveAttribute('href', '/flows');
    expect(screen.getByTestId('flow-back')).toBe(within(screen.getByRole('navigation')).getByRole('link'));
    expect(within(screen.getByTestId('flow-tabs')).getAllByRole('tab')).not.toHaveLength(0);
  });

  it('a partner-wide flow shows its badge and no organization', async () => {
    api.getFlow.mockResolvedValue(flow({ ownerScope: 'partner', orgId: null, partnerId: 'p-1' }));
    await open();
    expect(screen.getByTestId('flow-scope-badge')).toHaveTextContent('Partner-wide');
    expect(screen.queryByTestId('flow-org-link')).toBeNull();
  });

  it('draws the banners in the order moved from, shadow, paused, refusal', async () => {
    api.getFlow.mockResolvedValue(flow({
      status: 'paused', pausedReason: 'drift',
      convertedFrom: { automationId: 'a-1', name: 'Nightly cleanup', conversionId: 'c-1', state: 'shadow' },
      lastAdmissionRefusal: { at: '2026-10-25T02:00:00.000Z', code: 'owner_monthly_cap_reached' },
    }));
    await open();
    const ids = ['flow-moved-from', 'flow-shadowing-notice', 'flow-paused-reason', 'flow-refusal-banner'];
    const drawn = [...screen.getByTestId('flow-banners').querySelectorAll('[data-testid]')].map((el) => el.getAttribute('data-testid'));
    expect(drawn.filter((id) => ids.includes(id!))).toEqual(ids);
    // Each stands in a box of the header's own, which keeps the space between them.
    for (const id of ids) expect(screen.getByTestId(id).parentElement!.parentElement).toBe(screen.getByTestId('flow-banners'));
  });

  it('a notice stays the same element when one above it goes away', async () => {
    let answer: (value: unknown) => void = () => {};
    api.getFlow
      .mockResolvedValueOnce(webhookFlow({ status: 'paused', pausedReason: 'drift' }))
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    api.enableFlow.mockResolvedValue({ ok: true, flow: {}, publication: {}, webhookSecretInvalidated: true });
    await open();
    await userEvent.click(screen.getByTestId('flow-enable'));
    await userEvent.click(screen.getByTestId('flow-enable-confirm'));
    const notice = await screen.findByTestId('flow-webhook-secret-invalidated');
    expect(screen.getByTestId('flow-paused-reason')).toBeInTheDocument();
    await act(async () => answer(webhookFlow({ status: 'enabled' })));
    expect(screen.queryByTestId('flow-paused-reason')).toBeNull();
    expect(screen.getByTestId('flow-webhook-secret-invalidated')).toBe(notice);
  });

  it('has no empty banner area when there is nothing to say', async () => {
    await open();
    expect(screen.queryByTestId('flow-banners')).toBeNull();
  });
});

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<Record<string, unknown>>()), fetchWithAuth }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
const nav = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: nav }));

import { FLOW_BULK_MAX } from '@breeze/shared';
import { useFlowListActions } from './flowListActions';
import type { ObjectAction } from '../shared/list/types';

type Row = Parameters<ObjectAction<never, never>['appliesTo']>[0];

const flows: Record<string, { id: string; name: string; status: string; definitionVersion: number; effectiveTier: number }> = {
  a: { id: 'a', name: 'A', status: 'draft', definitionVersion: 3, effectiveTier: 3 },
  b: { id: 'b', name: 'B', status: 'enabled', definitionVersion: 7, effectiveTier: 1 },
  c: { id: 'c', name: 'C', status: 'disabled', definitionVersion: 2, effectiveTier: 2 },
  p: { id: 'p', name: 'P', status: 'paused', definitionVersion: 5, effectiveTier: 1 },
};

function setup() {
  const refresh = vi.fn();
  const { result } = renderHook(() =>
    useFlowListActions({ rowFor: (id) => flows[id] as never, refresh }),
  );
  const get = (id: string) => result.current.actions.find((a) => a.id === id)! as ObjectAction<Row, unknown>;
  return { get, refresh };
}

/** The hook as the page mounts it: its actions, its dialogs and its notice. */
function mount() {
  const refresh = vi.fn();
  let actions: ReturnType<typeof useFlowListActions>['actions'] = [];
  function Host() {
    const list = useFlowListActions({ rowFor: (id) => flows[id] as never, refresh });
    actions = list.actions;
    return <>{list.notice}{list.element}</>;
  }
  render(<Host />);
  const run = (id: string, ids: string[]) =>
    act(async () => {
      await (actions.find((a) => a.id === id)! as ObjectAction<Row, unknown>).run({ mode: 'ids', ids, facts: [] });
    });
  return { run, refresh };
}

function bulkAnswer(over: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({ batchId: 'x', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [], ...over }),
    { status: 200 },
  );
}

const confirmDisable = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId('flow-disable-confirm'));
  });

const confirmBulkEnable = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId('flow-bulk-enable-confirm'));
  });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('useFlowListActions', () => {
  it('Enable and Disable send each flow\'s listed version to /flows/bulk', async () => {
    fetchWithAuth.mockResolvedValue(bulkAnswer());
    const { run, refresh } = mount();
    await run('disable', ['b', 'p']);
    await confirmDisable();
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body)).toMatchObject({
      action: 'disable',
      items: [{ id: 'b', expectedVersion: 7 }, { id: 'p', expectedVersion: 5 }],
    });
    fetchWithAuth.mockClear();
    await run('enable', ['a', 'c']);
    await confirmBulkEnable();
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/flows/bulk');
    expect(JSON.parse(init.body)).toEqual({
      action: 'enable',
      items: [{ id: 'a', expectedVersion: 3 }, { id: 'c', expectedVersion: 2 }],
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('Delete draft sends nothing until the confirmation is accepted', async () => {
    const { get } = setup();
    await act(async () => {
      await get('delete_draft').run({ mode: 'ids', ids: ['a'], facts: [] });
    });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('Delete draft applies only to drafts, confirms as destructive and takes ticked rows only', () => {
    const { get } = setup();
    const del = get('delete_draft');
    expect(del.appliesTo(flows.a as never)).toBe(true);
    expect(del.appliesTo(flows.b as never)).toMatchObject({ reason: expect.any(String) });
    expect(del.confirm).toBe('destructive');
    expect(del.matching).toBe(false);
    expect(del.maxTargets).toBe(FLOW_BULK_MAX);
    expect(del.permission).toBe('automations:delete');
  });

  it('Enable skips an enabled flow and Disable skips a draft, each with a reason', () => {
    const { get } = setup();
    expect(get('enable').appliesTo(flows.b as never)).toMatchObject({ reason: expect.any(String) });
    expect(get('enable').appliesTo(flows.c as never)).toBe(true);
    expect(get('disable').appliesTo(flows.b as never)).toBe(true);
    expect(get('disable').appliesTo(flows.a as never)).toMatchObject({ reason: expect.any(String) });
  });

  it('a VERSION_CONFLICT item is named in the toast', async () => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 2, succeeded: 1, skipped: 1, skippedReasons: { VERSION_CONFLICT: 1 } }),
    );
    const { run } = mount();
    await run('enable', ['a', 'c']);
    await confirmBulkEnable();
    const arg = toast.mock.calls[0]![0];
    expect(arg.type).toBe('warning');
    expect(arg.detail).toMatch(/changed since the list loaded/i);
  });

  it.each([
    ['DELEGATION_SCOPE_RESTRICTED', /limited to some sites/i],
    ['SLUG_UNAVAILABLE', /name is already used/i],
    ['CONVERSION_NOT_SWITCHED', /not switched/i],
  ])('a %s item is named in the toast', async (code, words) => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 2, succeeded: 1, skipped: 1, skippedReasons: { [code]: 1 } }),
    );
    const { run } = mount();
    await run('enable', ['a', 'c']);
    await confirmBulkEnable();
    const arg = toast.mock.calls[0]![0];
    expect(arg.type).toBe('warning');
    expect(arg.detail).toMatch(words);
  });

  it('an unchanged flow is reported as already in that state, not as a success', async () => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 1, succeeded: 0, unchanged: 1, skippedReasons: { NOT_ENABLED: 1 } }),
    );
    const { run } = mount();
    await run('disable', ['b']);
    await confirmDisable();
    expect(toast.mock.calls.some(([a]) => a.type === 'success')).toBe(false);
  });

  it('the request-level 403 for a non-interactive session toasts a clear error, never a success', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'interactive_session_required' }), { status: 403 }),
    );
    const { run, refresh } = mount();
    await run('enable', ['a', 'c']);
    await confirmBulkEnable();
    const types = toast.mock.calls.map(([a]) => a.type);
    expect(types).toEqual(['error']);
    expect(toast.mock.calls[0]![0].message).toMatch(/signed-in browser session/i);
    expect(refresh).toHaveBeenCalled();
  });

  it('Open is a row action that goes to the flow page; Enable and Disable are row and bulk', () => {
    const { get } = setup();
    expect(get('open').surfaces).toEqual(['row']);
    get('open').run({ mode: 'ids', ids: ['a'], facts: [] });
    expect(nav).toHaveBeenCalledWith('/flows/a');
    expect(get('enable').surfaces).toEqual(['row', 'bulk']);
    expect(get('disable').surfaces).toEqual(['row', 'bulk']);
    expect(get('delete_draft').surfaces).toEqual(['bulk']);
  });
});

describe('Disable from the list', () => {
  it.each([
    { ids: ['b'], title: 'Disable "B"', text: 'cancels runs that are in progress' },
    { ids: ['b', 'p'], title: 'Disable 2 flows', text: 'cancels their runs that are in progress' },
  ])('asks first and says that runs in progress are cancelled ($title)', async ({ ids, title, text }) => {
    fetchWithAuth.mockResolvedValue(bulkAnswer({ total: ids.length, succeeded: ids.length }));
    const { run } = mount();
    await run('disable', ids);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: title })).toHaveTextContent(text);

    await confirmDisable();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body)).toMatchObject({ action: 'disable', items: ids.map((id) => ({ id })) });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    { ids: ['a', 'b', 'p', 'c'], title: 'Disable 2 flows', leftOut: '2 of the selected flows are left out, because they are not enabled.', sent: ['b', 'p'] },
    { ids: ['b', 'c'], title: 'Disable "B"', leftOut: '1 of the selected flows is left out, because it is not enabled.', sent: ['b'] },
  ])('counts and sends only the flows that can be disabled ($title)', async ({ ids, title, leftOut, sent }) => {
    fetchWithAuth.mockResolvedValue(bulkAnswer({ total: sent.length, succeeded: sent.length }));
    const { run } = mount();
    await run('disable', ids);
    expect(screen.getByRole('dialog', { name: title })).toHaveTextContent(leftOut);
    await confirmDisable();
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body).items.map((item: { id: string }) => item.id)).toEqual(sent);
  });

  it('asks nothing when none can be disabled, and says why', async () => {
    const { run } = mount();
    await run('disable', ['a', 'c']);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'None of the selected flows is enabled, so there is nothing to disable.' }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('Cancel sends nothing', async () => {
    const { run } = mount();
    await run('disable', ['b']);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Enable for one flow', () => {
  const detail = {
    flow: {
      ...flows.a, slug: 'a', ownerScope: 'organization', orgId: 'org-1', partnerId: null, triggerType: 'webhook',
      definitionVersion: 4,
      definition: {
        version: 1, name: 'A', slug: 'a', inputs: [], trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
        steps: [{ id: 'fix', kind: 'action', tool: 'run_script', arguments: {} }],
      },
      preApprovalEligibility: { fix: { eligible: true } },
      preApprovedStepIds: [], webhook: null, convertedFrom: null,
    },
    validation: { valid: true, effectiveTier: 3, issues: [], steps: [{ id: 'fix', tool: 'run_script', tier: 3 }] },
  };
  const answers = (enable: () => Response, read: () => Response = () => new Response(JSON.stringify(detail), { status: 200 })) =>
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (init?.method === 'POST' ? enable() : read()));
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST');
  const enabled = (webhookSecretInvalidated: boolean) => () =>
    new Response(JSON.stringify({ flow: detail.flow, webhookSecretInvalidated }), { status: 200 });

  it('opens the dialog of the record and sends the approvals given in it', async () => {
    answers(enabled(false));
    const { run, refresh } = mount();
    await run('enable', ['a']);
    expect(posts()).toHaveLength(0);

    fireEvent.click(await screen.findByTestId('flow-enable-preapprove-fix'));
    fireEvent.click(screen.getByTestId('flow-enable-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]![0]).toBe('/flows/a/enable');
    expect(JSON.parse(String(posts()[0]![1].body))).toEqual({ expectedVersion: 4, preApprovedStepIds: ['fix'] });
    await waitFor(() => expect(screen.queryByTestId('flow-enable-dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByTestId('flows-webhook-secret-invalidated')).toBeNull();
  });

  it('names a flow whose webhook secret was cleared, with a link to it', async () => {
    answers(enabled(true));
    const { run } = mount();
    await run('enable', ['a']);
    fireEvent.click(await screen.findByTestId('flow-enable-confirm'));
    const notice = await screen.findByTestId('flows-webhook-secret-invalidated');
    expect(notice).toHaveTextContent(/refused until you create a new secret/i);
    expect(screen.getByRole('link', { name: 'A' })).toHaveAttribute('href', '/flows/a#webhook');
  });

  it('Cancel enables nothing', async () => {
    answers(enabled(false));
    const { run } = mount();
    await run('enable', ['a']);
    fireEvent.click(await screen.findByTestId('flow-enable-cancel'));
    await waitFor(() => expect(screen.queryByTestId('flow-enable-dialog')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it('a flow that cannot be read is an error, not an enable without questions', async () => {
    answers(enabled(false), () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    const { run } = mount();
    await run('enable', ['a']);
    expect(toast.mock.calls.map(([a]) => a.type)).toEqual(['error']);
    expect(screen.queryByTestId('flow-enable-dialog')).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('a flow that changed meanwhile is read again, so the next try sends its new version', async () => {
    let version = 4;
    answers(
      () => {
        version = 5;
        return new Response(JSON.stringify({ error: 'version_conflict' }), { status: 409 });
      },
      () => new Response(JSON.stringify({ ...detail, flow: { ...detail.flow, definitionVersion: version } }), { status: 200 }),
    );
    const { run, refresh } = mount();
    await run('enable', ['a']);
    fireEvent.click(await screen.findByTestId('flow-enable-confirm'));
    expect(await screen.findByTestId('flow-enable-error-version_conflict')).toBeInTheDocument();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('flow-enable-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.parse(String(posts()[1]![1].body))).toMatchObject({ expectedVersion: 5 });
  });
});

describe('Enable for several flows', () => {
  it('says how many would wait for a person before anything is sent', async () => {
    const { run } = mount();
    await run('enable', ['a', 'c']);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByTestId('flow-bulk-enable-dialog')).toHaveTextContent('1 of the 2 selected flows');
  });

  it('says so when none would wait', async () => {
    flows.d = { id: 'd', name: 'D', status: 'draft', definitionVersion: 1, effectiveTier: 1 };
    const { run } = mount();
    await run('enable', ['c', 'd']);
    expect(screen.getByTestId('flow-bulk-enable-dialog')).toHaveTextContent('None of the 2 selected flows');
  });

  it('Cancel sends nothing', async () => {
    const { run } = mount();
    await run('enable', ['a', 'c']);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.queryByTestId('flow-bulk-enable-dialog')).toBeNull();
  });
});

describe('The webhook secret after enabling several flows', () => {
  /** Rows of the list, by id; `triggerTypes` is what the list knows of the triggers. */
  const rows: Record<string, unknown> = {
    w1: { id: 'w1', name: 'Hook one', status: 'disabled', definitionVersion: 1, effectiveTier: 1, triggerType: 'schedule', triggerTypes: ['schedule', 'webhook'] },
    w2: { id: 'w2', name: 'Hook two', status: 'disabled', definitionVersion: 1, effectiveTier: 1, triggerType: 'webhook', triggerTypes: ['webhook'] },
    s1: { id: 's1', name: 'Nightly', status: 'disabled', definitionVersion: 1, effectiveTier: 1, triggerType: 'schedule', triggerTypes: ['schedule'] },
  };
  const read = (id: string, secretFingerprint: string | null) =>
    new Response(JSON.stringify({ flow: { ...(rows[id] as object), webhook: { secretFingerprint } }, validation: { valid: true } }), { status: 200 });
  const reads = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method !== 'POST').map(([url]) => url);

  beforeEach(() => Object.assign(flows, rows));

  const enable = async (ids: string[], outcomes: Record<string, string>, answer: (id: string) => Response) => {
    const results = ids.map((id) => ({ id, outcome: outcomes[id] ?? 'succeeded' }));
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? bulkAnswer({ total: ids.length, succeeded: results.filter((r) => r.outcome === 'succeeded').length, results })
        : answer(url.split('/').pop()!));
    const { run } = mount();
    await run('enable', ids);
    await confirmBulkEnable();
  };

  it('names the flows whose secret is gone, each with a link to where a new one is made', async () => {
    await enable(['w1', 'w2', 's1'], {}, (id) => read(id, id === 'w1' ? null : 'abcd'));
    const notice = await screen.findByTestId('flows-webhook-secret-invalidated');
    expect(notice).toHaveTextContent('Hook one');
    expect(notice).not.toHaveTextContent('Hook two');
    expect(screen.getByRole('link', { name: 'Hook one' })).toHaveAttribute('href', '/flows/w1#webhook');
    // A flow without a webhook has no secret to lose.
    expect(reads()).toEqual(['/flows/w1', '/flows/w2']);
  });

  it('asks nothing of a flow that was not enabled', async () => {
    await enable(['w1', 'w2'], { w1: 'skipped' }, (id) => read(id, 'abcd'));
    await waitFor(() => expect(reads()).toEqual(['/flows/w2']));
    expect(screen.queryByTestId('flows-webhook-secret-invalidated')).toBeNull();
    expect(screen.queryByTestId('flows-webhook-secret-unread')).toBeNull();
  });

  it('names a flow that could not be read after it, and Retry reads it again', async () => {
    let up = false;
    await enable(['w1', 'w2'], {}, (id) =>
      id === 'w1' && !up ? new Response('{}', { status: 500 }) : read(id, id === 'w1' ? null : 'abcd'));
    const unread = await screen.findByTestId('flows-webhook-secret-unread');
    expect(unread).toHaveTextContent(/could not be read/i);
    expect(screen.getByRole('link', { name: 'Hook one' })).toHaveAttribute('href', '/flows/w1#webhook');
    expect(screen.queryByTestId('flows-webhook-secret-invalidated')).toBeNull();

    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('flows-webhook-secret-invalidated')).toHaveTextContent('Hook one');
    expect(screen.queryByTestId('flows-webhook-secret-unread')).toBeNull();
  });

  it('does not wait for the reads to say what the enable did', async () => {
    await enable(['w1', 'w2'], {}, () => new Promise(() => {}) as never);
    await waitFor(() => expect(screen.queryByTestId('flow-bulk-enable-dialog')).toBeNull());
    expect(toast).toHaveBeenCalled();
  });
});

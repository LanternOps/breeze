import type { NetworkAssetListRow } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { ActionError } from '@/lib/runAction';
import { gateBulkAction } from '../shared/list/BulkBar';
import type { ActionTargets, RowFacts } from '../shared/list/types';
import { networkAssetBulkActions, networkAssetRowFacts } from './networkAssetBulkActions';
import type { NetworkAssetQuery } from './networkAssetSource';

const fetchMock = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: toast,
}));

const t = i18n.t.bind(i18n) as typeof i18n.t;
const ORG_NAMES: Record<string, string> = { o1: 'Fabrikam', o2: 'Contoso', o3: 'Adatum' };
const facts = (orgId: string): RowFacts => ({ class: 'network', status: 'pending', orgId, siteId: 's1', decommissioned: false });
const targets = (...orgs: string[]): ActionTargets<NetworkAssetQuery> => ({ mode: 'ids', ids: orgs.map((_, i) => `a${i + 1}`), facts: orgs.map(facts) });
const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const onChanged = vi.fn();
const confirm = vi.fn();
const action = (id: string) => networkAssetBulkActions({ t, onChanged, orgNameOf: (o) => ORG_NAMES[o] ?? o, confirm }).find((a) => a.id === id)!;
const sent = () => fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method, JSON.parse(String((init as RequestInit).body))]);
const toasts = () => toast.mock.calls.map(([toastProps]) => [toastProps.type, toastProps.message]);

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  confirm.mockReset();
});

describe('which rows and how many', () => {
  const ROW = {} as NetworkAssetListRow;
  const gate = (id: string, orgs: string[]) =>
    gateBulkAction(action(id), { mode: 'ids', rows: new Map(orgs.map((org, i) => [`a${i}`, { row: ROW, facts: facts(org) }])) });

  it.each(['approve', 'dismiss'])('%s: ticked rows only, with devices:write, on the bulk bar', (id) => {
    expect(action(id)).toMatchObject({ permission: 'devices:write', surfaces: ['bulk'], matching: false });
    // The rows of another page are known by their facts alone.
    expect(action(id).appliesToFacts!(facts('o1'))).toBe(true);
  });

  it.each(['approve', 'dismiss'])('%s takes 200 assets and says so above that', (id) => {
    expect(gate(id, Array(200).fill('o1'))).toMatchObject({ eligible: 200, reason: null });
    expect(gate(id, Array(201).fill('o1')).reason).toBe('Choose at most 200 assets');
  });

  it.each(['approve', 'dismiss'])('%s is off for the rows of two customers and says why', (id) => {
    expect(gate(id, ['o1', 'o2']).reason).toBe(i18n.t('common:list.bulk.mixedOrg'));
    expect(gate(id, ['o1', 'o1']).reason).toBeNull();
  });

  it('reads the facts of a row, also one of Printers', () => {
    const row = { id: 'a1', orgId: 'o1', siteId: 's1', facts: { approvalStatus: 'approved' } } as NetworkAssetListRow;
    expect(networkAssetRowFacts(row)).toEqual({ class: 'network', status: 'approved', orgId: 'o1', siteId: 's1', decommissioned: false });
    expect(networkAssetRowFacts({ ...row, facts: null })).toMatchObject({ orgId: 'o1', siteId: 's1' });
  });
});

describe.each([
  { id: 'approve', path: '/discovery/assets/bulk-approve', count: 'approvedCount', done: 'approved' },
  { id: 'dismiss', path: '/discovery/assets/bulk-dismiss', count: 'dismissedCount', done: 'dismissed' },
])('$id for one customer', ({ id, path, count, done }) => {
  it('sends the ids with the organization of the rows, asks nothing, then reads the list again', async () => {
    fetchMock.mockResolvedValue(answer(200, { [count]: 2 }));
    await action(id).run(targets('o1', 'o1'));
    expect(sent()).toEqual([[`${path}?orgId=o1`, 'POST', { assetIds: ['a1', 'a2'] }]]);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ skipOrgIdInjection: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(toasts()).toEqual([['success', `2 assets ${done}`]]);
    expect(onChanged.mock.calls).toEqual([['done']]);
  });

  it('says how many the server changed: one, fewer than sent, or no number', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, { [count]: 1 })).mockResolvedValueOnce(answer(200, { [count]: 1 })).mockResolvedValueOnce(answer(200, {}));
    await action(id).run(targets('o1'));
    await action(id).run(targets('o1', 'o1', 'o1'));
    await action(id).run(targets('o1'));
    expect(toasts()).toEqual([
      ['success', `1 asset ${done}`],
      ['warning', `1 of 3 assets ${done}. The others were not changed.`],
      ['success', `The selected assets were ${done}`],
    ]);
  });

  it('fewer than sent: the answer names none, so the message says that and all ticks stay', async () => {
    fetchMock.mockResolvedValue(answer(200, { [count]: 1 }));
    await action(id).run(targets('o1', 'o1', 'o1'));
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: 'warning', message: `1 of 3 assets ${done}. The others were not changed.`, detail: 'The answer does not say which ones. Your selection stays as it is.',
    });
    expect(onChanged.mock.calls).toEqual([['unknown']]);
  });

  it.each([403, 404, 409])('a refusal (%i) says so and leaves list and ticks alone', async (status) => {
    fetchMock.mockResolvedValue(answer(status, { error: 'Asset not found' }));
    await expect(action(id).run(targets('o1'))).rejects.toBeInstanceOf(ActionError);
    expect(toasts()).toEqual([['error', expect.any(String)]]);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each([['no answer', () => Promise.reject(new TypeError('Failed to fetch'))], ['a 500', () => Promise.resolve(answer(500, { error: 'boom' }))]])(
    '%s: a warning that it is not known, never "failed", and the list is read again',
    async (_name, respond) => {
      fetchMock.mockImplementation(respond);
      await expect(action(id).run(targets('o1'))).rejects.toBeInstanceOf(ActionError);
      expect(toasts()).toEqual([['warning', expect.stringContaining(`not known whether the selected assets were ${done}`)]]);
      // Not 'done': the ticks stay, so that the same assets can be tried again.
      expect(onChanged.mock.calls).toEqual([['unknown']]);
    },
  );

  it('an ended session shows nothing: the sign-in page takes over', async () => {
    fetchMock.mockResolvedValue(answer(401, null));
    await expect(action(id).run(targets('o1'))).rejects.toMatchObject({ status: 401 });
    expect(toast).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('sends nothing for "all matching" or for rows whose customer is not known', async () => {
    await expect(action(id).run({ mode: 'matching', query: { url: '' }, excluded: [] })).rejects.toThrow();
    await expect(action(id).run({ mode: 'ids', ids: ['a1', 'a2'], facts: [facts('o1')] })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('approve for several customers', () => {
  it('asks with the number of each, sorted by name, and sends one request without an organization', async () => {
    confirm.mockResolvedValue(true);
    fetchMock.mockResolvedValue(answer(200, { approvedCount: 4 }));
    await action('approve').run(targets('o1', 'o2', 'o1', 'o3'));
    expect(confirm).toHaveBeenCalledWith([
      { orgId: 'o3', orgName: 'Adatum', count: 1 }, { orgId: 'o2', orgName: 'Contoso', count: 1 }, { orgId: 'o1', orgName: 'Fabrikam', count: 2 },
    ]);
    expect(sent()).toEqual([['/discovery/assets/bulk-approve', 'POST', { assetIds: ['a1', 'a2', 'a3', 'a4'] }]]);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ skipOrgIdInjection: true });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('refused in the question: no request, no message, nothing read again', async () => {
    confirm.mockResolvedValue(false);
    await action('approve').run(targets('o1', 'o2'));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

it('dismiss for several customers sends nothing and says why', async () => {
  await action('dismiss').run(targets('o1', 'o2'));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(toasts()).toEqual([['error', 'Dismiss the assets of one organization at a time']]);
  expect(onChanged).not.toHaveBeenCalled();
});

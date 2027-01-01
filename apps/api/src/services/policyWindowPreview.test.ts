import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceWindow } from './deviceWindows';

const h = vi.hoisted(() => ({
  windows: vi.fn(),
  resolve: vi.fn(),
  saveCheck: vi.fn(),
}));

vi.mock('./deviceWindows', () => ({ readDeviceWindows: h.windows }));
vi.mock('./softwareDeploymentOps', () => ({ resolveSoftwareTargetDeviceIds: h.resolve }));
vi.mock('./groupTargetSaveRule', () => ({ checkGroupTargetsForSave: h.saveCheck }));

import { countPolicyWindows, countPolicyWindowsByGroup, policyWindowStateOf, previewPolicyWindows, type PreviewPolicyWindowsInput } from './policyWindowPreview';

const NOW = new Date('2027-06-10T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const part = (fromNowMs: number) => ({ opensAt: new Date(NOW.getTime() + fromNowMs), closesAt: new Date(NOW.getTime() + fromNowMs + 2 * HOUR) });
/** Open since an hour, for `minutes` more. */
const closing = (minutes: number) => ({ opensAt: new Date(NOW.getTime() - HOUR), closesAt: new Date(NOW.getTime() + minutes * 60_000) });
const window = (over: Partial<DeviceWindow> = {}): DeviceWindow => ({ open: null, next: null, timezone: 'UTC', suppressPatching: false, ...over });
const OPEN = window({ open: part(-HOUR), next: part(23 * HOUR) });
const countsOf = (windows: Array<DeviceWindow | null>) => {
  h.windows.mockResolvedValue(new Map(windows.map((value, i) => [`d${i}`, value])));
  return countPolicyWindows(windows.map((_, i) => `d${i}`), NOW);
};

beforeEach(() => {
  vi.resetAllMocks();
  h.saveCheck.mockResolvedValue({ ok: true, warnings: [] });
  h.resolve.mockResolvedValue({ deviceIds: ['d0'] });
  h.windows.mockResolvedValue(new Map([['d0', OPEN]]));
});

describe('the state of a device', () => {
  it.each([
    ['open', OPEN],
    ['open', window({ open: part(-HOUR) })],
    ['later', window({ next: part(HOUR) })],
    ['later', window({ next: part(35 * DAY) })],
    ['too_late', window({ next: part(35 * DAY + 1) })],
    ['none', null],
  ] as const)('is %s', (state, value) => {
    expect(policyWindowStateOf(value, NOW)).toBe(state);
  });

  it('a window with less than 15 minutes left counts as over, as for the scheduler: its next opening decides', async () => {
    expect(policyWindowStateOf(window({ open: closing(15) }), NOW)).toBe('open');
    expect(policyWindowStateOf(window({ open: closing(14), next: part(DAY) }), NOW)).toBe('later');
    expect(policyWindowStateOf(window({ open: closing(14) }), NOW)).toBe('too_late');
    expect(await countsOf([window({ open: closing(5), next: part(DAY) })])).toMatchObject({
      withWindow: 1, openNow: 0, nextOpening: { at: '2027-06-11T12:00:00.000Z', timezone: 'UTC' },
    });
  });

  it('no opening in reach is too late, not none', async () => {
    expect(policyWindowStateOf(window(), NOW)).toBe('too_late');
    expect(await countsOf([window()])).toMatchObject({
      withoutWindow: { none: 0, opensTooLate: 1 }, nextOpening: null, lastDeviceOpening: null,
    });
  });
});

describe('the counts', () => {
  it('with a window plus without a window is every device', async () => {
    const counts = await countsOf([OPEN, window({ next: part(HOUR) }), null, null, window({ next: part(40 * DAY) }), window()]);
    expect(counts).toMatchObject({ devices: 6, withWindow: 2, withoutWindow: { none: 2, opensTooLate: 2 } });
    expect(counts.withWindow + counts.withoutWindow.none + counts.withoutWindow.opensTooLate).toBe(counts.devices);
  });

  it('open now is a part of with a window', async () => {
    expect(await countsOf([OPEN, OPEN, window({ next: part(HOUR) })])).toMatchObject({ withWindow: 3, openNow: 2 });
  });

  it('an opening after 35 days is too late, and is no opening of the deployment', async () => {
    expect(await countsOf([window({ next: part(DAY) }), window({ next: part(36 * DAY) })])).toMatchObject({
      withWindow: 1,
      withoutWindow: { none: 0, opensTooLate: 1 },
      lastDeviceOpening: { at: '2027-06-11T12:00:00.000Z', timezone: 'UTC' },
    });
  });

  it('counts the windows that suppress patching, of the devices that will use one', async () => {
    expect(await countsOf([
      window({ open: part(-HOUR), suppressPatching: true }),
      window({ next: part(HOUR), suppressPatching: true }),
      window({ next: part(40 * DAY), suppressPatching: true }),
      window({ next: part(HOUR) }),
    ])).toMatchObject({ suppressPatching: 2 });
  });

  it('names the first and the last opening, each in the zone of its own window', async () => {
    expect(await countsOf([
      window({ next: part(2 * DAY), timezone: 'Europe/Berlin' }),
      window({ next: part(9 * DAY), timezone: 'America/New_York' }),
      window({ next: part(3 * DAY) }),
    ])).toMatchObject({
      nextOpening: { at: '2027-06-12T12:00:00.000Z', timezone: 'Europe/Berlin' },
      lastDeviceOpening: { at: '2027-06-19T12:00:00.000Z', timezone: 'America/New_York' },
    });
  });

  it('a device whose window is open now waits for no opening', async () => {
    expect(await countsOf([OPEN, window({ next: part(2 * DAY) })])).toMatchObject({
      nextOpening: { at: '2027-06-12T12:00:00.000Z' }, lastDeviceOpening: { at: '2027-06-12T12:00:00.000Z' },
    });
    expect(await countsOf([OPEN])).toMatchObject({ nextOpening: null, lastDeviceOpening: null });
  });

  it('no device has a window', async () => {
    expect(await countsOf([null, null])).toEqual({
      devices: 2, withWindow: 0, openNow: 0, withoutWindow: { none: 2, opensTooLate: 0 },
      suppressPatching: 0, nextOpening: null, lastDeviceOpening: null,
    });
  });
});

describe('the preview', () => {
  const input = (target: PreviewPolicyWindowsInput['target']): PreviewPolicyWindowsInput => ({
    auth: { scope: 'organization' } as never, permissions: { allowedSiteIds: ['s1'] } as never, orgId: 'org-1', target, now: NOW,
  });

  it('counts the devices that the create resolves, for the caller\'s organization and sites', async () => {
    const target = { targetType: 'devices' as const, targetIds: ['d0', 'd1'] };
    const result = await previewPolicyWindows(input(target));
    expect(h.resolve).toHaveBeenCalledWith('org-1', { allowedSiteIds: ['s1'] }, target);
    expect(h.windows).toHaveBeenCalledWith(['d0'], NOW);
    expect(result).toMatchObject({
      status: 200, body: { asOf: NOW.toISOString(), organizations: [{ orgId: 'org-1', counts: { devices: 1, openNow: 1 } }] },
    });
  });

  it.each([
    [{ error: 'Access to one or more device sites denied', status: 403, deviceIds: [] }, 403],
    [{ error: 'No devices resolved for the selected target scope', status: 400, deviceIds: [] }, 400],
    [{ error: 'Site targeting is not implemented for software deployments', deviceIds: [] }, 400],
  ])('gives the refusal of the create: %j', async (refusal, status) => {
    h.resolve.mockResolvedValue(refusal);
    expect(await previewPolicyWindows(input({ targetType: 'all' }))).toEqual({ status, body: { error: refusal.error } });
    expect(h.windows).not.toHaveBeenCalled();
  });

  it('refuses a broken group as the create does', async () => {
    const groups = input({ targetType: 'groups', targetIds: ['g1'] });
    h.saveCheck.mockResolvedValueOnce({ ok: false, body: { error: 'broken', code: 'GROUP_TARGET_BROKEN' } });
    expect(await previewPolicyWindows(groups)).toEqual({ status: 400, body: { error: 'broken', code: 'GROUP_TARGET_BROKEN' } });
    expect(h.saveCheck).toHaveBeenLastCalledWith(['g1'], { orgId: 'org-1' }, groups.auth);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('checks a filter as the create does, and resolves the form that the check returns', async () => {
    expect(await previewPolicyWindows(input({ targetType: 'filter', targetFilter: { operator: 'AND', conditions: [{ field: 'nope', operator: 'equals', value: 'x' }] } })))
      .toMatchObject({ status: 400, body: { error: 'Invalid filter conditions' } });
    expect(h.resolve).not.toHaveBeenCalled();

    const targetFilter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] };
    expect((await previewPolicyWindows(input({ targetType: 'filter', targetFilter }))).status).toBe(200);
    expect(h.resolve).toHaveBeenCalledWith('org-1', expect.anything(), { targetType: 'filter', targetFilter });
  });

  it('a failed read of the windows is an error, never a count', async () => {
    h.windows.mockRejectedValue(new Error('read failed'));
    await expect(previewPolicyWindows(input({ targetType: 'all' }))).rejects.toThrow('read failed');
  });
});

describe('the counts of several organizations', () => {
  it('come from one read: each organization has its own, and the sum is the count over all devices', async () => {
    const windows = new Map<string, DeviceWindow | null>([
      ['a1', OPEN], ['a2', window({ next: part(5 * DAY), suppressPatching: true })], ['b1', window({ next: part(DAY), timezone: 'Europe/Paris' })], ['c1', null],
    ]);
    h.windows.mockImplementation(async (ids: string[]) => new Map(ids.filter((id) => windows.has(id)).map((id) => [id, windows.get(id)])));
    // c2 is not visible, and nobody sees a device of D.
    const groups = new Map([['A', ['a1', 'a2']], ['B', ['b1']], ['C', ['c1', 'c2']], ['D', ['d1']]]);
    const { byGroup, all } = await countPolicyWindowsByGroup(groups, NOW);
    expect(h.windows.mock.calls).toEqual([[['a1', 'a2', 'b1', 'c1', 'c2', 'd1'], NOW]]);
    expect([...byGroup.keys()]).toEqual(['A', 'B', 'C', 'D']);
    for (const [group, ids] of groups) expect(byGroup.get(group), group).toEqual(await countPolicyWindows(ids, NOW));
    expect(all).toEqual(await countPolicyWindows([...groups.values()].flat(), NOW));
    expect(all).toMatchObject({
      devices: 4, withWindow: 3, openNow: 1, suppressPatching: 1, withoutWindow: { none: 1 },
      nextOpening: { timezone: 'Europe/Paris' }, lastDeviceOpening: { timezone: 'UTC' },
    });
    expect(byGroup.get('D')).toMatchObject({ devices: 0, withWindow: 0, nextOpening: null });
  });
});

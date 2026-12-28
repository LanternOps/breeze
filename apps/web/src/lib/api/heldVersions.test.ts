import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => auth);

import { confirmHeldFor, listHeldVersions, parseHeldInstallRefusal, setVersionHold } from './heldVersions';

const res = (ok: boolean, body: unknown, status = ok ? 200 : 500) => ({ ok, status, json: async () => body }) as unknown as Response;
const target = { provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1' };

describe('listHeldVersions', () => {
  beforeEach(() => vi.clearAllMocks());
  it('returns the list', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, { data: [{ id: 'h1' }] }));
    expect(await listHeldVersions()).toEqual([{ id: 'h1' }]);
  });
  it('throws on a failed read', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(false, {}));
    await expect(listHeldVersions()).rejects.toThrow();
  });
  it('keeps the status of a refusal and of an ended session', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(false, { error: 'Permission denied' }, 403));
    await expect(listHeldVersions()).rejects.toMatchObject({ status: 403, body: { error: 'Permission denied' } });
    auth.fetchWithAuth.mockResolvedValue(res(false, {}, 401));
    await expect(listHeldVersions()).rejects.toMatchObject({ status: 401 });
  });
  it('throws on a 200 with no list, so it is not shown as "nothing is held"', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, {}));
    await expect(listHeldVersions()).rejects.toThrow(/malformed/);
  });
});

describe('setVersionHold', () => {
  beforeEach(() => vi.clearAllMocks());
  it('sends the note on a hold only', async () => {
    auth.fetchWithAuth.mockResolvedValue(res(true, {}));
    await setVersionHold(target, 'held', 'why');
    await setVersionHold(target, 'released', 'why');
    const bodies = auth.fetchWithAuth.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies[0]).toEqual({ ...target, state: 'held', note: 'why' });
    expect(bodies[1]).toEqual({ ...target, state: 'released' });
    expect(auth.fetchWithAuth.mock.calls[0][0]).toBe('/patches/held-versions');
  });
});

describe('parseHeldInstallRefusal / confirmHeldFor', () => {
  const item = { patchId: 'p1', packageId: 'Zoom.Zoom', version: '6.4.1', reasonCode: 'removes_app', expiresAt: null };
  it('reads a held_version refusal and builds exactly its confirmHeld', () => {
    const r = parseHeldInstallRefusal({ code: 'held_version', held: [item, { ...item, patchId: 'p2', version: '1.0' }] });
    expect(r?.code).toBe('held_version');
    expect(confirmHeldFor(r!)).toEqual([{ patchId: 'p1', version: '6.4.1' }, { patchId: 'p2', version: '1.0' }]);
  });
  it('drops entries with no version from confirmHeld', () => {
    const r = parseHeldInstallRefusal({ code: 'held_version', held: [item, { ...item, patchId: 'p2', version: null }] });
    expect(confirmHeldFor(r!)).toEqual([{ patchId: 'p1', version: '6.4.1' }]);
  });
  it('reads agent_too_old_for_held_package', () => {
    expect(parseHeldInstallRefusal({ code: 'agent_too_old_for_held_package', held: [] })?.code).toBe('agent_too_old_for_held_package');
  });
  it.each([[null], ['x'], [{}], [{ code: 'other' }], [{ error: 'Only approved patches can be installed' }]])('ignores %j', (body) => {
    expect(parseHeldInstallRefusal(body)).toBeNull();
  });
  it('tolerates a missing or malformed held list', () => {
    expect(parseHeldInstallRefusal({ code: 'held_version' })?.held).toEqual([]);
    expect(parseHeldInstallRefusal({ code: 'held_version', held: [null, 3, {}] })?.held).toEqual([]);
  });
});

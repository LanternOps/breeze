import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const runAction = vi.fn();
vi.mock('@/lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/runAction')>();
  return { ...actual, runAction: (o: unknown) => runAction(o) };
});

import { dismissWispConcern, feedbackWispConcern, listWispConcerns, loadWispConcerns, parseNeedsYouCount, resolveWispConcern, snoozeWispConcern } from './wispConcernsApi';

beforeEach(() => {
  vi.clearAllMocks();
  runAction.mockImplementation(async (o: { request: () => Promise<unknown> }) => { await o.request(); return {}; });
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ concerns: [{ id: 'c1' }] }) });
});

describe('listWispConcerns', () => {
  it('requests grantId and status and returns concerns', async () => {
    const out = await listWispConcerns('g1', ['open', 'snoozed']);
    expect(fetchWithAuth).toHaveBeenCalledWith('/wisp/concerns?grantId=g1&status=open,snoozed');
    expect(out).toEqual([{ id: 'c1', proposal: null }]);
  });
  it('#12956: reads each concern proposal through its parser; a malformed one is none, a good one keeps every field', async () => {
    const proposal = {
      intentId: '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01', state: 'refused', actionName: 'manage_services',
      targetSummary: 'Target not resolved', actionLabel: 'Manage services: restart', decidedBy: null, refusal: 'target_not_in_org', at: '2026-12-01T08:00:00.000Z',
      verification: null, notRun: null, attempt: { phase: 'withdrawn', reason: 'grant:paused' },
    };
    fetchWithAuth.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ concerns: [{ id: 'c1', proposal }, { id: 'c2', proposal: { state: 'teleported' } }, { id: 'c3' }] }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await listWispConcerns('g1');
    expect(out.map((c) => c.proposal)).toEqual([proposal, null, null]);
    // Only the unreadable one is reported; an absent proposal is ordinary.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unreadable concern proposal'), { concernId: 'c2' });
    warn.mockRestore();
  });
  it('crossOrg skips the switcher orgId injection (the thread page lists the whole grant)', async () => {
    await listWispConcerns('g1', ['open'], { crossOrg: true });
    expect(fetchWithAuth).toHaveBeenCalledWith('/wisp/concerns?grantId=g1&status=open', { skipOrgIdInjection: true });
  });
  it('omits status when none given', async () => {
    await listWispConcerns('g1');
    expect(fetchWithAuth).toHaveBeenCalledWith('/wisp/concerns?grantId=g1');
  });
  it('throws on a non-OK response', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(listWispConcerns('g1')).rejects.toThrow();
  });
  it('throws when the body has no concerns array (a contract break is not an empty list)', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    await expect(listWispConcerns('g1')).rejects.toThrow(/no concerns array/);
  });
});

describe('parseNeedsYouCount (#12946)', () => {
  const good = { total: 250, bySeverity: { high: 10, medium: 0, low: 240, info: 0 } };
  it('keeps a well-formed server count', () => {
    expect(parseNeedsYouCount(good)).toEqual(good);
    const zero = { total: 0, bySeverity: { high: 0, medium: 0, low: 0, info: 0 } };
    expect(parseNeedsYouCount(zero)).toEqual(zero);
  });
  it('drops unknown fields rather than passing them on', () => {
    expect(parseNeedsYouCount({ ...good, extra: 1, bySeverity: { ...good.bySeverity, urgent: 3 } })).toEqual(good);
  });
  it('reads anything malformed as no count', () => {
    for (const bad of [
      null, undefined, 250, 'x', {},
      { total: 250 },
      { total: -1, bySeverity: { high: 0, medium: 0, low: 0, info: 0 } },
      { total: 1.5, bySeverity: { high: 1.5, medium: 0, low: 0, info: 0 } },
      { total: 2, bySeverity: { high: 1, medium: 0, low: 0 } },
      { total: '2', bySeverity: { high: 2, medium: 0, low: 0, info: 0 } },
      // A severity breakdown that does not add up to the total is not trusted.
      { total: 5, bySeverity: { high: 1, medium: 0, low: 0, info: 0 } },
    ]) expect(parseNeedsYouCount(bad)).toBeNull();
  });
});

describe('loadWispConcerns (#12946)', () => {
  it("returns the concerns and the server's count, not the list length", async () => {
    const needsYouCount = { total: 250, bySeverity: { high: 10, medium: 0, low: 240, info: 0 } };
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ concerns: [{ id: 'c1' }], needsYouCount }) });
    const out = await loadWispConcerns('g1', ['open', 'snoozed'], { crossOrg: true });
    expect(fetchWithAuth).toHaveBeenCalledWith('/wisp/concerns?grantId=g1&status=open,snoozed', { skipOrgIdInjection: true });
    expect(out).toEqual({ concerns: [{ id: 'c1', proposal: null }], needsYouCount });
  });
  it('an absent count is null quietly; an unreadable one is null and said in the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await loadWispConcerns('g1')).needsYouCount).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ concerns: [], needsYouCount: { total: 'many' } }) });
    expect((await loadWispConcerns('g1')).needsYouCount).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unreadable needs-you count'), { total: 'many' });
    warn.mockRestore();
  });
});

describe('mutations go through runAction', () => {
  const call = () => fetchWithAuth.mock.calls[0]!;
  it('snooze', async () => {
    const until = new Date('2026-10-25T09:00:00Z');
    await snoozeWispConcern('c1', 'g1', until);
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction.mock.calls[0]![0].successMessage).toBe('Snoozed');
    expect(call()[0]).toBe('/wisp/concerns/c1/snooze');
    expect(call()[1].method).toBe('POST');
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1', until: until.toISOString() });
  });
  it('dismiss', async () => {
    await dismissWispConcern('c1', 'g1');
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction.mock.calls[0]![0].successMessage).toBe('Dismissed');
    expect(call()[0]).toBe('/wisp/concerns/c1/dismiss');
    expect(call()[1].method).toBe('POST');
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1' });
  });
  it('resolve', async () => {
    await resolveWispConcern('c1', 'g1', 'fixed it');
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction.mock.calls[0]![0].successMessage).toBe('Resolved');
    expect(call()[0]).toBe('/wisp/concerns/c1/resolve');
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1', outcome: 'fixed it' });
  });
  it('feedback (w00 A34): useful without a note, returns the server recipient', async () => {
    const recipient = { nudgeCount: 1, feedback: 'useful' };
    runAction.mockImplementationOnce(async (o: { request: () => Promise<unknown> }) => { await o.request(); return { data: { recipient } }; });
    await expect(feedbackWispConcern('c1', 'g1', true)).resolves.toEqual(recipient);
    expect(runAction.mock.calls[0]![0].successMessage).toBe('Thanks. Wisp will remember that.');
    expect(call()[0]).toBe('/wisp/concerns/c1/feedback');
    expect(call()[1].method).toBe('POST');
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1', useful: true });
  });
  it('feedback: not useful carries the trimmed note, drops a blank one, and tolerates a body without data', async () => {
    await expect(feedbackWispConcern('c1', 'g1', false, '  too noisy  ')).resolves.toBeNull();
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1', useful: false, note: 'too noisy' });
    fetchWithAuth.mockClear();
    await feedbackWispConcern('c1', 'g1', false, '   ');
    expect(JSON.parse(call()[1].body)).toEqual({ grantId: 'g1', useful: false });
  });
});

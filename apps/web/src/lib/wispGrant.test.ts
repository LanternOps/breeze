import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { wispStateFromThread } from './wispGrant';

const body = (grant: Record<string, unknown> = {}) => ({
  data: {
    thread: { id: 't1', summary: 'All quiet.', focusOrgId: null },
    grant: { id: 'g1', status: 'active', orgId: null, expiresAt: '2027-01-17T00:00:00.000Z', budgetCentsPerDay: 200, floorTickMinutes: 30, ...grant },
  },
});

describe('wispStateFromThread firstLookState (#11145)', () => {
  const withState = (firstLookState: unknown) => ({
    data: { thread: { id: 't1' }, grant: { id: 'g1', status: 'active', expiresAt: '2027-01-01T00:00:00.000Z' }, firstLookState },
  });

  it.each(['looking', 'done', 'couldnt_look'])('keeps %s', (state) => {
    expect(wispStateFromThread(withState(state))?.firstLookState).toBe(state);
  });

  it.each([[undefined], ['maybe'], [7]])('anything else (%s) is unknown, never a default', (value) => {
    expect(wispStateFromThread(withState(value))?.firstLookState).toBeUndefined();
  });
});

describe('wispStateFromThread W06 fields (A32 spend, A29 pause reason)', () => {
  it('carries the spend meter only when both halves are present', () => {
    expect(wispStateFromThread(body({ spentTodayCents: 42, budgetResetsAt: '2026-10-25T00:00:00.000Z' })))
      .toMatchObject({ spentTodayCents: 42, budgetResetsAt: '2026-10-25T00:00:00.000Z' });
    const half = wispStateFromThread(body({ spentTodayCents: 42 }))!;
    expect('spentTodayCents' in half).toBe(false);
  });
  it('#10414: carries the background/chat breakdown when both are numbers; an older server parses as before', () => {
    const base = { spentTodayCents: 200, budgetResetsAt: '2026-10-25T00:00:00.000Z' };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(wispStateFromThread(body({ ...base, backgroundCents: 30, chatCents: 170 })))
      .toMatchObject({ spentTodayCents: 200, backgroundCents: 30, chatCents: 170 });
    const old = wispStateFromThread(body(base))!;
    expect(old.spentTodayCents).toBe(200);
    expect('backgroundCents' in old).toBe(false);
    const bad = wispStateFromThread(body({ ...base, backgroundCents: 30, chatCents: 'x' }))!;
    expect(bad.spentTodayCents).toBe(200);
    expect('backgroundCents' in bad).toBe(false);
    expect('chatCents' in bad).toBe(false);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });
  it('#10973: reads the effective unattended-reads switch, false unless literally true', () => {
    expect(wispStateFromThread(body({ unattendedReads: true }))!.unattendedReads).toBe(true);
    expect(wispStateFromThread(body({ unattendedReads: 'true' }))!.unattendedReads).toBe(false);
    // Unknown (an older server) is not "off": the panel then shows no notice about it.
    expect(wispStateFromThread(body({ unattendedReads: true }))!.unattendedEventLogs).toBeUndefined();
    expect(wispStateFromThread(body({ unattendedReads: true, unattendedEventLogs: false }))!.unattendedEventLogs).toBe(false);
    expect(wispStateFromThread(body({ unattendedReads: true, unattendedEventLogs: true }))!.unattendedEventLogs).toBe(true);
    expect(wispStateFromThread(body({ unattendedReads: true, unattendedEventLogs: 'true' }))!.unattendedEventLogs).toBe(false);
    expect(wispStateFromThread(body({}))!.unattendedReads).toBe(false);
  });

  it('#10390: reads the session-notes switch, false unless literally true', () => {
    expect(wispStateFromThread(body({ summaryRefine: true }))!.summaryRefine).toBe(true);
    expect(wispStateFromThread(body({ summaryRefine: 'true' }))!.summaryRefine).toBe(false);
    expect(wispStateFromThread(body({}))!.summaryRefine).toBe(false);
  });

  it('leaves pausedReason unknown when the payload omits it, and reads it when present', () => {
    expect('pausedReason' in wispStateFromThread(body({ status: 'paused' }))!).toBe(false);
    expect(wispStateFromThread(body({ status: 'paused', pausedReason: 'user_paused' }))!.pausedReason).toBe('user_paused');
    expect(wispStateFromThread(body({ pausedReason: null }))!.pausedReason).toBeNull();
  });
});

// Partner-wide scope (orgId null) must reach the server WITHOUT the switcher's
// ambient `?orgId=`: `/wisp/thread` and `/wisp/grants/preview` resolve the grant
// by exact scope, so an injected org turns a partner-wide read into a 404
// `no_active_grant` and mints the step-up against an org-scoped ceiling hash the
// partner-wide POST /wisp/grants then refuses (STEP_UP_REQUIRED, forever).
describe('wispGrant owns its org scoping (no ambient orgId injection)', () => {
  const res = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

  it('fetchWispThread(null) skips injection; fetchWispThread(org) names the org in the URL and still skips injection', async () => {
    const { fetchWithAuth } = await import('@/stores/auth');
    const { fetchWispThread } = await import('./wispGrant');
    vi.mocked(fetchWithAuth).mockResolvedValue(res(body()));
    await fetchWispThread(null);
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/wisp/thread', { skipOrgIdInjection: true });
    await fetchWispThread('org-1');
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/wisp/thread?orgId=org-1', { skipOrgIdInjection: true });
  });

  it('fetchWispThread: no grant for the scope (200 { data: null }, or a pre-#10200 404 no_active_grant) rejects as isNoActiveGrant (#10200)', async () => {
    const { fetchWithAuth } = await import('@/stores/auth');
    const { fetchWispThread, isNoActiveGrant } = await import('./wispGrant');
    const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (err: unknown) => (isNoActiveGrant(err) ? 'noGrant' : 'failed'));
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(res({ data: null }));
    expect(await outcome(fetchWispThread('org-1'))).toBe('noGrant');
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(res({ code: 'no_active_grant', error: 'none' }, 404));
    expect(await outcome(fetchWispThread('org-1'))).toBe('noGrant');
    // A bare 404 (Wisp switched off at the hub), an unreadable 200 and a 500 are failures.
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(res({ error: 'Not found' }, 404));
    expect(await outcome(fetchWispThread('org-1'))).toBe('failed');
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(res({ data: { thread: {} } }));
    expect(await outcome(fetchWispThread('org-1'))).toBe('failed');
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(res({ code: 'no_active_grant' }, 500));
    expect(await outcome(fetchWispThread('org-1'))).toBe('failed');
  });

  it('mintWispGrantStepUp({ orgId: null }) previews the partner-wide ceiling without the ambient org', async () => {
    vi.doMock('./mfaStepUp', () => ({ mintStepUpGrant: vi.fn(async () => 'su-1') }));
    vi.resetModules();
    const { fetchWithAuth } = await import('@/stores/auth');
    const { mintWispGrantStepUp } = await import('./wispGrant');
    vi.mocked(fetchWithAuth).mockResolvedValue(res({ scope: {}, ceilingSnapshot: {}, ceilingHash: 'h1' }));
    await mintWispGrantStepUp({ partnerId: 'p-1', orgId: null, reauth: { method: 'totp', code: '000000' } as never });
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/wisp/grants/preview', { skipOrgIdInjection: true });
    vi.doUnmock('./mfaStepUp');
  });
});

describe('wispStateFromThread lastSessionId (#11672)', () => {
  const withLast = (lastSessionId: unknown) => ({
    data: { thread: { id: 't1', lastSessionId }, grant: { id: 'g1', status: 'active', expiresAt: '2027-01-01T00:00:00.000Z' } },
  });

  it('carries the thread\'s last session id, so a surface entering Wisp can resume it', () => {
    expect(wispStateFromThread(withLast('sess-1'))?.lastSessionId).toBe('sess-1');
  });

  it.each([[null], [undefined], [''], [7]])('anything else (%s) is no last session', (value) => {
    expect(wispStateFromThread(withLast(value))?.lastSessionId).toBeNull();
  });
});

describe('wispStateFromThread assessmentAutonomy (#12956)', () => {
  it.each(['record_only', 'ask', 'act_within_policy', 'full_auto'])('keeps the live level %s as the server sent it', (level) => {
    expect(wispStateFromThread(body({ assessmentAutonomy: level }))!.assessmentAutonomy).toBe(level);
  });

  it('an older payload without the field reads as Ask first, the column default', () => {
    expect(wispStateFromThread(body({}))!.assessmentAutonomy).toBe('ask');
  });

  it.each([['warp'], [null], [1], ['ASK']])('a present but unknown value (%s) reads as the lowest level, never higher', (value) => {
    expect(wispStateFromThread(body({ assessmentAutonomy: value }))!.assessmentAutonomy).toBe('record_only');
  });
});

describe('mintWispGrantStepUp in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says in that language that the grant could not be prepared when the server gives no reason', async () => {
    const { fetchWithAuth } = await import('@/stores/auth');
    const { mintWispGrantStepUp } = await import('./wispGrant');
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as Response);
    await expect(mintWispGrantStepUp({ partnerId: 'p1', orgId: null } as never)).rejects.toThrow('Die Wisp-Berechtigung konnte nicht vorbereitet werden.');
  });

  it('says in that language that the thread could not be opened', async () => {
    const { fetchWithAuth } = await import('@/stores/auth');
    const { fetchWispThread } = await import('./wispGrant');
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as Response);
    await expect(fetchWispThread(null)).rejects.toThrow('Der Wisp-Verlauf konnte nicht geöffnet werden.');
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Concern, WispHomePayload } from '@breeze/shared';

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: h.fetchWithAuth }));
vi.mock('@/components/shared/Toast', () => ({ showToast: h.showToast }));

import { briefAge, emptyStateFor, fetchWispHome, fetchWispPartnerEnabled, homeSectionFromHash, needsYouOrder, saveBrowserTimezone } from './wispHome';

const res = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

const concern = (id: string, severity: Concern['severity'], approvalIntentId: string | null = null) =>
  ({ id, severity, approvalIntentId }) as unknown as Concern;

const homePayload = (over: Partial<WispHomePayload> = {}): WispHomePayload => ({
  thread: { id: 'th-1', grantId: 'g-1', summary: 'Watching Acme', summaryUpdatedAt: null, lastSessionId: null, focusOrgId: null, createdAt: '2026-10-24T08:00:00Z', updatedAt: '2026-10-24T08:00:00Z' },
  focusOrgName: null,
  grant: { id: 'g-1', status: 'active', orgId: null, expiresAt: '2026-11-24T08:00:00Z', currentRevisionId: 'r-1', budgetCentsPerDay: 200, floorTickMinutes: 30, spentTodayCents: 12, backgroundCents: 12, chatCents: 0, budgetResetsAt: '2026-10-25T00:00:00Z', pausedReason: null, unattendedReads: false, unattendedReadsPinned: false, unattendedEventLogs: false, summaryRefine: false },
  wideningAvailable: false,
  brief: null,
  needsYou: [],
  needsYouCount: { total: 0, bySeverity: { high: 0, medium: 0, low: 0, info: 0 } },
  activity: { items: [], nextCursor: null },
  current: null,
  links: [],
  partner: { enabled: true },
  briefSchedule: { timeLocal: '08:00', timezone: 'UTC', browserTimezone: null },
  firstLookAt: null,
  firstLookState: 'looking',
  firstLookProgress: null,
  ...over,
});

describe('saveBrowserTimezone (#10402)', () => {
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.showToast.mockReset();
  });

  it('PUTs the zone to the grantor-scoped route, with no ambient org and no toast', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, { data: { timezone: 'America/Denver' } }));
    await saveBrowserTimezone('America/Denver');
    const [url, init] = h.fetchWithAuth.mock.calls[0] as [string, RequestInit & { skipOrgIdInjection?: boolean }];
    expect(url).toBe('/wisp/nudge-preferences/browser-timezone');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ timezone: 'America/Denver' });
    expect(init.skipOrgIdInjection).toBe(true);
    expect(h.showToast).not.toHaveBeenCalled();
  });

  it('a failure rejects for the caller to log, and never toasts: the user did not ask for this', async () => {
    h.fetchWithAuth.mockResolvedValue(res(400, { error: 'Unknown time zone' }));
    await expect(saveBrowserTimezone('Mars/Olympus')).rejects.toThrow();
    expect(h.showToast).not.toHaveBeenCalled();
  });
});

describe('wispHome helpers (W08 Task 9)', () => {
  beforeEach(() => h.fetchWithAuth.mockReset());

  it('homeSectionFromHash maps section fragments and #concern= deep links', () => {
    expect(homeSectionFromHash('#needs-you')).toBe('needs-you');
    expect(homeSectionFromHash('#brief')).toBe('brief');
    expect(homeSectionFromHash('#activity')).toBe('activity');
    expect(homeSectionFromHash('#links')).toBe('links');
    expect(homeSectionFromHash('#thread')).toBe('thread');
    expect(homeSectionFromHash('#concern=abc')).toBe('needs-you');
    // #12956: a digest's review lands on the concern list; a malformed one is no section.
    expect(homeSectionFromHash('#review=c-1,c-2')).toBe('needs-you');
    expect(homeSectionFromHash('#review=')).toBeNull();
    expect(homeSectionFromHash('#review=%3Cx%3E')).toBeNull();
    expect(homeSectionFromHash('')).toBeNull();
    expect(homeSectionFromHash('#session=abc')).toBeNull();
  });

  it('needsYouOrder puts approvals first, then severity high → info, stable within ties', () => {
    const ordered = needsYouOrder([
      concern('low', 'low'),
      concern('high-1', 'high'),
      concern('info-approval', 'info', 'ai-1'),
      concern('high-2', 'high'),
      concern('medium-approval', 'medium', 'ai-2'),
    ]);
    expect(ordered.map((c) => c.id)).toEqual(['medium-approval', 'info-approval', 'high-1', 'high-2', 'low']);
  });

  it('briefAge: fresh within 20 h, stale after, null for a bad date', () => {
    const now = Date.parse('2026-10-24T12:00:00Z');
    expect(briefAge('2026-10-24T07:00:00Z', now)).toBe('fresh');
    expect(briefAge('2026-10-23T07:00:00Z', now)).toBe('stale');
    expect(briefAge('not a date', now)).toBeNull();
  });

  it('emptyStateFor flags each empty section', () => {
    expect(emptyStateFor(homePayload())).toEqual({ brief: true, needsYou: true, activity: true, links: true });
    const full = homePayload({
      brief: { sentAt: '2026-10-24T07:00:00Z', sections: [{ heading: 'Overnight', lines: ['2 alerts'] }] },
      needsYou: [concern('c', 'high')],
      activity: { items: [{ id: 'a' } as never], nextCursor: null },
      links: [{ id: 'l' } as never],
    });
    expect(emptyStateFor(full)).toEqual({ brief: false, needsYou: false, activity: false, links: false });
    // A brief with no sections is as good as none.
    expect(emptyStateFor(homePayload({ brief: { sentAt: '2026-10-24T07:00:00Z', sections: [] } })).brief).toBe(true);
  });

  it('fetchWispHome: 200 → ready with the panel Wisp state; grant-addressed (no ambient orgId)', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, { data: homePayload() }));
    const out = await fetchWispHome();
    expect(h.fetchWithAuth).toHaveBeenCalledWith('/wisp/home', { skipOrgIdInjection: true });
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.wisp).toMatchObject({ grantId: 'g-1', threadId: 'th-1', status: 'active', spentTodayCents: 12, pausedReason: null });
    expect(out.payload.partner.enabled).toBe(true);
  });

  it("#12946: fetchWispHome reads the server's needs-you count through its parser; an unreadable one is none, not a broken page", async () => {
    const needsYouCount = { total: 139, bySeverity: { high: 3, medium: 6, low: 130, info: 0 } };
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: homePayload({ needsYouCount: { ...needsYouCount, stray: 1 } as never }) }));
    const out = await fetchWispHome();
    expect(out.kind === 'ready' && out.payload.needsYouCount).toEqual(needsYouCount);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: homePayload({ needsYouCount: { total: 'lots' } as never }) }));
    const skewed = await fetchWispHome();
    expect(skewed.kind).toBe('ready');
    expect(skewed.kind === 'ready' && skewed.payload.needsYouCount).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unreadable needs-you count'), { total: 'lots' });
    warn.mockRestore();
  });

  it('fetchWispHome: 200 { data: null } → noGrant; 403 entitlement_required → locked; other failures throw', async () => {
    // #10200: no grant is a 200 with null data, not a 404 (a red console line on every visit).
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: null }));
    expect(await fetchWispHome()).toEqual({ kind: 'noGrant' });
    // A pre-#10200 API still answers 404 no_grant during a rolling deploy.
    h.fetchWithAuth.mockResolvedValueOnce(res(404, { code: 'no_grant' }));
    expect(await fetchWispHome()).toEqual({ kind: 'noGrant' });
    // A bare 404 (the hub's answer while Wisp is off) is not "no grant".
    h.fetchWithAuth.mockResolvedValueOnce(res(404, { error: 'Not found' }));
    await expect(fetchWispHome()).rejects.toThrow();
    h.fetchWithAuth.mockResolvedValueOnce(res(403, { code: 'entitlement_required' }));
    expect(await fetchWispHome()).toEqual({ kind: 'locked' });
    // Any other 403 (e.g. a Partner Viewer without ai_sessions:use) is a permission refusal, not a load error (#10145).
    h.fetchWithAuth.mockResolvedValueOnce(res(403, { error: 'Permission denied' }));
    expect(await fetchWispHome()).toEqual({ kind: 'forbidden' });
    h.fetchWithAuth.mockResolvedValueOnce(res(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    await expect(fetchWispHome()).rejects.toThrow();
    h.fetchWithAuth.mockResolvedValueOnce(res(403, null));
    await expect(fetchWispHome()).rejects.toThrow();
    h.fetchWithAuth.mockResolvedValueOnce(res(500, { error: 'boom' }));
    await expect(fetchWispHome()).rejects.toThrow();
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: { thread: {} } }));
    await expect(fetchWispHome()).rejects.toThrow(/malformed/);
  });

  it('fetchWispPartnerEnabled reads data.enabled and throws on a failed or malformed read', async () => {
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: { enabled: false } }));
    expect(await fetchWispPartnerEnabled()).toBe(false);
    expect(h.fetchWithAuth).toHaveBeenLastCalledWith('/wisp/partner-settings', { skipOrgIdInjection: true });
    h.fetchWithAuth.mockResolvedValueOnce(res(500, {}));
    await expect(fetchWispPartnerEnabled()).rejects.toThrow();
    h.fetchWithAuth.mockResolvedValueOnce(res(200, { data: {} }));
    await expect(fetchWispPartnerEnabled()).rejects.toThrow();
  });
});

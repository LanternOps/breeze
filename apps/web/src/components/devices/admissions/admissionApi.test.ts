import { applyLocale } from '@/lib/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionError } from '@/lib/runAction';

const fetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import { PartialAdmissionDecisionError, decideAdmissions, AdmissionAccessDeniedError, fetchAdmissionPage, fetchAllAdmissions, fetchReviewGroupOrgId, summarizeOutcomes } from './admissionApi';

const GROUP = '11111111-1111-4111-8111-111111111111';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const counts = { admitted: 1, proposed: 2, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 };
const device = (id: string, state = 'proposed') => ({
  id, orgId: 'o', orgName: 'Org', siteId: null, siteName: null, hostname: id, displayName: null, status: 'online', os: null,
  lastSeenAt: null, enrolledAt: null, admission: { state, decidedBy: null, decidedAt: null, ruleMatches: true },
});

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('fetchAdmissionPage', () => {
  it('reads one page with the state, cursor and limit in the query', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, { data: [device('a')], nextCursor: null, counts, groupRevision: 4 }));
    const page = await fetchAdmissionPage(GROUP, { state: 'proposed', cursor: 'c1', limit: 200 });
    expect(fetchWithAuth.mock.calls[0][0]).toBe(`/groups/${GROUP}/admissions?state=proposed&cursor=c1&limit=200`);
    expect(page).toMatchObject({ groupRevision: 4, counts, nextCursor: null });
    expect(page?.data.map((d) => d.id)).toEqual(['a']);
  });

  it('answers null for a group that is not reviewed', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'x', code: 'GROUP_NOT_REVIEWED' }));
    await expect(fetchAdmissionPage(GROUP)).resolves.toBeNull();
  });

  it('throws AdmissionAccessDeniedError on a 403, with the server\'s reason', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(403, { error: 'reviewed by the partner' }));
    const read = fetchAdmissionPage(GROUP);
    await expect(read).rejects.toBeInstanceOf(AdmissionAccessDeniedError);
    await expect(read).rejects.toThrow('reviewed by the partner');
  });

  it('throws on any other failure', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(500, { error: 'boom' }));
    await expect(fetchAdmissionPage(GROUP)).rejects.toThrow();
  });
});

describe('fetchAllAdmissions', () => {
  it('follows the cursor and returns every device with the counts and revision', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(json(200, { data: [device('a')], nextCursor: 'a', counts, groupRevision: 4 }))
      .mockResolvedValueOnce(json(200, { data: [device('b')], nextCursor: null, counts, groupRevision: 4 }));
    const all = await fetchAllAdmissions(GROUP);
    expect(all?.devices.map((d) => d.id)).toEqual(['a', 'b']);
    expect(all).toMatchObject({ counts, groupRevision: 4, truncated: false });
    expect(fetchWithAuth.mock.calls[1][0]).toContain('cursor=a');
  });

  it('stops at the device cap and says the list is truncated', async () => {
    fetchWithAuth.mockResolvedValue(json(200, { data: [device('a'), device('b')], nextCursor: 'b', counts, groupRevision: 4 }));
    const all = await fetchAllAdmissions(GROUP, { maxDevices: 2 });
    expect(all?.devices).toHaveLength(2);
    expect(all?.truncated).toBe(true);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('starts over once when the revision changes between pages', async () => {
    fetchWithAuth
      .mockResolvedValueOnce(json(200, { data: [device('a')], nextCursor: 'a', counts, groupRevision: 4 }))
      .mockResolvedValueOnce(json(200, { data: [device('b')], nextCursor: null, counts, groupRevision: 5 }))
      .mockResolvedValueOnce(json(200, { data: [device('c')], nextCursor: null, counts, groupRevision: 5 }));
    const all = await fetchAllAdmissions(GROUP);
    expect(all?.devices.map((d) => d.id)).toEqual(['c']);
    expect(all?.groupRevision).toBe(5);
  });
});

describe('decideAdmissions', () => {
  it('posts the action, ids and revision through runAction and summarizes the outcomes', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, {
      results: [{ deviceId: 'a', outcome: 'ok' }, { deviceId: 'b', outcome: 'not_member' }],
      groupRevision: 4,
    }));
    const out = await decideAdmissions(GROUP, { action: 'admit', deviceIds: ['a', 'b'], groupRevision: 4 }, { errorFallback: 'Could not save' });
    const [url, init] = fetchWithAuth.mock.calls[0];
    expect(url).toBe(`/groups/${GROUP}/admissions`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ action: 'admit', deviceIds: ['a', 'b'], groupRevision: 4 });
    expect(out.outcomes).toEqual({ ok: 1, not_member: 1, no_access: 0, not_admitted: 0, not_dismissed: 0 });
    expect(out.groupRevision).toBe(4);
  });

  it('sends more than 1000 ids in batches of 1000', async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `d${i}`);
    fetchWithAuth.mockImplementation(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { deviceIds: string[] };
      return json(200, { results: body.deviceIds.map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 4 });
    });
    const out = await decideAdmissions(GROUP, { action: 'dismiss', deviceIds: ids, groupRevision: 4 }, { errorFallback: 'x' });
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchWithAuth.mock.calls[0][1].body).deviceIds).toHaveLength(1000);
    expect(JSON.parse(fetchWithAuth.mock.calls[1][1].body).deviceIds).toHaveLength(500);
    expect(out.outcomes.ok).toBe(1500);
  });

  it('keeps the outcomes of the batches saved before a later batch fails', async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `d${i}`);
    fetchWithAuth
      .mockResolvedValueOnce(json(200, { results: ids.slice(0, 1000).map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 4 }))
      .mockResolvedValueOnce(json(500, { error: 'boom' }));
    const err = await decideAdmissions(GROUP, { action: 'admit', deviceIds: ids, groupRevision: 4 }, { errorFallback: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PartialAdmissionDecisionError);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as PartialAdmissionDecisionError).status).toBe(500);
    expect((err as PartialAdmissionDecisionError).committed.outcomes.ok).toBe(1000);
  });

  it('a failure of the first batch is a plain ActionError', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(500, { error: 'boom' }));
    const err = await decideAdmissions(GROUP, { action: 'admit', deviceIds: ['a'], groupRevision: 4 }, { errorFallback: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err).not.toBeInstanceOf(PartialAdmissionDecisionError);
  });

  it('treats a success answer without per-device results as a failure', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, { ok: true }));
    await expect(decideAdmissions(GROUP, { action: 'admit', deviceIds: ['a'], groupRevision: 4 }, { errorFallback: 'x' }))
      .rejects.toBeInstanceOf(ActionError);
  });

  it('throws an ActionError carrying the code on a 409 revision change, after the error toast', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'changed', code: 'GROUP_REVISION_CHANGED', currentRevision: 5 }));
    const err = await decideAdmissions(GROUP, { action: 'admit', deviceIds: ['a'], groupRevision: 4 }, { errorFallback: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).code).toBe('GROUP_REVISION_CHANGED');
    expect((err as ActionError).status).toBe(409);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('summarizeOutcomes', () => {
  it('counts each outcome', () => {
    expect(summarizeOutcomes([{ deviceId: 'a', outcome: 'no_access' }, { deviceId: 'b', outcome: 'no_access' }]))
      .toEqual({ ok: 0, not_member: 0, no_access: 2, not_admitted: 0, not_dismissed: 0 });
  });
});

describe('what a failed read says', () => {
  afterEach(async () => { await applyLocale('en'); });

  it('is worded when it fails, in the language of the page then', async () => {
    await applyLocale('de-DE');
    fetchWithAuth.mockImplementation(async () => json(500, {}));
    await expect(fetchAdmissionPage(GROUP)).rejects.toThrow('Die Prüfliste konnte nicht geladen werden (500)');
    await expect(fetchReviewGroupOrgId(GROUP)).rejects.toThrow('Die Gruppe konnte nicht geladen werden (500)');
    let revision = 0;
    fetchWithAuth.mockImplementation(async () => json(200, { data: [device('a')], nextCursor: 'a', counts, groupRevision: (revision += 1) }));
    await expect(fetchAllAdmissions(GROUP)).rejects.toThrow('Die Gruppe hat sich geändert, während ihre Prüfliste geladen wurde.');
  });

  it('keeps the reason of the server as it came', async () => {
    await applyLocale('de-DE');
    fetchWithAuth.mockImplementation(async () => json(403, { error: 'Organization users cannot review this group' }));
    await expect(fetchAdmissionPage(GROUP)).rejects.toThrow('Organization users cannot review this group');
  });
});

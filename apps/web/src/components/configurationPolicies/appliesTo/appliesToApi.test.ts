import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionError } from '@/lib/runAction';
import apiSource from './appliesToApi.ts?raw';

const fetchWithAuth = vi.fn();
const showToast = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('../../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import {
  applyAssignments,
  dryRunAssignments,
  fetchAssignments,
  fetchPolicyReach,
  fetchReach,
  parseApplyFailure,
  parseApplyResult,
  parseDelta,
  parseReach,
  parseStoredAssignments,
  parseWarnings,
} from './appliesToApi';
import { i18n, loadLocale } from '@/lib/i18n';

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const POLICY = '11111111-1111-4111-8111-111111111111';
const A1 = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

// A stored assignment row as the API serializes `configPolicyAssignments.$inferSelect`.
const ROW = {
  id: A1,
  configPolicyId: POLICY,
  level: 'organization',
  targetId: ORG,
  priority: 0,
  roleFilter: null,
  osFilter: ['windows'],
  createdAt: '2026-11-21T00:00:00.000Z',
  createdBy: null,
};

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

const DETAIL = {
  code: 'self_reported_group',
  groupId: '44444444-4444-4444-8444-444444444444',
  groupName: 'Kiosks',
  refusedFields: ['hostname'],
  restrictOnly: ['containment', 'remote_access'],
  helperCeiling: true,
  notApplied: ['automation'],
  message: 'English text from the API',
};

describe('assignment notice for a group keyed on device-reported fields', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('is worded from its parts in the user language, naming the group and the features', () => {
    const [text] = parseWarnings({ warnings: ['English text from the API'], warningDetails: [DETAIL] });
    expect(text).toContain('Kiosks');
    expect(text).not.toContain(DETAIL.groupId);
    expect(text).toContain('Remote Access');
    expect(text).toContain('Containment');
    expect(text).toContain('hostname');
    expect(text).not.toBe('English text from the API');
  });

  it('follows the language setting', async () => {
    const [en] = parseWarnings({ warningDetails: [DETAIL] });
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const [de] = parseWarnings({ warningDetails: [DETAIL] });
    expect(de).toContain('Kiosks');
    expect(de).not.toBe(en);
  });

  it('falls back to the group id, and to the English text from an older server', () => {
    expect(parseWarnings({ warningDetails: [{ ...DETAIL, groupName: null }] })[0]).toContain(DETAIL.groupId);
    expect(parseWarnings({ warnings: ['English only'] })).toEqual(['English only']);
  });
});

describe('wire parsers', () => {
  it('parseStoredAssignments keeps well-formed rows and drops malformed ones', () => {
    expect(parseStoredAssignments({ data: [ROW, { id: 7 }, { ...ROW, id: 'x', level: 'galaxy' }] })).toEqual([
      { id: A1, level: 'organization', targetId: ORG, priority: 0, roleFilter: null, osFilter: ['windows'] },
    ]);
    expect(parseStoredAssignments({})).toBeNull();
    expect(parseStoredAssignments(null)).toBeNull();
  });

  it('parseReach reads the three counts and keeps partial', () => {
    expect(parseReach({ direct: 12, throughChildren: 3, organizations: 2 })).toEqual({
      direct: 12, throughChildren: 3, organizations: 2,
    });
    expect(parseReach({ direct: 12, throughChildren: 0, organizations: 2, partial: true })).toEqual({
      direct: 12, throughChildren: 0, organizations: 2, partial: true,
    });
    expect(parseReach({ direct: -1, throughChildren: 0, organizations: 0 })).toBeNull();
    expect(parseReach({ direct: 1 })).toBeNull();
    expect(parseReach('12')).toBeNull();
  });

  it('parseDelta reads added and removed and keeps partial', () => {
    expect(parseDelta({ dryRun: true, delta: { added: 4, removed: 1 } })).toEqual({ added: 4, removed: 1 });
    expect(parseDelta({ dryRun: true, delta: { added: 4, removed: 1, partial: true } })).toEqual({
      added: 4, removed: 1, partial: true,
    });
    expect(parseDelta({ dryRun: true, delta: { added: '4', removed: 1 } })).toBeNull();
    expect(parseDelta({ added: 4, removed: 1 })).toBeNull();
  });

  it('parseApplyResult counts the row arrays the API returns', () => {
    expect(parseApplyResult({ added: [ROW, ROW], updated: [ROW], removed: [] })).toEqual({ added: 2, updated: 1, removed: 0 });
    expect(parseApplyResult({ added: 2, updated: 1, removed: 0 })).toBeNull();
  });

  it('parseApplyFailure reads a conflict, an entry ref and a plain refusal', () => {
    expect(parseApplyFailure({
      error: 'assignment_conflict',
      message: 'This policy is already assigned to this target at this level',
      entry: { op: 'add', index: 1 },
    })).toEqual({
      conflict: true,
      message: 'This policy is already assigned to this target at this level',
      entry: { op: 'add', index: 1 },
    });
    expect(parseApplyFailure({ error: 'Assignment not found', entry: { op: 'remove', index: 0 } })).toEqual({
      conflict: false, message: 'Assignment not found', entry: { op: 'remove', index: 0 },
    });
    expect(parseApplyFailure({ error: 'Vendor updates need execute', code: 'oem_updates_execute_required' })).toEqual({
      conflict: false, message: 'Vendor updates need execute',
    });
    expect(parseApplyFailure({ error: 'x', entry: { op: 'move', index: 0 } })).toEqual({ conflict: false, message: 'x' });
    expect(parseApplyFailure(null)).toEqual({ conflict: false });
  });
});

describe('client', () => {
  it('fetchAssignments reads the policy rows', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ data: [ROW] }));
    await expect(fetchAssignments(POLICY)).resolves.toHaveLength(1);
    expect(fetchWithAuth).toHaveBeenCalledWith(`/configuration-policies/${POLICY}/assignments`);
  });

  it('a refused read of the rows keeps its status, without the text of the server', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ error: 'Insufficient permissions' }, 403));
    await expect(fetchAssignments(POLICY)).rejects.toMatchObject({ name: 'HttpError', status: 403 });
  });

  it('applyAssignments goes through runAction', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ added: [ROW], updated: [], removed: [] }, 201));
    await expect(applyAssignments(POLICY, { add: [{ level: 'organization', targetId: ORG, priority: 0 }], update: [], remove: [] }))
      .resolves.toEqual({ added: 1, updated: 0, removed: 0 });
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe(`/configuration-policies/${POLICY}/assignments/apply`);
    expect((init as RequestInit).method).toBe('POST');
    expect(JSON.parse(String((init as RequestInit).body))).not.toHaveProperty('dryRun');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('applyAssignments shows the warnings an Apply returns, even with the success toast off', async () => {
    fetchWithAuth.mockResolvedValueOnce(
      jsonResponse({ added: [ROW], updated: [], removed: [], warnings: ['Through this group, remote_access can only restrict a device.'] }, 201),
    );
    await expect(
      applyAssignments(POLICY, { add: [{ level: 'organization', targetId: ORG, priority: 0 }], update: [], remove: [] }, { silentSuccess: true }),
    ).resolves.toEqual({ added: 1, updated: 0, removed: 0 });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: expect.stringContaining('Through this group, remote_access can only restrict a device.'),
    }));
  });

  it('applyAssignments toasts a refusal and throws it with its body', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ error: 'Vendor updates need execute', code: 'oem_updates_execute_required' }, 403));
    const err = await applyAssignments(POLICY, { add: [], update: [], remove: [A1] }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).status).toBe(403);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('applyAssignments leaves a conflict to the caller: no toast, the body on the error', async () => {
    const body = { error: 'assignment_conflict', message: 'The assignments changed', entry: { op: 'remove', index: 0 } };
    fetchWithAuth.mockResolvedValueOnce(jsonResponse(body, 409));
    const err = await applyAssignments(POLICY, { add: [], update: [], remove: [A1] }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).body).toEqual(body);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('dryRunAssignments passes on the warnings the API returns', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ dryRun: true, delta: { added: 1, removed: 0 }, warnings: ['w1', 7, 'w2'] }));
    await expect(dryRunAssignments(POLICY, { add: [], update: [], remove: [A1] })).resolves.toEqual({
      ok: true, delta: { added: 1, removed: 0 }, warnings: ['w1', 'w2'],
    });
  });

  it('dryRunAssignments carries the runaction-exempt marker and does not toast', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ dryRun: true, delta: { added: 3, removed: 0 } }));
    await expect(dryRunAssignments(POLICY, { add: [], update: [], remove: [A1] })).resolves.toEqual({
      ok: true, delta: { added: 3, removed: 0 },
    });
    expect(JSON.parse(String((fetchWithAuth.mock.calls[0]![1] as RequestInit).body)).dryRun).toBe(true);

    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ error: 'assignment_conflict', message: 'dup', entry: { op: 'add', index: 0 } }, 409));
    await expect(dryRunAssignments(POLICY, { add: [], update: [], remove: [A1] })).resolves.toEqual({
      ok: false, status: 409, failure: { conflict: true, message: 'dup', entry: { op: 'add', index: 0 } },
    });
    fetchWithAuth.mockRejectedValueOnce(new Error('offline'));
    await expect(dryRunAssignments(POLICY, { add: [], update: [], remove: [A1] })).resolves.toEqual({
      ok: false, status: 0, failure: { conflict: false },
    });
    expect(showToast).not.toHaveBeenCalled();

    expect(apiSource).toMatch(/\/\/ runaction-exempt: [^\n]{20,}\n[^\n]*fetchWithAuth\(/);
  });

  it('fetchReach batches ids and treats an absent id as unknown', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`);
    fetchWithAuth.mockImplementation(async (url: string) => {
      const asked = new URL(url, 'http://x').searchParams.get('ids')!.split(',');
      return jsonResponse({ data: Object.fromEntries(asked.slice(1).map((id) => [id, { direct: 1, throughChildren: 0, organizations: 1 }])) });
    });
    const reach = await fetchReach(ids);
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(Object.keys(reach)).toHaveLength(148);
    expect(reach[ids[0]!]).toBeUndefined();
  });

  it('fetchReach throws on a failed read', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 500));
    await expect(fetchReach([POLICY])).rejects.toThrow();
  });

  it('fetchPolicyReach returns null for a malformed body', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonResponse({ direct: 'many' }));
    await expect(fetchPolicyReach(POLICY)).resolves.toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledWith(`/configuration-policies/${POLICY}/reach`);
  });
});

describe('assignment notice for a group whose definition needs fixing', () => {
  const BROKEN = {
    code: 'broken_group',
    groupId: '55555555-5555-4555-8555-555555555555',
    groupName: 'Lab',
    reason: 'cycle',
    causeGroupId: '55555555-5555-4555-8555-555555555555',
    restrictOnly: ['containment'],
    helperCeiling: false,
    notApplied: ['automation'],
    message: 'English broken text',
  };

  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('is worded from its parts, with the reason, the fix and the features', () => {
    const [text] = parseWarnings({ warningDetails: [BROKEN] });
    expect(text).toContain('Lab');
    expect(text).toContain('Remove one of the references');
    expect(text).toContain('Containment');
    expect(text).toContain("The policy's other features still apply");
    expect(text).not.toContain('English broken text');
  });

  it('stays neutral when the notice names no deciding group', () => {
    const { causeGroupId: _cause, ...hidden } = BROKEN;
    const [text] = parseWarnings({ warningDetails: [{ ...hidden, reason: 'unavailable' }] });
    expect(text).toContain('This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.');
    expect(text).toContain('Lab');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('English broken text');
  });

  it('is shown beside the reported-field notice when an answer has both', () => {
    const texts = parseWarnings({ warningDetails: [DETAIL, BROKEN] });
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('Kiosks');
    expect(texts[1]).toContain('Lab');
  });

  it('keeps the server text of a notice it cannot word', () => {
    expect(parseWarnings({ warningDetails: [DETAIL, { code: 'later_kind', message: 'Server words' }] })[1]).toBe('Server words');
    expect(parseWarnings({ warningDetails: [{ ...BROKEN, reason: 'later_reason' }] })).toEqual(['English broken text']);
  });
});

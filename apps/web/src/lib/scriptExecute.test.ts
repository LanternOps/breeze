import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionError } from './runAction';
import { UnknownOutcomeError } from './unknownOutcome';
import { describeScriptExecuteError, postScriptExecute } from './scriptExecute';
import { fetchWithAuth } from '../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../components/shared/Toast';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const t = ((key: string, opts?: Record<string, unknown>) => `${key}${opts ? JSON.stringify(opts) : ''}`) as never;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('postScriptExecute', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends deviceIds for a device run and no target', async () => {
    fetchMock.mockResolvedValue(json(201, { requestId: 'r', status: 'queued', targets: [] }));
    await postScriptExecute('s-1', ['d-1'], { a: 1 }, 'system', 'fallback');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/scripts/s-1/execute');
    expect(JSON.parse(init!.body as string)).toEqual({ deviceIds: ['d-1'], parameters: { a: 1 }, runAs: 'system' });
  });

  it('sends target and no deviceIds for a group run, and returns warnings', async () => {
    fetchMock.mockResolvedValue(json(201, { requestId: 'r', status: 'queued', targets: [], warnings: ['w1'] }));
    const result = await postScriptExecute('s-1', { type: 'groups', groupIds: ['g-1'] }, {}, 'user', 'fallback');
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.target).toEqual({ type: 'groups', groupIds: ['g-1'] });
    expect('deviceIds' in body).toBe(false);
    expect(result.warnings).toEqual(['w1']);
  });

  it('throws an ActionError carrying the structured body, without a duplicate toast', async () => {
    fetchMock.mockResolvedValue(
      json(400, { error: 'too many', code: 'TOO_MANY_TARGETS', count: 612, perGroupCounts: [{ id: 'g-1', memberCount: 612 }] }),
    );
    const err = await postScriptExecute('s-1', { type: 'groups', groupIds: ['g-1'] }, {}, 'system', 'fb').catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.code).toBe('TOO_MANY_TARGETS');
    expect(err.status).toBe(400);
    expect((err.body as { count: number }).count).toBe(612);
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('postScriptExecute without an answer', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['no answer', () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))],
    ['the page of a gateway', () => fetchMock.mockResolvedValue(new Response('<html>', { status: 504 }))],
    ['a success that cannot be read', () => fetchMock.mockResolvedValue(new Response('<html>', { status: 200 }))],
    ['a success without targets', () => fetchMock.mockResolvedValue(json(201, {}))],
  ])('says after %s that the outcome is not known, and shows no error', async (_what, serve) => {
    serve();
    const err = await postScriptExecute('s-1', ['d-1'], {}, 'system', 'fb').catch((e) => e);
    expect(err).toBeInstanceOf(UnknownOutcomeError);
    expect(err.message).toContain('it is not known whether the script was queued');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('says for several devices of how many it is not known', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const err = await postScriptExecute('s-1', ['d-1', 'd-2', 'd-3'], {}, 'system', 'fb').catch((e) => e);
    expect(err.message).toContain('it is not known on how many of the 3 devices the script was queued');
  });

  it('gives no number of devices for a run on groups', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const err = await postScriptExecute('s-1', { type: 'groups', groupIds: ['g-1', 'g-2'] }, {}, 'system', 'fb').catch((e) => e);
    expect(err.message).toContain('it is not known whether the script was queued');
  });

  it.each([
    ['a session that could not be renewed', () => fetchMock.mockRejectedValue(Object.assign(new Error('expired'), { name: 'AuthSessionExpiredError' }))],
    ['a refusal', () => fetchMock.mockResolvedValue(json(400, { error: 'No' }))],
    ['a refusal with status 200', () => fetchMock.mockResolvedValue(json(200, { success: false, error: 'No' }))],
  ])('keeps %s an error: nothing was started', async (_what, serve) => {
    serve();
    const err = await postScriptExecute('s-1', ['d-1'], {}, 'system', 'fb').catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
  });
});

describe('postScriptExecute auth and trust handling', () => {
  beforeEach(() => vi.clearAllMocks());

  it('redirects to login on a 401 without a toast, and describes it with the fallback', async () => {
    fetchMock.mockResolvedValue(json(401, { error: 'Unauthorized' }));
    const err = await postScriptExecute('s-1', ['d-1'], {}, 'system', 'fb').catch((e) => e);
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
    expect(showToast).not.toHaveBeenCalled();
    expect(describeScriptExecuteError(err, t, new Map(), 'fallback-text')).toBe('fallback-text');
  });

  it('does not suppress the toast for a 403 so trust denials still surface', async () => {
    fetchMock.mockResolvedValue(json(403, { error: 'Forbidden' }));
    await postScriptExecute('s-1', ['d-1'], {}, 'system', 'fb').catch(() => undefined);
    expect(showToast).toHaveBeenCalled();
  });

  it('shows a partner-group 403 inline in the user\'s language, not a toast', async () => {
    const reason = 'Running a script on partner-wide device groups requires access to all organizations of the partner (orgAccess "all")';
    fetchMock.mockResolvedValue(json(403, { error: reason, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: ['g-1'] }));
    const err = await postScriptExecute('s-1', { type: 'groups', groupIds: ['g-1'] }, {}, 'system', 'fb').catch((e) => e);
    expect(showToast).not.toHaveBeenCalled();
    expect(describeScriptExecuteError(err, t, new Map(), 'fb')).toBe('scripts:scriptExecutionModal.groups.errors.partnerGroupNeedsAllOrgs');
  });
});

describe('postScriptExecute requester-authority refusal (#13624)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the refusal inline in the user\'s language, not a toast and not "run cancelled"', async () => {
    fetchMock.mockResolvedValue(json(403, { error: 'server text', code: 'REQUESTER_NO_SCRIPT_AUTHORITY' }));
    const err = await postScriptExecute('s-1', ['d-1'], {}, 'system', 'fb').catch((e) => e);
    expect(showToast).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(ActionError);
    expect(describeScriptExecuteError(err, t, new Map(), 'fb')).toBe(
      'Your account has no partner or organization membership that lets it run scripts on this device.',
    );
  });
});

describe('describeScriptExecuteError', () => {
  it('does not invent a count when TOO_MANY_TARGETS carries none', () => {
    const msg = describeScriptExecuteError(new ActionError('server says 612 devices', 400, 'TOO_MANY_TARGETS', {}), t, new Map(), 'fb');
    expect(msg).toBe('server says 612 devices');
  });

  const names = new Map([['g-1', 'Servers'], ['g-2', 'Laptops']]);

  it('names the resolved count and cap for TOO_MANY_TARGETS, with per-group counts', () => {
    const err = new ActionError('x', 400, 'TOO_MANY_TARGETS', {
      count: 612,
      perGroupCounts: [{ id: 'g-1', memberCount: 400 }, { id: 'g-2', memberCount: 300 }],
    });
    const message = describeScriptExecuteError(err, t, names, 'fb');
    expect(message).toContain('"count":612');
    expect(message).toContain('"max":500');
    expect(message).toContain('Servers (400)');
    expect(message).toContain('Laptops (300)');
  });

  it('follows two equal names with their organizations, and leaves the others alone', () => {
    const err = new ActionError('x', 400, 'TOO_MANY_TARGETS', {
      count: 612,
      perGroupCounts: [{ id: 'k-1', memberCount: 3 }, { id: 'k-2', memberCount: 400 }, { id: 'g-1', memberCount: 300 }],
    });
    const alike = new Map([['k-1', 'Kiosks'], ['k-2', 'Kiosks'], ['g-1', 'Servers']]);
    const owners = new Map([['k-1', 'Acme'], ['k-2', 'Contoso'], ['g-1', 'Acme']]);
    expect(describeScriptExecuteError(err, t, alike, 'fb', owners)).toContain('Kiosks · Acme (3), Kiosks · Contoso (400), Servers (300)');
    // A caller that does not know the organizations still gets the names.
    expect(describeScriptExecuteError(err, t, alike, 'fb')).toContain('Kiosks (3), Kiosks (400), Servers (300)');
  });

  it('renders GROUP_NOT_FOUND and NO_TARGETS with their own copy', () => {
    expect(describeScriptExecuteError(new ActionError('x', 404, 'GROUP_NOT_FOUND', { groupIds: ['g-1', 'g-9'] }), t, names, 'fb'))
      .toContain('groupNotFound');
    const none = describeScriptExecuteError(
      new ActionError('x', 400, 'NO_TARGETS', { count: 0, warnings: ['group g-1 was excluded'] }),
      t,
      names,
      'fb',
    );
    expect(none).toContain('noTargets');
    expect(none).toContain('group g-1 was excluded');
  });

  it('states a PARTNER_GROUP_TARGET_UNSUPPORTED refusal in a translated sentence, never the server text or the code copy', () => {
    // runAction replaces the message with the errors-namespace copy for the
    // code, which speaks of configuration policies; neither that nor the
    // server's English reason is shown.
    const forbidden = new ActionError('generic copy', 403, 'PARTNER_GROUP_TARGET_UNSUPPORTED', { error: 'server reason', groupIds: ['g-1'] });
    expect(describeScriptExecuteError(forbidden, t, names, 'fb')).toBe('scripts:scriptExecutionModal.groups.errors.partnerGroupNeedsAllOrgs');
    const refused = new ActionError('generic copy', 400, 'PARTNER_GROUP_TARGET_UNSUPPORTED', { error: 'server reason', groupIds: ['g-1'] });
    expect(describeScriptExecuteError(refused, t, names, 'fb')).toBe('scripts:scriptExecutionModal.groups.errors.partnerGroupNotForThisRun');
  });

  it('has the two partner-group sentences in English', async () => {
    const { i18n } = await import('@/lib/i18n');
    const en = i18n.getFixedT('en') as never;
    const forbidden = new ActionError('generic copy', 403, 'PARTNER_GROUP_TARGET_UNSUPPORTED', {});
    const refused = new ActionError('generic copy', 400, 'PARTNER_GROUP_TARGET_UNSUPPORTED', {});
    expect(describeScriptExecuteError(forbidden, en, names, 'fb'))
      .toBe("Running a script on a partner-wide device group requires access to all of the partner's organizations.");
    expect(describeScriptExecuteError(refused, en, names, 'fb')).toBe('Partner-wide device groups cannot be used for this run.');
  });

  it('falls back to the error message for anything else', () => {
    expect(describeScriptExecuteError(new ActionError('boom', 500), t, names, 'fb')).toBe('boom');
    expect(describeScriptExecuteError(new Error('plain'), t, names, 'fb')).toBe('plain');
    expect(describeScriptExecuteError('weird', t, names, 'fb')).toBe('fb');
  });
});

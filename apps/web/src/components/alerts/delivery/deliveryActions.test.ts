import { ActionError } from '../../../lib/runAction';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock heavy sub-components that load on module init (NotificationChannelForm
// imports @breeze/shared validators; AlertsTabStrip imports routing hooks).
vi.mock('../NotificationChannelList', () => ({ default: () => null }));
vi.mock('../NotificationChannelForm', () => ({ default: () => null }));
vi.mock('../AlertsTabStrip', () => ({ default: () => null }));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: vi.fn(() => ({ currentOrgId: 'org-1' })),
}));

// Core mocks
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('../../shared/Toast', () => ({
  showToast: vi.fn(),
}));

import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import {
  runChannelTest,
  runChannelSave,
  runChannelDelete,
  runRoutingRuleSave,
  runRoutingRuleDelete,
  runDefaultRowSave,
  runEscalationPolicySave,
  runEscalationPolicyDelete,
} from './deliveryActions';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const CHANNEL = { id: 'ch-abc-123', name: 'My Slack Channel' };
const ON_UNAUTHORIZED = vi.fn();

describe('runChannelSave', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a success toast when the server returns 200', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'ch-new' }));

    await runChannelSave(
      { url: '/alerts/channels', method: 'POST', payload: { name: 'Slack' }, channelName: '', isCreate: true },
      { onUnauthorized: ON_UNAUTHORIZED }
    );

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(ON_UNAUTHORIZED).not.toHaveBeenCalled();
  });

  it('shows an error toast when the server returns a non-401 error', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'name is required' }, false, 422));

    await expect(
      runChannelSave(
        { url: '/alerts/channels', method: 'POST', payload: {}, channelName: '', isCreate: true },
        { onUnauthorized: ON_UNAUTHORIZED }
      )
    ).rejects.toThrow();

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(ON_UNAUTHORIZED).not.toHaveBeenCalled();
  });

  // #3989 — the exact reported symptom. The route answers with the reason in a
  // plain `details` string array, and the user used to see only the generic
  // top-level sentence: identical whether the scheme was wrong, the hostname
  // was missing, or SSRF protection rejected the target.
  //
  // Asserts the toast TEXT, not merely that an error toast happened. The test
  // above checks `{ type: 'error' }` only, so the whole regression could return
  // while it stayed green.
  it('surfaces the details[] reasons in the error toast, not just the generic error', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(
        {
          error: 'Invalid webhook channel configuration',
          details: ['Webhook URL must use HTTPS', 'Webhook URL hostname is required'],
        },
        false,
        400
      )
    );

    await expect(
      runChannelSave(
        { url: '/alerts/channels', method: 'POST', payload: {}, channelName: '', isCreate: true },
        { onUnauthorized: ON_UNAUTHORIZED }
      )
    ).rejects.toThrow();

    // ONE exact error-toast call, not a join across every call. Joining passes
    // if the two reasons arrive in separate toasts, or in a success toast —
    // neither of which is the contract. The extractor's own unit test asserts
    // the exact string; this asserts the integration actually delivers it.
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith({
      message:
        'Invalid webhook channel configuration: Webhook URL must use HTTPS; Webhook URL hostname is required',
      type: 'error',
    });
  });

  it('calls onUnauthorized and does not show an error toast on 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn();

    await expect(
      runChannelSave(
        { url: '/alerts/channels', method: 'POST', payload: {}, channelName: '', isCreate: true },
        { onUnauthorized }
      )
    ).rejects.toThrow();

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});

describe('runChannelDelete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a success toast on successful delete', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ success: true }));

    await runChannelDelete(CHANNEL, { onUnauthorized: ON_UNAUTHORIZED });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: expect.stringContaining(CHANNEL.name) })
    );
  });

  it('shows an error toast when delete fails with a non-401 error', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'in use' }, false, 409));

    await expect(runChannelDelete(CHANNEL, { onUnauthorized: ON_UNAUTHORIZED })).rejects.toThrow();

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('calls onUnauthorized and does not show a toast on 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn();

    await expect(runChannelDelete(CHANNEL, { onUnauthorized })).rejects.toThrow();

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});

describe('runRoutingRuleSave', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const RULE = { name: 'Critical Only', priority: 1, conditions: {}, channelIds: ['ch-1'], escalationPolicyId: null, enabled: true };

  it('shows a success toast on create (no id)', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'rr-1' }));

    await runRoutingRuleSave(RULE, { onUnauthorized: ON_UNAUTHORIZED });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Routing rule created' })
    );
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/alerts/routing-rules',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('uses PATCH and "saved" copy when rule has an id', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'rr-1' }));

    await runRoutingRuleSave({ ...RULE, id: 'rr-1' }, { onUnauthorized: ON_UNAUTHORIZED });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Routing rule saved' })
    );
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/alerts/routing-rules/rr-1',
      expect.objectContaining({ method: 'PATCH' })
    );
  });

  it('shows an error toast on failure', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'bad input' }, false, 400));

    await expect(runRoutingRuleSave(RULE, { onUnauthorized: ON_UNAUTHORIZED })).rejects.toThrow();

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('runRoutingRuleDelete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a success toast on successful delete', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ success: true }));

    await runRoutingRuleDelete('rr-1', { onUnauthorized: ON_UNAUTHORIZED });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Routing rule deleted' })
    );
  });

  it('calls onUnauthorized and does not show a toast on 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn();

    await expect(runRoutingRuleDelete('rr-1', { onUnauthorized })).rejects.toThrow();

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});

describe('runChannelTest', () => {
  let fetchChannelsMock: () => Promise<void>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchChannelsMock = vi.fn(async () => {});
  });

  it('shows an ERROR toast with the testResult message when testResult.success is false', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        testResult: { success: false, message: 'application token is invalid' },
      })
    );

    await runChannelTest(CHANNEL, {
      fetchChannels: fetchChannelsMock,
      onUnauthorized: vi.fn(),
    });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'application token is invalid' })
    );
    // List must be refetched even on failure so last_tested_at updates
    expect(fetchChannelsMock).toHaveBeenCalledTimes(1);
  });

  it('shows a SUCCESS toast when testResult.success is true', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        testResult: { success: true },
      })
    );

    await runChannelTest(CHANNEL, {
      fetchChannels: fetchChannelsMock,
      onUnauthorized: vi.fn(),
    });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' })
    );
    expect(fetchChannelsMock).toHaveBeenCalledTimes(1);
  });

  it('calls onUnauthorized and skips the refetch when the endpoint returns 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));

    const onUnauthorized = vi.fn();
    await runChannelTest(CHANNEL, {
      fetchChannels: fetchChannelsMock,
      onUnauthorized,
    });

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
    // Page is being replaced by login redirect; do NOT refetch from a just-401'd session
    expect(fetchChannelsMock).not.toHaveBeenCalled();
  });

  it('surfaces a non-ActionError that escapes runAction instead of swallowing it (M2)', async () => {
    // A raw rejection that runAction re-throws as a network ActionError would be
    // an ActionError; to exercise the *non*-ActionError path, make onUnauthorized
    // (invoked by runAction on 401) throw — that error is not an ActionError and
    // previously fell through silently with no toast.
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn(() => { throw new Error('redirect blew up'); });

    await runChannelTest(CHANNEL, {
      fetchChannels: fetchChannelsMock,
      onUnauthorized,
    });

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'redirect blew up' })
    );
    // Still refetches (the failure was surfaced, not swallowed).
    expect(fetchChannelsMock).toHaveBeenCalledTimes(1);
  });
});

describe('runDefaultRowSave (W05b)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('PUTs /alerts/routing-rules/default with the axis and channels and toasts success', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { id: 'default-row' } }));
    await runDefaultRowSave({ ownerScope: 'partner', channelIds: ['ch-1'], escalationPolicyId: null }, { onUnauthorized: ON_UNAUTHORIZED });
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/alerts/routing-rules/default', expect.objectContaining({ method: 'PUT' }));
    expect(JSON.parse((fetchWithAuthMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ ownerScope: 'partner', channelIds: ['ch-1'], escalationPolicyId: null });
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('runRoutingRuleSave sends escalationPolicyId', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { id: 'r' } }));
    await runRoutingRuleSave({ name: 'x', priority: 1, conditions: { monitorKinds: ['cpu'] }, channelIds: ['ch-1'], escalationPolicyId: 'ep-1', enabled: true }, { onUnauthorized: ON_UNAUTHORIZED });
    expect(JSON.parse((fetchWithAuthMock.mock.calls[0]![1] as RequestInit).body as string)).toMatchObject({ escalationPolicyId: 'ep-1', conditions: { monitorKinds: ['cpu'] } });
  });
});

describe('runEscalationPolicySave / runEscalationPolicyDelete (W05b)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('POSTs a new policy with ownerScope + orgId and toasts success', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'ep-new' }));
    await runEscalationPolicySave({ name: 'On-call', steps: [{ delayMinutes: 15, channelIds: ['ch-1'] }], ownerScope: 'organization', orgId: 'org-1' }, { onUnauthorized: ON_UNAUTHORIZED });
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/alerts/policies', expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse((fetchWithAuthMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ name: 'On-call', steps: [{ delayMinutes: 15, channelIds: ['ch-1'] }], ownerScope: 'organization', orgId: 'org-1' });
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
  it('PUTs an existing policy without ownerScope/orgId', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'ep-1' }));
    await runEscalationPolicySave({ id: 'ep-1', name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'] }], ownerScope: 'partner' }, { onUnauthorized: ON_UNAUTHORIZED });
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/alerts/policies/ep-1', expect.objectContaining({ method: 'PUT' }));
    expect(JSON.parse((fetchWithAuthMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'] }] });
  });
  it('PUTs only the parts it is given', async () => {
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ id: 'ep-1' }));
    await runEscalationPolicySave({ id: 'ep-1', name: 'Renamed' }, { onUnauthorized: ON_UNAUTHORIZED });
    expect(JSON.parse((fetchWithAuthMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ name: 'Renamed' });
  });
  it('DELETE failure toasts an error', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'nope' }, false, 500));
    await expect(runEscalationPolicyDelete({ id: 'ep-1', name: 'On-call' }, { onUnauthorized: ON_UNAUTHORIZED })).rejects.toBeInstanceOf(ActionError);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMlFeatureFlags } from './useMlFeatureFlags';
import { fetchWithAuth } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';

vi.mock('../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const setCurrentOrgId = (orgId: string | null) => {
  useOrgStore.setState({ currentOrgId: orgId });
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const disabledFlag = {
  flag: 'ml.anomalies.enabled' as const,
  enabled: false,
  defaultEnabled: false,
  source: 'org_settings',
};

describe('useMlFeatureFlags', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    // Default to an active org so the fetch path runs; the no-org case is
    // exercised explicitly below.
    setCurrentOrgId('org-1');
  });

  it('parses the mlFeatureFlags response shape', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ mlFeatureFlags: { 'ml.anomalies.enabled': disabledFlag } }),
    );

    const { result } = renderHook(() => useMlFeatureFlags());

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.error).toBeNull();
    expect(result.current.flags['ml.anomalies.enabled']?.enabled).toBe(false);
    expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
    expect(result.current.isDisabled('ml.rca.enabled')).toBe(false);
  });

  it('parses the alternative data response shape', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ data: { 'ml.anomalies.enabled': disabledFlag } }),
    );

    const { result } = renderHook(() => useMlFeatureFlags());

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.flags['ml.anomalies.enabled']?.enabled).toBe(false);
    expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
  });

  it('fails OPEN on a non-ok response: records the error but leaves every flag enabled', async () => {
    // INTENTIONAL fail-open contract: when the flag endpoint errors we set
    // loaded=true with no flags, so isDisabled(...) returns false for every
    // flag and ML features stay visible rather than disappearing on a transient
    // config-load failure. This test pins that behavior so a future change that
    // flips it to fail-closed is a conscious decision, not an accident.
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ error: 'boom' }, false, 500));

    const { result } = renderHook(() => useMlFeatureFlags());

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.error).toContain('500');
    expect(result.current.flags).toEqual({});
    expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
  });

  it('fails OPEN when the request rejects', async () => {
    fetchWithAuthMock.mockRejectedValueOnce(new Error('network down'));

    const { result } = renderHook(() => useMlFeatureFlags());

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.error).toBe('network down');
    expect(result.current.isDisabled('ml.device_reliability.enabled')).toBe(false);
  });

  it('skips the request when there is no active org (All-orgs scope)', async () => {
    setCurrentOrgId(null);

    const { result } = renderHook(() => useMlFeatureFlags());

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
    expect(result.current.flags).toEqual({});
    expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
  });

  it.each([['another organization', 'org-1'], ['All organizations', null]])(
    'asks for the organization it is given, with %s in the header',
    async (_name, headerOrgId) => {
      setCurrentOrgId(headerOrgId);
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ mlFeatureFlags: { 'ml.anomalies.enabled': disabledFlag } }),
      );

      const { result } = renderHook(() => useMlFeatureFlags('org-device'));

      await waitFor(() => expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/config/ml-feature-flags', { orgIdOverride: 'org-device' });
    },
  );

  it('treats flags as not-disabled until loaded resolves', () => {
    fetchWithAuthMock.mockReturnValueOnce(new Promise<Response>(() => {}));

    // An organization of its own: the next test would join a read that never ends.
    const { result } = renderHook(() => useMlFeatureFlags('org-unanswered'));

    expect(result.current.loaded).toBe(false);
    expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
  });

  describe('when the header changes the organization', () => {
    const answers = new Map<string, (response: Response) => void>();
    const answer = async (orgId: string, enabled: boolean) => act(async () => {
      answers.get(orgId)!(makeJsonResponse({ mlFeatureFlags: { 'ml.anomalies.enabled': { ...disabledFlag, enabled } } }));
    });
    beforeEach(() => {
      answers.clear();
      fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => { answers.set(useOrgStore.getState().currentOrgId!, resolve); }));
    });

    // A read without an answer would be joined by the next test.
    afterEach(async () => { for (const orgId of answers.keys()) await answer(orgId, true); });

    it('forgets the flags of the former one until the new answer is there', async () => {
      const { result } = renderHook(() => useMlFeatureFlags());
      await answer('org-1', false);
      expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
      act(() => setCurrentOrgId('org-2'));
      expect(result.current.loaded).toBe(false);
      expect(result.current.flags).toEqual({});
      expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
    });

    it('does not keep them when the read for the new one fails', async () => {
      const { result } = renderHook(() => useMlFeatureFlags());
      await answer('org-1', false);
      act(() => setCurrentOrgId('org-2'));
      await act(async () => { answers.get('org-2')!(makeJsonResponse({}, false, 500)); });
      expect(result.current.loaded).toBe(true);
      expect(result.current.error).toContain('500');
      expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
    });

    it('drops a late answer for the former one', async () => {
      const { result } = renderHook(() => useMlFeatureFlags());
      act(() => setCurrentOrgId('org-2'));
      await answer('org-2', true);
      await answer('org-1', false);
      expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(false);
    });
  });

  describe('asked for by several parts of a page at the same time', () => {
    const answers: ((response: Response) => void)[] = [];
    const flagged = (enabled: boolean) => makeJsonResponse({ mlFeatureFlags: { 'ml.anomalies.enabled': { ...disabledFlag, enabled } } });
    beforeEach(() => {
      answers.length = 0;
      fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    });
    const flush = () => act(async () => { for (const answer of answers.splice(0)) answer(flagged(false)); });

    it('goes out once for one organization, and every part has the answer', async () => {
      const parts = [renderHook(() => useMlFeatureFlags('org-1')), renderHook(() => useMlFeatureFlags('org-1')), renderHook(() => useMlFeatureFlags('org-1'))];
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      await flush();
      for (const { result } of parts) expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
    });

    it('goes out for each of two organizations', async () => {
      renderHook(() => useMlFeatureFlags('org-1'));
      renderHook(() => useMlFeatureFlags('org-2'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      await flush();
    });

    it('is not kept: a part that comes after the answer asks again, also after a failed one', async () => {
      renderHook(() => useMlFeatureFlags('org-1'));
      await flush();
      renderHook(() => useMlFeatureFlags('org-1'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      await act(async () => { answers.splice(0)[0]!(makeJsonResponse({}, false, 500)); });
      const { result } = renderHook(() => useMlFeatureFlags('org-1'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);
      await flush();
      expect(result.current.error).toBeNull();
    });

    it('a reload never takes the answer to a question from before it', async () => {
      const { result } = renderHook(() => useMlFeatureFlags('org-1'));
      act(() => { void result.current.reload(); });
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      // Who comes now asks with the reload, not with the older question.
      const late = renderHook(() => useMlFeatureFlags('org-1'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      const [before, after] = answers.splice(0);
      await act(async () => { after!(flagged(false)); });
      await act(async () => { before!(flagged(true)); });
      expect(result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
      expect(late.result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
    });
  });

  describe('with an age up to which an answer is still good', () => {
    const render = () => renderHook(({ enabled }) => useMlFeatureFlags(undefined, { enabled, maxAgeMs: 60_000 }), { initialProps: { enabled: true } });
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ mlFeatureFlags: { 'ml.anomalies.enabled': disabledFlag } }));
    });
    afterEach(() => { vi.useRealTimers(); });
    const reopen = async (view: ReturnType<typeof render>) => {
      view.rerender({ enabled: false });
      await act(async () => { view.rerender({ enabled: true }); });
    };

    it('asks once per organization, and again when the answer is older', async () => {
      const view = render();
      await act(async () => {});
      await reopen(view);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      await act(async () => setCurrentOrgId('org-2'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      await act(async () => setCurrentOrgId('org-1'));
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      expect(view.result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
      vi.setSystemTime(Date.now() + 61_000);
      await reopen(view);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);
    });

    it('asks again after a read that failed', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({}, false, 500));
      const view = render();
      await act(async () => {});
      await reopen(view);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
      expect(view.result.current.isDisabled('ml.anomalies.enabled')).toBe(true);
    });
  });
});

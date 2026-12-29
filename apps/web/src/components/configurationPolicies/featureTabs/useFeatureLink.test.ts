// useFeatureLink.test.ts
import { act, renderHook } from '@testing-library/react';
import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFeatureLink } from './useFeatureLink';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { navigateTo } from '@/lib/navigation';
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const POLICY = '10000000-0000-4000-8000-000000000009';
const LINK = '30000000-0000-4000-8000-000000000001';
const payload = { featureType: 'monitors' as const, featurePolicyId: null,
  inlineSettings: { items: [{ monitorId: '20000000-0000-4000-8000-000000000001', enabled: true }] } };

describe('feature Save action feedback', () => {
  it.each([null, LINK])('shows success for Save with existing link %s', async (existingId) => {
    const row = { id: LINK, ...payload };
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(row), { status: 200 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(existingId, payload)).toEqual(row); });
    expect(fetchWithAuth).toHaveBeenCalledWith(existingId
      ? `/configuration-policies/${POLICY}/features/${LINK}` : `/configuration-policies/${POLICY}/features`,
    expect.objectContaining({ method: existingId ? 'PATCH' : 'POST' }));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
  it('save with successMessage null stays silent; a string overrides the default', async () => {
    vi.clearAllMocks();
    const row = { id: LINK, ...payload };
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify(row), { status: 200 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload, { successMessage: null })).toEqual(row); });
    expect(showToast).not.toHaveBeenCalled();
    await act(async () => { await result.current.save(LINK, payload, { successMessage: 'Custom' }); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Custom' }));
  });
  it.each([200, 403])('surfaces a failed body at HTTP %s and retains inline error', async (status) => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'Denied' }), { status }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.error).toBeTruthy();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
  it('maps MONITOR_NOT_ATTACHABLE to readable copy instead of the bare code (#8372)', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ error: 'MONITOR_NOT_ATTACHABLE' }), { status: 400 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.error).toBeTruthy();
    expect(result.current.error).not.toContain('MONITOR_NOT_ATTACHABLE');
    expect(result.current.error).toMatch(/partner-wide monitors/);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.not.stringContaining('MONITOR_NOT_ATTACHABLE'),
    }));
  });
  it('maps a 403 FEATURE_HIDDEN to a readable sentence instead of "Not found"', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(
      new Response(JSON.stringify({ error: 'Not found', code: 'FEATURE_HIDDEN' }), { status: 403 }),
    );
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.error).toBe('This option is not available on this server.');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: 'This option is not available on this server.',
    }));
  });
  it('leaves other 403 codes alone', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(
      new Response(JSON.stringify({ error: 'Denied', code: 'SOMETHING_ELSE' }), { status: 403 }),
    );
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.error).toBe('Denied');
  });
  it.each([
    ['TOO_MANY_RULE_SETS', /at most 20 rule sets/],
    ['INVALID_RULE_SET_IDS', /not valid/],
    ['YARA_RULE_SET_NOT_ATTACHABLE', /cannot use some of the selected rule sets/],
  ])('maps the rule-set gate code %s to readable copy (#6267)', async (code, copy) => {
    vi.mocked(fetchWithAuth).mockResolvedValue(
      new Response(JSON.stringify({ error: 'raw gate text', code, ruleSetIds: ['x'] }), { status: 400 }),
    );
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.error).toMatch(copy);
    expect(result.current.errorDetail).toMatchObject({ status: 400, code, body: { ruleSetIds: ['x'] } });
  });
  it('redirects on 401 without an extra toast', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response('{}', { status: 401 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
    expect(showToast).not.toHaveBeenCalled();
  });
it.each([null, LINK])(
  'saves time_sync through runAction for link %s',
  async (existingId) => {
    vi.clearAllMocks();
    const timePayload = {
      featureType: 'time_sync' as const,
      featurePolicyId: null,
      inlineSettings: {
        enforceNtp: false,
        ntpServers: [],
        pollIntervalMinutes: 60,
        timezone: { expected: 'site', pinnedTimezone: null, autoFix: false },
      },
    };
    const row = { id: LINK, ...timePayload };
    vi.mocked(fetchWithAuth).mockResolvedValue(
      new Response(JSON.stringify(row), { status: 200 }),
    );
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => {
      expect(await result.current.save(existingId, timePayload)).toEqual(row);
    });
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' }),
    );
  },
);
});

describe('structured save errors', () => {
  beforeEach(() => vi.clearAllMocks());
  it('exposes status, code and body so tabs can render code-specific UI, and clears them with the error', async () => {
    const body = { error: 'No catalog', code: 'security_agents_catalog_missing', setupPath: '/integrations#huntress' };
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(body), { status: 400 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    expect(result.current.errorDetail).toBeUndefined();
    await act(async () => { expect(await result.current.save(LINK, payload)).toBeNull(); });
    expect(result.current.errorDetail).toMatchObject({ status: 400, code: 'security_agents_catalog_missing', body });
    act(() => result.current.clearError());
    expect(result.current.errorDetail).toBeUndefined();
  });
});

// #6644 review finding 4: the hook is shared by every feature tab.
describe('shared hook stays feature-neutral', () => {
  beforeEach(() => vi.clearAllMocks());
  it('falls back to a neutral error, never the monitor-specific "Failed to save monitor"', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({}), { status: 500 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { await result.current.save(LINK, { ...payload, featureType: 'patch' as never }); });
    await act(async () => { await result.current.remove(LINK); });
    const messages = vi.mocked(showToast).mock.calls.map(([toast]) => toast.message);
    expect(messages).toHaveLength(2);
    for (const message of messages) expect(message).not.toMatch(/monitor/i);
  });
  it('says what a remove and a reset to parent did', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(null, { status: 204 }));
    vi.mocked(showToast).mockClear();
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { await result.current.remove(LINK); });
    await act(async () => { await result.current.remove(LINK, { toParent: true }); });
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual([
      'Removed from this policy',
      "Reset: the parent policy's settings apply again",
    ]);
  });
  it('toasts success on remove by default; successMessage overrides and null silences', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(null, { status: 204 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.remove(LINK, { successMessage: null })).toBe(true); });
    expect(showToast).not.toHaveBeenCalled();
    await act(async () => { expect(await result.current.remove(LINK)).toBe(true); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    vi.mocked(showToast).mockClear();
    await act(async () => { expect(await result.current.remove(LINK, { successMessage: 'Removed' })).toBe(true); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Removed' }));
  });
  it.each([200, 403])('remove surfaces failed body at HTTP %s', async (status) => {
    vi.clearAllMocks();
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'Denied' }), { status }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.remove(LINK)).toBe(false); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
  it('remove redirects on 401 without an extra toast', async () => {
    vi.clearAllMocks();
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response('{}', { status: 401 }));
    const { result } = renderHook(() => useFeatureLink(POLICY));
    await act(async () => { expect(await result.current.remove(LINK)).toBe(false); });
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
    expect(showToast).not.toHaveBeenCalled();
  });
});

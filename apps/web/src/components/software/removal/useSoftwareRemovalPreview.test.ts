import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import { useSoftwareRemovalPreview } from './useSoftwareRemovalPreview';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const ORG = '11111111-1111-4111-8111-111111111111';
const PREVIEW = {
  orgs: [{
    orgId: ORG, orgName: 'Org A', deviceIds: ['d1'], versionsByDevice: { d1: ['1.0'] },
    totalDevices: 1, capped: false, offlineCount: 0, samples: [{ deviceId: 'd1', hostname: 'host-1' }], skipped: {},
  }],
  totalDevices: 1,
  capped: false,
};

describe('useSoftwareRemovalPreview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
  });

  it('posts the title to the preview route pinned to the organization the user saw', async () => {
    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    const { result } = renderHook(() => useSoftwareRemovalPreview({ open: true, name: 'Zoom', vendor: 'Zoom Video', orgId: ORG }));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/software-inventory/remove/preview');
    expect(init).toMatchObject({ method: 'POST', orgIdOverride: ORG });
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: 'Zoom', vendor: 'Zoom Video', orgId: ORG });
    expect(result.current.state).toMatchObject({ status: 'ready', preview: PREVIEW });
  });

  it('sends the site in view and the ticked devices (#14786, #14757)', async () => {
    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    const SITE = '33333333-3333-4333-8333-333333333333';
    const { result } = renderHook(() =>
      useSoftwareRemovalPreview({ open: true, name: 'Zoom', vendor: null, orgId: ORG, siteId: SITE, deviceIds: ['d1', 'd2'] }));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: 'Zoom', orgId: ORG, siteId: SITE, deviceIds: ['d1', 'd2'] });
  });

  it('reads again for another site or another selection', async () => {
    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    const { result, rerender } = renderHook((props: { siteId: string | null; deviceIds: string[] | null }) =>
      useSoftwareRemovalPreview({ open: true, name: 'Zoom', vendor: null, orgId: ORG, ...props }),
    { initialProps: { siteId: null as string | null, deviceIds: null as string[] | null } });
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    fetchMock.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ siteId: 'site-2', deviceIds: null });
    expect(result.current.state.status).toBe('loading');
    fetchMock.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ siteId: 'site-2', deviceIds: ['d1'] });
    expect(result.current.state.status).toBe('loading');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('sends no vendor and injects no organization for an application without a vendor in all organizations', async () => {
    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    const { result } = renderHook(() => useSoftwareRemovalPreview({ open: true, name: 'Tool', vendor: null, orgId: null }));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init).toMatchObject({ orgIdOverride: null });
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: 'Tool' });
  });

  it('reports the server reason on an error and loads again on retry', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Access to this organization denied' }, 403));
    const { result } = renderHook(() => useSoftwareRemovalPreview({ open: true, name: 'Zoom', vendor: null, orgId: ORG }));
    await waitFor(() => expect(result.current.state.status).toBe('error'));
    expect(result.current.state).toMatchObject({ reason: 'Access to this organization denied' });

    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('treats a malformed answer as an error without a reason', async () => {
    fetchMock.mockResolvedValueOnce(json({ unexpected: true }));
    const { result } = renderHook(() => useSoftwareRemovalPreview({ open: true, name: 'Zoom', vendor: null, orgId: ORG }));
    await waitFor(() => expect(result.current.state.status).toBe('error'));
    expect(result.current.state).toMatchObject({ reason: null });
  });

  it('reads nothing while closed', () => {
    renderHook(() => useSoftwareRemovalPreview({ open: false, name: 'Zoom', vendor: null, orgId: ORG }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never shows one title\'s preview for another', async () => {
    fetchMock.mockResolvedValueOnce(json(PREVIEW));
    const { result, rerender } = renderHook((props: { name: string }) =>
      useSoftwareRemovalPreview({ open: true, name: props.name, vendor: null, orgId: ORG }), { initialProps: { name: 'Zoom' } });
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    fetchMock.mockReturnValueOnce(new Promise(() => undefined));
    rerender({ name: 'Slack' });
    expect(result.current.state.status).toBe('loading');
  });
});

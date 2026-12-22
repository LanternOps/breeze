import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, registerOrgIdProvider, useAuthStore } from './auth';

describe('fetchWithAuth: slot-prefixed paths', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    registerOrgIdProvider(() => null);
    useAuthStore.setState({
      tokens: { accessToken: 'token', expiresAt: Date.now() + 60_000 } as never,
      user: { id: 'u1', email: 'u@example.com' } as never,
      isAuthenticated: true,
    });
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    registerOrgIdProvider(() => null);
  });

  it('keeps a /i/<slot>/api/v1/ path instead of prepending /api/v1', async () => {
    await fetchWithAuth('/i/api-2/api/v1/tunnels', { method: 'POST' });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/i/api-2/api/v1/tunnels');
  });

  it('still injects the ambient org id into such a path', async () => {
    registerOrgIdProvider(() => 'org-7');
    await fetchWithAuth('/i/api-2/api/v1/devices/d1/sessions/live');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/i/api-2/api/v1/devices/d1/sessions/live?orgId=org-7');
  });

  it('leaves ordinary paths alone', async () => {
    await fetchWithAuth('/tunnels');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/v1/tunnels');
  });

  it('does not treat an uppercase or nested slot as a slot path', async () => {
    await fetchWithAuth('/i/API/api/v1/tunnels');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/v1/i/API/api/v1/tunnels');
  });
});

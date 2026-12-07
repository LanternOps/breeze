// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const config = { api_url: 'https://api.example.test', agent_id: 'a1', token: 'dev-token' };

afterEach(() => {
  delete window.__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.resetModules();
  invoke.mockReset();
});

describe('helperRequest response headers (#13240 W08: Retry-After)', () => {
  it('returns the headers helper_fetch collected in Tauri', async () => {
    window.__TAURI_INTERNALS__ = {};
    invoke.mockResolvedValue({ status: 429, headers: { 'retry-after': '45' }, body: '{}', stream_id: null });
    const { helperRequest } = await import('./helperFetch');
    const res = await helperRequest(config, 'https://api.example.test/x', { method: 'GET' });
    expect(res).toMatchObject({ ok: false, status: 429, headers: { 'retry-after': '45' } });
  });

  it('returns the fetch headers in browser dev mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } })));
    const { helperRequest } = await import('./helperFetch');
    const res = await helperRequest(config, 'https://api.example.test/x', { method: 'GET' });
    expect(res.headers?.['retry-after']).toBe('30');
  });
});

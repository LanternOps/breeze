import { beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn());
vi.mock('../mailLinks/store', () => ({ requestMailLink: request }));
vi.mock('bullmq', () => ({ Queue: class { close = vi.fn(); } }));
vi.mock('../redis', () => ({ getBullMQConnection: () => ({}) }));
const capture = vi.hoisted(() => vi.fn());
vi.mock('../sentry', () => ({ captureException: capture }));

import { storePortalSelfRegistration } from './queue';

const data = { email: 'pat@contoso.example.com', name: 'Pat Doe', host: 'portal.contoso.example.com' };

beforeEach(() => { request.mockReset(); capture.mockReset(); });

describe('storePortalSelfRegistration (W6 D3)', () => {
  it('stores what the visitor sent and returns the id', async () => {
    request.mockResolvedValue('row-1');
    expect(await storePortalSelfRegistration(data)).toBe('row-1');
    expect(request).toHaveBeenCalledWith({ purpose: 'portal_self_register', address: data.email, mail: data });
  });

  it('returns null and reports it without PII when it cannot be stored', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    request.mockRejectedValueOnce(new Error(`Failed query, params: ${data.email}, ${data.name}`));
    expect(await storePortalSelfRegistration(data)).toBeNull();
    const reported = JSON.stringify([error.mock.calls, capture.mock.calls.map(([e]) => (e as Error).message)]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(reported).not.toContain(data.email);
    expect(reported).not.toContain(data.name);
  });
});

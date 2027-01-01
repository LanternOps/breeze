import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ enqueue: vi.fn(), auth: { name: 'auth-email' }, portal: { name: 'portal-self-registration' } }));
vi.mock('../bullmqUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bullmqUtils')>()),
  enqueueOrReplaceStale: mocks.enqueue,
}));
vi.mock('../authEmailQueue', () => ({ getAuthEmailQueue: () => mocks.auth }));
vi.mock('../portalSelfRegistration/queue', () => ({ getPortalSelfRegistrationQueue: () => mocks.portal }));

import { enqueueMailLink, ENQUEUE_TIMEOUT_MS } from './queue';

const ID = '6f1c2f3e-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('enqueueMailLink', () => {
  it('puts the row id on the queue of its purpose, and nothing else', async () => {
    mocks.enqueue.mockResolvedValue(undefined);
    expect(await enqueueMailLink(ID, 'password_reset')).toBe(true);
    expect(await enqueueMailLink(ID, 'portal_self_register')).toBe(true);
    expect(mocks.enqueue.mock.calls.map(([queue, , , data]) => [queue, data])).toEqual([
      [mocks.auth, { kind: 'mail-link', id: ID }],
      [mocks.portal, { kind: 'mail-link', id: ID }],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait for a Redis that does not answer', async () => {
    mocks.enqueue.mockReturnValue(new Promise(() => undefined));
    const queued = enqueueMailLink(ID, 'signup');
    await vi.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS);
    expect(await queued).toBe(false);
  });

  it('answers false, and says nothing of the job, when Redis refuses it', async () => {
    mocks.enqueue.mockRejectedValue(new Error('READONLY person@example.com'));
    expect(await enqueueMailLink(ID, 'signup')).toBe(false);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('person@');
  });
});

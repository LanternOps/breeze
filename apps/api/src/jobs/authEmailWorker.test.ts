import { beforeEach, describe, expect, it, vi } from 'vitest';

const { deliver, request, peek, create } = vi.hoisted(() => ({
  deliver: vi.fn(),
  request: vi.fn(),
  peek: vi.fn(),
  create: vi.fn(),
}));
vi.mock('../services/redis', () => ({ getRedis: vi.fn(() => null), getBullMQConnection: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/pendingRegistration', () => ({ peekPendingRegistration: peek, adoptPendingRegistration: create }));
vi.mock('../services/mailLinks', () => ({
  deliverMailLink: deliver,
  adoptMailLink: request,
  describeError: (err: unknown) => (err instanceof Error ? err.name : 'unknown'),
}));
vi.mock('../services/mailLinks/passwordResetMail', () => ({ passwordResetMail: vi.fn() }));
vi.mock('../services/mailLinks/signupMail', () => ({ signupMail: vi.fn() }));
vi.mock('../services/staffInviteMail', () => ({ staffInviteMail: vi.fn() }));
vi.mock('../services/portalInviteMail', () => ({ portalInviteMail: vi.fn() }));
vi.mock('../services/portalPasswordResetMail', () => ({ portalPasswordResetMail: vi.fn() }));

import { handleAuthEmailJob } from './authEmailWorker';

beforeEach(() => {
  vi.resetAllMocks();
  deliver.mockResolvedValue('sent');
  request.mockResolvedValue('row-1');
  create.mockResolvedValue('row-2');
});

describe('handleAuthEmailJob', () => {
  it('delivers the request the job names', async () => {
    await handleAuthEmailJob({ kind: 'mail-link', id: 'row-9' });
    // Every purpose but the portal access request, which has its own queue.
    const handler = expect.any(Function);
    expect(deliver).toHaveBeenCalledWith('row-9', {
      password_reset: handler, signup: handler, staff_invite: handler, portal_invite: handler, portal_password_reset: handler,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('a failed delivery fails the job', async () => {
    deliver.mockRejectedValue(new Error('[mail-links] password_reset mail not sent'));
    await expect(handleAuthEmailJob({ kind: 'mail-link', id: 'row-9' })).rejects.toThrow('not sent');
  });

  describe('jobs queued by the previous version', () => {
    it('a reset is stored, then delivered', async () => {
      await handleAuthEmailJob({ kind: 'password-reset', email: ' Admin@MSP.com' }, 1_800_000_000_000);
      expect(request).toHaveBeenCalledWith({
        purpose: 'password_reset', address: 'admin@msp.com', mail: { email: 'admin@msp.com' }, requestedAt: new Date(1_800_000_000_000),
      });
      expect(deliver).toHaveBeenCalledWith('row-1', expect.anything());
    });

    it('a sign-up is moved out of Redis, then delivered', async () => {
      const signup = { email: 'new@corp.com', createdAt: 1_800_000_000_000 };
      peek.mockResolvedValue(signup);
      await handleAuthEmailJob({ kind: 'registration', tokenHash: 'h1' });
      expect(peek).toHaveBeenCalledWith('h1');
      expect(create).toHaveBeenCalledWith(signup, 'h1');
      expect(deliver).toHaveBeenCalledWith('row-2', expect.anything());
    });

    it('one that is stored already, or replaced by a newer one, sends nothing and is not retried', async () => {
      request.mockResolvedValue(null);
      await expect(handleAuthEmailJob({ kind: 'password-reset', email: 'admin@msp.com' })).resolves.toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
    });

    it('a sign-up whose record is gone sends nothing and is not retried', async () => {
      peek.mockResolvedValue(null);
      await expect(handleAuthEmailJob({ kind: 'registration', tokenHash: 'h1' })).resolves.toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    });

    it('once stored, a failed attempt does not run the job, and store the request, again', async () => {
      deliver.mockRejectedValue(new Error('mail down'));
      await expect(handleAuthEmailJob({ kind: 'password-reset', email: 'admin@msp.com' })).resolves.toBeUndefined();
      request.mockRejectedValue(new Error('postgres down'));
      await expect(handleAuthEmailJob({ kind: 'password-reset', email: 'admin@msp.com' })).rejects.toThrow();
    });
  });
});

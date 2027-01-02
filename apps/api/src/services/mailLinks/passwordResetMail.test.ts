import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  eligibility: vi.fn(),
  advance: vi.fn(),
  attach: vi.fn(),
  cooldown: vi.fn(),
  audit: vi.fn(),
  failedLogin: vi.fn(),
}));
vi.mock('../../db', () => ({
  db: { transaction: async (fn: (tx: unknown) => unknown) => fn({}) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
}));
vi.mock('../passwordResetEligibility', () => ({ getPasswordResetEligibility: mocks.eligibility }));
vi.mock('../authLifecycle', () => ({ advanceUserEpochs: mocks.advance }));
vi.mock('../auditService', () => ({ createAuditLog: mocks.audit }));
vi.mock('../anomalyMetrics', () => ({ recordFailedLogin: mocks.failedLogin }));
vi.mock('./store', () => ({ attachToken: mocks.attach, mailCooldownUntil: mocks.cooldown }));

import type { EmailService } from './deliver';
import { passwordResetMail } from './passwordResetMail';
import type { MailClaim } from './store';

const sendPasswordReset = vi.fn(async (_mail: { to: string; resetUrl: string }) => undefined);
const email = { sendPasswordReset } as unknown as EmailService;
const claim: MailClaim = {
  id: 'r1', claim: 'c1', purpose: 'password_reset', addressDigest: 'd', sends: 0, expiresAt: new Date(Date.now() + 3_600_000), payload: { claims: null, link: null, mail: { email: 'admin@msp.com' } },
};
const known = { allowed: true, userId: 'u1', email: 'admin@msp.com' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cooldown.mockResolvedValue(null);
  mocks.attach.mockResolvedValue(true);
  mocks.advance.mockResolvedValue({ passwordResetEpoch: 7 });
});

describe('passwordResetMail', () => {
  it('advances the generation, binds the new token to it and mails exactly that token', async () => {
    mocks.eligibility.mockResolvedValue(known);
    const plan = await passwordResetMail(claim, email);
    expect(mocks.advance).toHaveBeenCalledWith(expect.anything(), 'u1', { passwordReset: true });
    const [, token, claims] = mocks.attach.mock.calls[0]!;
    expect(claims).toEqual({ userId: 'u1', passwordResetEpoch: 7, email: 'admin@msp.com' });

    if (plan.kind !== 'mail') throw new Error(plan.kind);
    expect(sendPasswordReset).not.toHaveBeenCalled();
    await plan.send();
    expect(sendPasswordReset).toHaveBeenCalledWith(expect.objectContaining({ to: 'admin@msp.com' }));
    expect(sendPasswordReset.mock.calls[0]![0].resetUrl).toContain(`/reset-password?token=${encodeURIComponent(token)}`);
    await plan.sent!();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'u1', result: 'success' }));
  });

  it.each([
    ['an address without an account', { allowed: false, reason: 'unknown_user' }, 0, 0],
    ['a suspended tenant', { allowed: false, reason: 'tenant_inactive', userId: 'u1', detail: 'partner:suspended' }, 1, 1],
    ['an account that must use SSO', { allowed: false, reason: 'sso_required', userId: 'u1' }, 1, 0],
  ])('%s: no mail and no new generation, but a row of the same form', async (_name, eligibility, audits, metrics) => {
    mocks.eligibility.mockResolvedValue(eligibility);
    expect(await passwordResetMail(claim, email)).toEqual({ kind: 'silent' });
    expect(mocks.advance).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledTimes(audits);
    expect(mocks.failedLogin).toHaveBeenCalledTimes(metrics);
    const [, token, claims] = mocks.attach.mock.calls[0]!;
    expect(token).toHaveLength(48);
    expect(Object.keys(claims)).toEqual(['userId', 'passwordResetEpoch', 'email']);
    expect(claims.userId).not.toBe('u1');
  });

  it.each([['a known address', known], ['an unknown address', { allowed: false, reason: 'unknown_user' }]])(
    'within the cooldown, %s gets no mail and keeps its link', async (_name, eligibility) => {
      mocks.eligibility.mockResolvedValue(eligibility);
      mocks.cooldown.mockResolvedValue(new Date());
      expect(await passwordResetMail(claim, email)).toEqual({ kind: 'dropped' });
      expect(mocks.advance).not.toHaveBeenCalled();
      expect(mocks.attach).not.toHaveBeenCalled();
    });

  it('mails nothing when another process took the request over', async () => {
    mocks.eligibility.mockResolvedValue(known);
    mocks.attach.mockResolvedValue(false);
    await expect(passwordResetMail(claim, email)).rejects.toThrow('taken over');
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ attach: vi.fn(), cooldown: vi.fn(), accounts: [] as Array<{ name: string }> }));
vi.mock('../../db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => mocks.accounts }) }) }) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
}));
vi.mock('../../db/schema', () => ({ users: { name: 'users.name', email: 'users.email' } }));
vi.mock('./store', () => ({
  attachToken: mocks.attach, mailCooldownUntil: mocks.cooldown, peekMailLink: vi.fn(), requestMailLink: vi.fn(), takeMailLink: vi.fn(),
}));

import type { EmailService } from './deliver';
import { signupMail } from './signupMail';
import type { MailClaim } from './store';

const sendVerificationEmail = vi.fn(async (_mail: { to: string; verificationUrl: string }) => undefined);
const sendSignupAttemptOnExistingAccount = vi.fn(async (_mail: { to: string; name: string }) => undefined);
const email = { sendVerificationEmail, sendSignupAttemptOnExistingAccount } as unknown as EmailService;
const claimWith = (mail: Record<string, unknown>): MailClaim =>
  ({ id: 'r1', claim: 'c1', purpose: 'signup', addressDigest: 'd', sends: 0, expiresAt: new Date(Date.now() + 3_600_000), payload: { claims: null, link: null, mail } });
const signup = { email: 'new@corp.com', name: 'Admin', companyName: 'Acme', passwordHash: 'hash', createdAt: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accounts.length = 0;
  mocks.attach.mockResolvedValue(true);
  mocks.cooldown.mockResolvedValue(null);
});

async function send(): Promise<string> {
  const plan = await signupMail(claimWith(signup), email);
  if (plan.kind !== 'mail') throw new Error(plan.kind);
  await plan.send();
  return mocks.attach.mock.calls[0]![1] as string;
}

describe('signupMail', () => {
  it('a free address gets the link with exactly the stored token', async () => {
    const token = await send();
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(sendVerificationEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'new@corp.com', name: 'Admin', verificationUrl: expect.stringContaining(`/auth/verify-email?token=${token}`),
    }));
    expect(sendSignupAttemptOnExistingAccount).not.toHaveBeenCalled();
  });

  it('an address with an account gets a notice without the link, and the same row', async () => {
    mocks.accounts.push({ name: 'Real Owner' });
    const token = await send();
    expect(token).toHaveLength(43);
    expect(sendSignupAttemptOnExistingAccount).toHaveBeenCalledWith({ to: 'new@corp.com', name: 'Real Owner' });
    expect(sendVerificationEmail).not.toHaveBeenCalled();
  });

  it('within the cooldown the mail waits, it is not dropped', async () => {
    const until = new Date();
    mocks.cooldown.mockResolvedValue(until);
    expect(await signupMail(claimWith(signup), email)).toEqual({ kind: 'deferred', until });
    expect(mocks.attach).not.toHaveBeenCalled();
  });

  it('ends a request that holds no sign-up, and mails nothing for one that was taken over', async () => {
    expect(await signupMail(claimWith({}), email)).toEqual({ kind: 'ended' });
    mocks.attach.mockResolvedValue(false);
    await expect(signupMail(claimWith(signup), email)).rejects.toThrow('taken over');
  });
});

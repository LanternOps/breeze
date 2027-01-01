import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ attach: vi.fn(), validate: vi.fn(), sender: [] as Array<Record<string, unknown>> }));
vi.mock('../db', () => ({
  db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => mocks.sender }) }) }) }) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({ organizations: {}, partners: {} }));
vi.mock('../routes/portal/capabilityTokens', () => ({
  portalResetClaims: ({ portalUserId, orgId, email, authEpoch }: Record<string, unknown>) => ({ v: 2, purpose: 'reset', portalUserId, orgId, email, authEpoch }),
  validatePortalCapability: mocks.validate,
}));
vi.mock('../routes/portal/helpers', () => ({ buildPortalUrl: (p: string) => `https://portal.example.com/portal${p}` }));
vi.mock('./mailLinks/store', () => ({ attachToken: mocks.attach }));

import type { EmailService } from './mailLinks/deliver';
import type { MailClaim } from './mailLinks/store';
import { RESET_TTL_SECONDS } from '../routes/portal/schemas';
import { noPortalPasswordReset, portalPasswordResetMail, type PortalPasswordResetRequest } from './portalPasswordResetMail';

const ORG = 'f1b0c8a6-45d1-4f84-8b8b-0ad0ce620001';
const request: PortalPasswordResetRequest = { send: 1, email: 'Pat@example.com', portalUserId: 'pu-1', orgId: ORG, authEpoch: 3, orgPage: ORG };
const claim = (mail: PortalPasswordResetRequest): MailClaim =>
  ({ id: 'r1', claim: 'c1', purpose: 'portal_password_reset', addressDigest: 'd', sends: 0, expiresAt: new Date(Date.now() + 3_600_000), payload: { claims: null, link: null, mail: { ...mail } } });
const sendPasswordReset = vi.fn(async (_mail: { resetUrl: string }) => undefined);
const email = { sendPasswordReset } as unknown as EmailService;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attach.mockResolvedValue(true);
  mocks.validate.mockResolvedValue({ ok: true });
  mocks.sender = [{ orgName: 'Acme Co', partnerId: 'p-1', partnerName: 'CloudWise' }];
});

describe('portalPasswordResetMail', () => {
  it('mails the stored token from the partner that owns the login’s organization', async () => {
    const plan = await portalPasswordResetMail(claim(request), email);
    if (plan.kind !== 'mail') throw new Error(plan.kind);
    await plan.send();
    const [, token, claims] = mocks.attach.mock.calls[0]!;
    expect(claims).toMatchObject({ portalUserId: 'pu-1', orgId: ORG, authEpoch: 3 });
    expect(sendPasswordReset).toHaveBeenCalledWith({
      to: 'Pat@example.com',
      resetUrl: `https://portal.example.com/portal/reset-password?token=${encodeURIComponent(token)}&orgId=${ORG}`,
      purpose: 'portal.password_reset',
      // #12249: anyone can request a reset for any address, so the external bucket.
      trigger: 'external',
      partnerId: 'p-1',
      partnerName: 'CloudWise',
      // What the customer knows, and how long the link works.
      orgName: 'Acme Co',
      expiresInMinutes: RESET_TTL_SECONDS / 60,
    });
  });

  it('names no organization in the link when the visitor’s page named none', async () => {
    const plan = await portalPasswordResetMail(claim({ ...request, orgPage: '' }), email);
    if (plan.kind !== 'mail') throw new Error(plan.kind);
    await plan.send();
    expect(sendPasswordReset.mock.calls[0]![0].resetUrl).not.toContain('orgId');
  });

  it('mails nobody for an address without a login, and stores a link of the same form', async () => {
    const none = noPortalPasswordReset('nobody@example.com', '');
    expect(Object.keys(none)).toEqual(Object.keys(request));
    expect(await portalPasswordResetMail(claim(none), email)).toEqual({ kind: 'silent' });
    expect(mocks.validate).not.toHaveBeenCalled();
    expect(mocks.attach).toHaveBeenCalledTimes(1);
  });

  it('mails nobody when the login changed since the request, and nothing when the request was taken over', async () => {
    mocks.validate.mockResolvedValue({ ok: false, reason: 'invalid' });
    expect(await portalPasswordResetMail(claim(request), email)).toEqual({ kind: 'silent' });
    mocks.attach.mockResolvedValue(false);
    await expect(portalPasswordResetMail(claim(request), email)).rejects.toThrow('taken over');
    expect(sendPasswordReset).not.toHaveBeenCalled();
  });
});

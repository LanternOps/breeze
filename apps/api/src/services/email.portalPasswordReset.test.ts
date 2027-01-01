import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { EmailService, type PasswordResetEmailParams } from './email';

type PortalReset = Extract<PasswordResetEmailParams, { purpose: 'portal.password_reset' }>;

const base: PortalReset = {
  to: 'person@example.com',
  resetUrl: 'https://portal.example.com/reset-password?token=abc&orgId=1',
  purpose: 'portal.password_reset',
  trigger: 'external',
  orgName: 'Acme Co',
  partnerId: '11111111-1111-1111-1111-111111111111',
  partnerName: 'Acme MSP',
  expiresInMinutes: 60,
};

async function mail(params: PasswordResetEmailParams) {
  vi.stubEnv('EMAIL_PROVIDER', 'resend');
  vi.stubEnv('RESEND_API_KEY', 'rk_test');
  vi.stubEnv('EMAIL_FROM', 'no-reply@example.com');
  const svc = new EmailService();
  const spy = vi.spyOn(svc, 'sendEmail').mockResolvedValue(undefined);
  await svc.sendPasswordReset(params);
  const { subject, html, text } = spy.mock.calls[0]![0];
  return { subject, html, text: text! };
}

afterEach(() => vi.unstubAllEnvs());

describe('the password mail of the portal', () => {
  it('names the portal, the company and how long the link works', async () => {
    const m = await mail(base);
    expect(m.subject).toBe("Reset your password for Acme Co's portal");
    expect(m.text).toBe([
      "Someone, hopefully you, asked for a new password for Acme Co's customer portal, provided by Acme MSP. Choose a new password within 1 hour:",
      `Choose a new password: ${base.resetUrl}`,
      "If the link has expired, ask for a new one on the portal's sign-in page.",
      "If you didn't ask for this, ignore this email. Your password stays as it is.",
    ].join('\n'));
    expect(m.html).toContain('Acme Co&#39;s customer portal, provided by Acme MSP');
    expect(m.html).toContain('within 1 hour');
    expect(m.html).toContain('token=abc&amp;orgId=1');
  });

  it('never speaks of Breeze, or of a support address the customer does not know', async () => {
    vi.stubEnv('EMAIL_SUPPORT_ADDRESS', 'operator@example.com');
    for (const params of [base, { ...base, orgName: null, partnerName: null }, { ...base, orgName: ' ', partnerName: ' ' }]) {
      const m = await mail(params);
      for (const part of [m.subject, m.html, m.text]) {
        expect(part).not.toMatch(/breeze/i);
        expect(part).not.toContain('operator@example.com');
      }
    }
  });

  it('reads well when a name is missing', async () => {
    const m = await mail({ ...base, orgName: null, partnerName: null });
    expect(m.subject).toBe('Reset your password for your customer portal');
    expect(m.text).toContain('asked for a new password for your customer portal. Choose');
  });

  it.each([[30, '30 minutes'], [60, '1 hour'], [120, '2 hours']])('%i minutes reads as %s', async (expiresInMinutes, words) => {
    expect((await mail({ ...base, expiresInMinutes })).text).toContain(`within ${words}:`);
  });

  it('escapes names and keeps the subject on one line', async () => {
    const m = await mail({ ...base, orgName: '<b>Acme</b>\r\nBcc: x', partnerName: '<i>MSP</i>' });
    expect(m.html).not.toContain('<b>Acme');
    expect(m.html).not.toContain('<i>MSP');
    expect(m.subject).not.toMatch(/[\r\n]/);
  });

  it('leaves the mail of a staff account as it was', async () => {
    const m = await mail({ to: 'admin@example.com', resetUrl: 'https://app.example.com/r', purpose: 'auth.password_reset' });
    expect(m.subject).toBe('Reset your Breeze password');
    expect(m.text).toContain('A password reset was requested for your Breeze account.');
  });
});

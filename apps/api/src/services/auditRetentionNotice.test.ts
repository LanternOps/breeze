import { describe, it, expect, vi, beforeEach } from 'vitest';

const { orgRows, sendEmailMock, emailServiceRef, listAdminsMock, captureMock } = vi.hoisted(() => ({
  orgRows: { current: [] as Array<{ name: string; partnerId: string }> },
  sendEmailMock: vi.fn(),
  emailServiceRef: { current: null as null | { sendEmail: (...args: unknown[]) => unknown } },
  listAdminsMock: vi.fn(),
  captureMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(orgRows.current)) })),
      })),
    })),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('./email', () => ({ getEmailService: () => emailServiceRef.current }));
vi.mock('./partnerAdminRecipients', () => ({
  listActivePartnerAdmins: (...args: unknown[]) => listAdminsMock(...args),
}));
vi.mock('./sentry', () => ({ captureException: (...args: unknown[]) => captureMock(...args) }));

import { notifyAuditRetentionReduction } from './auditRetentionNotice';

const ORG_ID = '7c0a1f7e-4444-4666-9777-888899990000';
const EFFECTIVE_AT = new Date('2027-03-01T00:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  orgRows.current = [{ name: 'Acme Dental', partnerId: 'partner-1' }];
  emailServiceRef.current = { sendEmail: sendEmailMock };
  sendEmailMock.mockResolvedValue(undefined);
  listAdminsMock.mockResolvedValue([
    { id: 'u1', email: 'admin1@msp.example', name: 'A' },
    { id: 'u2', email: 'admin2@msp.example', name: 'B' },
  ]);
});

describe('notifyAuditRetentionReduction', () => {
  it('emails the partner admins when a reduction is scheduled', async () => {
    await notifyAuditRetentionReduction({
      stage: 'scheduled',
      orgId: ORG_ID,
      previousRetentionDays: 365,
      retentionDays: 1,
      effectiveAt: EFFECTIVE_AT,
      requestedByEmail: 'tess@msp.example',
    });

    expect(listAdminsMock).toHaveBeenCalledWith('partner-1');
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const message = sendEmailMock.mock.calls[0]![0] as { to: string[]; subject: string; text: string; html: string };
    expect(message.to).toEqual(['admin1@msp.example', 'admin2@msp.example']);
    expect(message.subject).toContain('Acme Dental');
    expect(message.text).toContain('365');
    expect(message.text).toContain('1 day');
    expect(message.text).toContain('2027-03-01');
    expect(message.text).toContain('tess@msp.example');
  });

  it('emails the partner admins when a reduction takes effect', async () => {
    await notifyAuditRetentionReduction({
      stage: 'enforced',
      orgId: ORG_ID,
      previousRetentionDays: 365,
      retentionDays: 30,
      effectiveAt: EFFECTIVE_AT,
    });

    const message = sendEmailMock.mock.calls[0]![0] as { subject: string; text: string };
    expect(message.subject).toContain('Acme Dental');
    expect(message.text).toContain('30 days');
    expect(message.text).toContain('now in effect');
  });

  it('escapes the organization name in the HTML body', async () => {
    orgRows.current = [{ name: '<b>Acme</b>', partnerId: 'partner-1' }];
    await notifyAuditRetentionReduction({
      stage: 'scheduled', orgId: ORG_ID, previousRetentionDays: 365, retentionDays: 1, effectiveAt: EFFECTIVE_AT,
    });
    const message = sendEmailMock.mock.calls[0]![0] as { html: string };
    expect(message.html).not.toContain('<b>Acme</b>');
    expect(message.html).toContain('&lt;b&gt;Acme&lt;/b&gt;');
  });

  it('skips quietly when no email service is configured', async () => {
    emailServiceRef.current = null;
    await notifyAuditRetentionReduction({
      stage: 'scheduled', orgId: ORG_ID, previousRetentionDays: 365, retentionDays: 1, effectiveAt: EFFECTIVE_AT,
    });
    expect(listAdminsMock).not.toHaveBeenCalled();
  });

  it('skips when the partner has no active admins', async () => {
    listAdminsMock.mockResolvedValue([]);
    await notifyAuditRetentionReduction({
      stage: 'scheduled', orgId: ORG_ID, previousRetentionDays: 365, retentionDays: 1, effectiveAt: EFFECTIVE_AT,
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('never throws when the send fails, and reports the failure', async () => {
    sendEmailMock.mockRejectedValue(new Error('smtp down'));
    await expect(notifyAuditRetentionReduction({
      stage: 'enforced', orgId: ORG_ID, previousRetentionDays: 365, retentionDays: 1, effectiveAt: EFFECTIVE_AT,
    })).resolves.toBeUndefined();
    expect(captureMock).toHaveBeenCalled();
  });
});

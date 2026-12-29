import { describe, it, expect, vi, beforeEach } from 'vitest';

// Queued select-chain db mock (invoiceResend.test.ts pattern).
const { dbResults } = vi.hoisted(() => ({ dbResults: [] as Array<unknown[] | Error> }));
vi.mock('../db', () => {
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'from', 'where', 'limit']) chain[m] = vi.fn(() => chain);
    // A queued Error rejects that one query (the draft-count isolation test).
    (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const next = dbResults.shift() ?? [];
      return next instanceof Error ? Promise.reject(next).then(resolve, reject) : Promise.resolve(next).then(resolve, reject);
    };
    return chain;
  };
  return {
    db: makeChain(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbTransaction: (fn: () => unknown) => fn(),
    withDbTransactionIfHeld: (fn: () => unknown) => fn(),
  };
});

const { sendEmailMock, getEmailServiceMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  getEmailServiceMock: vi.fn(),
}));
vi.mock('./email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./email')>();
  return { ...actual, getEmailService: getEmailServiceMock };
});

const { emitQuoteEventMock } = vi.hoisted(() => ({ emitQuoteEventMock: vi.fn() }));
vi.mock('./quoteEvents', () => ({ emitQuoteEvent: emitQuoteEventMock }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

// The creator's access is resolved by the shared permission resolver; the
// org/site/permission predicates stay real.
const { getUserPermissionsMock } = vi.hoisted(() => ({ getUserPermissionsMock: vi.fn() }));
vi.mock('./permissions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./permissions')>(),
  getUserPermissions: getUserPermissionsMock,
}));

import { notifyQuoteOutcome } from './quoteOutcomeNotify';
import { buildQuoteOutcomeTemplate } from './email';

const QUOTE_ID = '11111111-1111-1111-1111-111111111111';

const quoteRow = (overrides: Record<string, unknown> = {}) => ({
  quoteNumber: 'Q-2026-0042', orgId: 'org-1', partnerId: 'p1',
  siteId: null,
  createdBy: 'u1', declineReason: 'Too expensive for this year.\nMaybe Q1.',
  convertedInvoiceId: null,
  ...overrides,
});
const creator = (overrides: Record<string, unknown> = {}) => ({ email: 'tech@lantern.test', status: 'active', ...overrides });
// A partner staff member who can see every org of partner p1 and read quotes.
const partnerStaff = (overrides: Record<string, unknown> = {}) => ({
  permissions: [{ resource: 'quotes', action: 'read' }],
  partnerId: 'p1', orgId: null, roleId: 'role-1', scope: 'partner', orgAccess: 'all',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbResults.length = 0;
  getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
  sendEmailMock.mockResolvedValue(undefined);
  getUserPermissionsMock.mockResolvedValue(partnerStaff());
});

describe('notifyQuoteOutcome recipient access', () => {
  const run = async (creatorRow: Record<string, unknown>, quote: Record<string, unknown> = {}) => {
    dbResults.push([quoteRow(quote)]);
    dbResults.push([creatorRow]);
    dbResults.push([{ billingEmail: 'billing@lantern.test' }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    return sendEmailMock.mock.calls[0]?.[0]?.to;
  };

  it('mails a creator who is active and can still see the quote', async () => {
    expect(await run(creator())).toBe('tech@lantern.test');
    expect(getUserPermissionsMock).toHaveBeenCalledWith('u1', { partnerId: 'p1' }, { bypassCache: true });
  });

  it('mails the partner billing inbox instead of a disabled creator', async () => {
    expect(await run(creator({ status: 'disabled' }))).toBe('billing@lantern.test');
  });

  it('mails the partner billing inbox instead of a creator still invited', async () => {
    expect(await run(creator({ status: 'invited' }))).toBe('billing@lantern.test');
  });

  it('mails the partner billing inbox when the creator no longer belongs to the partner', async () => {
    getUserPermissionsMock.mockResolvedValue(null);
    expect(await run(creator())).toBe('billing@lantern.test');
  });

  it('mails the partner billing inbox when the creator lost access to the quote organization', async () => {
    getUserPermissionsMock.mockResolvedValue(partnerStaff({ orgAccess: 'selected', allowedOrgIds: ['org-2'] }));
    expect(await run(creator())).toBe('billing@lantern.test');
  });

  it('mails a creator whose selected organizations include the quote organization', async () => {
    getUserPermissionsMock.mockResolvedValue(partnerStaff({ orgAccess: 'selected', allowedOrgIds: ['org-1'] }));
    expect(await run(creator())).toBe('tech@lantern.test');
  });

  it('mails the partner billing inbox when the creator can no longer read quotes', async () => {
    getUserPermissionsMock.mockResolvedValue(partnerStaff({ permissions: [{ resource: 'invoices', action: 'read' }] }));
    expect(await run(creator())).toBe('billing@lantern.test');
  });

  it('mails the partner billing inbox when the creator is now an organization user', async () => {
    getUserPermissionsMock.mockResolvedValue(partnerStaff({ scope: 'organization', orgId: 'org-1', partnerId: null }));
    expect(await run(creator())).toBe('billing@lantern.test');
  });
});

describe('notifyQuoteOutcome', () => {
  it('emails the quote creator with the verbatim decline reason and emits quote.declined', async () => {
    dbResults.push([quoteRow()]);                       // quote
    dbResults.push([creator()]);                        // creator
    dbResults.push([{ billingEmail: 'billing@lantern.test' }]); // partner (fallback, unused)
    dbResults.push([{ name: 'Acme Corp' }]);            // org
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    expect(emitQuoteEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'quote.declined', quoteId: QUOTE_ID }));
    const envelope = sendEmailMock.mock.calls[0]![0];
    expect(envelope.to).toBe('tech@lantern.test');
    expect(envelope.subject).toBe('Quote Q-2026-0042 declined — Acme Corp');
    expect(envelope.text).toContain('Too expensive for this year.');
    // HTML: escaped + newline preserved as <br>.
    expect(envelope.html).toContain('Too expensive for this year.<br>Maybe Q1.');
  });

  it('falls back to the partner billing email when the creator is unresolvable', async () => {
    dbResults.push([quoteRow({ createdBy: null })]);
    dbResults.push([{ billingEmail: 'billing@lantern.test' }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    expect(sendEmailMock.mock.calls[0]![0].to).toBe('billing@lantern.test');
  });

  it('accepted outcome names the signer and the issued invoice', async () => {
    dbResults.push([quoteRow({ declineReason: null, convertedInvoiceId: 'inv-1' })]);
    dbResults.push([creator()]);
    dbResults.push([{ billingEmail: null }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    dbResults.push([{ invoiceNumber: 'INV-2026-0099' }]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'accepted', source: 'customer', signerName: 'Pat Prospect' });
    expect(emitQuoteEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'quote.accepted' }));
    const envelope = sendEmailMock.mock.calls[0]![0];
    expect(envelope.subject).toBe('Quote Q-2026-0042 accepted — Acme Corp');
    expect(envelope.text).toContain('Pat Prospect at Acme Corp has accepted');
    expect(envelope.text).toContain('INV-2026-0099');
  });

  it('#10361: accepted outcome says how many draft contracts are waiting to be activated', async () => {
    dbResults.push([quoteRow({ declineReason: null, convertedInvoiceId: null })]);
    dbResults.push([creator()]);
    dbResults.push([{ billingEmail: null }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    dbResults.push([{ id: 'c-monthly' }, { id: 'c-annual' }]); // draft contracts from this quote
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'accepted', source: 'customer', signerName: 'Pat Prospect' });
    const envelope = sendEmailMock.mock.calls[0]![0];
    expect(envelope.text).toContain('2 recurring contracts were created as drafts');
    expect(envelope.html).toContain('2 recurring contracts were created as drafts');
  });

  it('#10361: a failed draft-contract count never costs the accept email — the line is just omitted', async () => {
    dbResults.push([quoteRow({ declineReason: null, convertedInvoiceId: null })]);
    dbResults.push([creator()]);
    dbResults.push([{ billingEmail: null }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    dbResults.push(new Error('lock timeout')); // the draft-contract count
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'accepted', source: 'customer', signerName: 'Pat Prospect' });
    expect(sendEmailMock).toHaveBeenCalledOnce();
    const envelope = sendEmailMock.mock.calls[0]![0];
    expect(envelope.text).toContain('Pat Prospect at Acme Corp has accepted');
    expect(envelope.text).not.toContain('recurring contract');
    expect(errSpy).toHaveBeenCalledWith('[quoteOutcomeNotify] draft-contract count failed', expect.objectContaining({ quoteId: QUOTE_ID }), 'lock timeout');
    errSpy.mockRestore();
  });

  it('#10361: a declined outcome never runs the draft-contract query', async () => {
    dbResults.push([quoteRow()]);
    dbResults.push([creator()]);
    dbResults.push([{ billingEmail: null }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    dbResults.push(new Error('must not be consumed'));
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    expect(sendEmailMock).toHaveBeenCalledOnce();
    expect(dbResults).toHaveLength(1); // the sentinel is still queued
  });

  it('skips quietly when no recipient can be resolved (still emits the event)', async () => {
    dbResults.push([quoteRow({ createdBy: null })]);
    dbResults.push([{ billingEmail: null }]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    expect(emitQuoteEventMock).toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('never throws — a transport failure is swallowed', async () => {
    dbResults.push([quoteRow()]);
    dbResults.push([creator()]);
    dbResults.push([{ billingEmail: null }]);
    dbResults.push([{ name: 'Acme Corp' }]);
    sendEmailMock.mockRejectedValue(new Error('smtp down'));
    await expect(notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' })).resolves.toBeUndefined();
  });


  it("an MSP-side decline emits the event but sends NO email (never misattributed to the customer)", async () => {
    dbResults.push([quoteRow()]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'msp' });
    expect(emitQuoteEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'quote.declined' }));
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('no-ops on a vanished quote', async () => {
    dbResults.push([]);
    await notifyQuoteOutcome({ quoteId: QUOTE_ID, outcome: 'declined', source: 'customer' });
    expect(emitQuoteEventMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe('buildQuoteOutcomeTemplate', () => {
  it('escapes HTML in the customer note', () => {
    const t = buildQuoteOutcomeTemplate({
      outcome: 'declined', quoteNumber: 'Q-1', orgName: 'Acme',
      declineReason: '<script>alert(1)</script>',
    });
    expect(t.html).not.toContain('<script>');
    expect(t.html).toContain('&lt;script&gt;');
  });

  it('#10361: names pending draft contracts on an accept, singular and plural, and nothing when there are none', () => {
    const one = buildQuoteOutcomeTemplate({ outcome: 'accepted', quoteNumber: 'Q-1', orgName: 'Acme', draftContractCount: 1 });
    expect(one.text).toContain('1 recurring contract was created as a draft. Review and activate it to start billing.');
    const two = buildQuoteOutcomeTemplate({ outcome: 'accepted', quoteNumber: 'Q-1', orgName: 'Acme', draftContractCount: 2 });
    expect(two.text).toContain('2 recurring contracts were created as drafts. Review and activate them to start billing.');
    const none = buildQuoteOutcomeTemplate({ outcome: 'accepted', quoteNumber: 'Q-1', orgName: 'Acme', draftContractCount: 0 });
    expect(none.text).not.toContain('recurring contract');
    const declined = buildQuoteOutcomeTemplate({ outcome: 'declined', quoteNumber: 'Q-1', orgName: 'Acme', draftContractCount: 2 });
    expect(declined.text).not.toContain('recurring contract');
  });

  it('omits the quote button when no app base url is configured', () => {
    const t = buildQuoteOutcomeTemplate({ outcome: 'accepted', quoteNumber: 'Q-1', orgName: 'Acme', quoteUrl: null });
    expect(t.text).not.toContain('View quote');
  });
});

import type { AccountingFoundInvoice, AccountingPushQuestionFacts } from '@breeze/shared';
import { describe, expect, it } from 'vitest';
import { invoicePushMessages as m } from './accountingInvoicePushMessages';

describe('invoice push operator messages', () => {
  // Every string below is copied verbatim from accountingInvoicePush.ts on main
  // before Xero W04. QuickBooks operators must see byte-identical text.
  it.each<[string, string, string]>([
    ['notPushable', m.notPushable('QuickBooks'), 'Invoice must be issued and not void before it can be pushed to QuickBooks'],
    ['remoteDeleted', m.remoteDeleted('QuickBooks'), 'QuickBooks reports this invoice as deleted — pushing again would create a duplicate. Resolve it in QuickBooks, or unlink and re-map the invoice, before pushing again.'],
    ['customerNotMapped', m.customerNotMapped('QuickBooks'), 'This organization is not mapped to a QuickBooks customer yet — confirm or create a mapping first'],
    ['customerCurrencyMismatch', m.customerCurrencyMismatch('QuickBooks', 'CAD', 'USD'), "The QuickBooks customer for this organization is stamped in CAD, which does not match this invoice's USD currency"],
    ['customerSyncNoRemoteId', m.customerSyncNoRemoteId('QuickBooks'), 'QuickBooks customer sync did not return a remote id'],
    ['concurrentSync', m.concurrentSync('QuickBooks'), 'A concurrent QuickBooks sync for this invoice is already in progress; retry shortly'],
    ['persistNoRow', m.persistNoRow('QuickBooks', 'map-1'), 'persistInvoiceRemoteRef matched no accounting_entity_mappings row (id=map-1); refusing to lose the QuickBooks sync result'],
    ['recordFailed', m.recordFailed('QuickBooks', 'qb-9'), 'QuickBooks accepted the invoice sync (remote id qb-9) but Breeze failed to record it — do not retry; contact support to reconcile'],
    ['voidPushInFlight', m.voidPushInFlight('QuickBooks'), 'A QuickBooks push for this invoice is still in flight; the void will be retried once it completes'],
  ])('%s is byte-identical for QuickBooks', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it('labels every message by the provider it is given', () => {
    expect(m.customerNotMapped('Xero')).toBe('This organization is not mapped to a Xero customer yet — confirm or create a mapping first');
    expect(m.remoteDeleted('Xero')).not.toMatch(/QuickBooks/);
    expect(m.notPushable('Xero')).toBe('Invoice must be issued and not void before it can be pushed to Xero');
  });

  // #15344: the texts for a person who has to decide.
  const found = (over: Partial<AccountingFoundInvoice> = {}): AccountingFoundInvoice =>
    ({ remoteId: '310', number: '1043', total: '107.01', currency: 'USD', date: '2026-12-27', role: 'candidate', canLink: true, ...over });
  const stranger = found({ remoteId: '7', number: 'INV-1', total: '9.00', role: 'other_customer', canLink: false });
  const q = (kind: AccountingPushQuestionFacts['kind'], ...list: AccountingFoundInvoice[]): AccountingPushQuestionFacts =>
    ({ kind, number: 'INV-1', canCreate: kind !== 'differs' && kind !== 'several', found: list });

  it('every question says what was found and that nothing was sent', () => {
    for (const facts of [q('differs', found()), q('several', found(), found({ remoteId: '311' })), q('taken', stranger), q('other_number', found()), q('absent')]) {
      expect(m.question('QuickBooks', facts)).toMatch(/Nothing was sent\. Open the invoice in Breeze to choose what to do\.$/);
    }
    expect(m.question('QuickBooks', q('differs', found({ number: 'INV-1' })))).toContain('(INV-1, 107.01 USD, 2026-12-27)');
  });

  it('a number of another customer is named as that, without the figures of their invoice', () => {
    expect(m.question('QuickBooks', q('taken', stranger))).toContain(
      'Invoice INV-1 in QuickBooks belongs to another customer. This invoice may be there under another number.',
    );
    expect(m.question('QuickBooks', q('taken', stranger, found()))).toContain('under another number (1043, 107.01 USD, 2026-12-27).');
    expect(m.question('QuickBooks', q('taken', { ...stranger, role: 'other_invoice' }))).toContain('Invoice INV-1 in QuickBooks is another invoice.');
  });

  it('a void never asks anybody to void the invoice of another customer', () => {
    const text = m.voidUnclear('QuickBooks', q('taken', stranger, found()));
    expect(text).toBe('Breeze did not void anything in QuickBooks. Invoice INV-1 in QuickBooks belongs to another customer. '
      + 'This invoice may be there under another number (1043, 107.01 USD, 2026-12-27). If it is this invoice, void it there.');
    expect(m.voidUnclear('Xero', q('several', found(), found()))).toContain('If one of them is this invoice, void it there.');
  });

  it('names the remedy for each Xero W04 refusal', () => {
    expect(m.remoteMissing('Xero')).toBe(
      'The Xero invoice for this invoice no longer exists or was voided there — pushing again cannot restore it. Check the invoice in Xero; to send it again, void and re-issue it in Breeze.',
    );
    expect(m.remoteAmbiguous('Xero')).toBe(
      'Xero holds more than one invoice for this Breeze invoice — void or delete the extra one in Xero, then push again',
    );
    expect(m.remoteLocked('Xero')).toBe(
      'Xero will not update this invoice because a payment or credit is applied to it there, and its amounts differ from Breeze — remove or unapply it in Xero, then push again',
    );
  });
});

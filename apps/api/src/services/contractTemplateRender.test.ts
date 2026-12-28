import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mirrors commandQueue.test.ts's mocking idiom: a passthrough default so most
// tests don't have to know the wrapper exists, with individual tests
// asserting on the vi.fn() call record where the wrapper usage itself is the
// thing under test (green-local/red-CI trap: an unmocked '../db' import here
// would pull in the real pg pool and either hang or throw on connect).
vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  loadContractBlockRenderData,
  loadContractBlockAuthoring,
  resolveAutoVariables,
  resolveQuoteAutoVariables,
  resolveQuoteEditorAutoVariables,
  renderContextFromQuote,
  renderContextFromRequest,
  substituteVariables,
  findUnresolvedVariables,
  renderContractBlocksForClient,
  loadContractPdfInputs,
  loadTemplateVersionRenderData,
  type ContractBlockRenderData,
  type QuoteRow,
} from './contractTemplateRender';

function selectReturning(rows: unknown[], onResolve?: () => void) {
  return {
    from: () => ({
      where: () => {
        onResolve?.();
        return Promise.resolve(rows);
      },
    }),
  };
}

// Variant whose `.where(...)` chains into `.orderBy(...)` — the latest-published
// query in loadContractBlockAuthoring orders desc by versionNumber.
function selectOrdered(rows: unknown[]) {
  return { from: () => ({ where: () => ({ orderBy: () => Promise.resolve(rows) }) }) };
}

// Full quotes row fixture — resolveQuoteAutoVariables takes the whole row (see
// contractTemplateRender.ts's QuoteRow comment), so every column needs a value.
function fixtureQuote(overrides: Partial<QuoteRow> = {}): QuoteRow {
  const base: QuoteRow = {
    id: 'quote-1',
    partnerId: 'partner-1',
    orgId: 'org-1',
    siteId: null,
    quoteNumber: 'Q-1001',
    title: 'Managed Services Proposal',
    status: 'draft',
    currencyCode: 'USD',
    issueDate: '2026-07-01',
    expiryDate: '2026-08-01',
    acceptedAt: null,
    declinedAt: null,
    convertedAt: null,
    publicTokenVersion: 0,
    publicResponseJti: null,
    publicResponseConsumedAt: null,
    publicResponseOutcome: null,
    publicLinkRevokedAt: null,
    revisionOfQuoteId: null,
    revisionNumber: 1,
    acceptTokenJti: null,
    acceptTokenIssuedAt: null,
    acceptTokenExpiresAt: null,
    acceptTokenKid: null,
    subtotal: '810.00',
    taxRate: null,
    taxTotal: '0.00',
    total: '810.00',
    oneTimeTotal: '810.00',
    monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00',
    depositType: 'none',
    depositPercent: null,
    depositAmount: null,
    billToName: 'Acme Co',
    billToAddress: { line1: '1 Main St', line2: null, city: 'Springfield', region: 'IL', postalCode: '62701', country: 'USA' },
    billToTaxId: null,
    introNotes: null,
    terms: null,
    sellerSnapshot: { name: 'Breeze MSP', address: null, phone: null, email: null, website: null },
    coverPage: null,
    termsAndConditions: null,
    presentationSnapshot: null,
    documentLocale: null,
    declineReason: null,
    convertedInvoiceId: null,
    pdfDocumentRef: null,
    pdfSha256: null,
    sentAt: null,
    sendScheduledAt: null,
    sendJobId: null,
    sendEmailReason: null, sendEmailPendingSince: null,
    firstViewedAt: null,
    viewedAt: null,
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
  };
  return { ...base, ...overrides };
}

describe('substituteVariables', () => {
  it('HTML-escapes substituted values', () => {
    const { html, missing } = substituteVariables('<p>{{client.name}}</p>', {
      'client.name': '<b>Acme & Co</b>',
    });
    expect(html).toBe('<p>&lt;b&gt;Acme &amp; Co&lt;/b&gt;</p>');
    expect(missing).toEqual([]);
  });

  it('reports a missing manual variable and leaves its token in place', () => {
    const { html, missing } = substituteVariables('<p>Term: {{governing_state}}</p>', {});
    expect(html).toBe('<p>Term: {{governing_state}}</p>');
    expect(missing).toEqual(['governing_state']);
  });

  it('resolves known tokens while reporting unknown ones, in one pass', () => {
    const { html, missing } = substituteVariables('{{client.name}} / {{initial_term}}', {
      'client.name': 'Acme',
    });
    expect(html).toBe('Acme / {{initial_term}}');
    expect(missing).toEqual(['initial_term']);
  });

  it('does not double-report the same missing token repeated twice', () => {
    const { missing } = substituteVariables('{{x}} and {{x}} again', {});
    expect(missing).toEqual(['x']);
  });
});

describe('resolveAutoVariables', () => {
  it('formats money via the shared formatMoney helper (USD, unstamped, no caller locale → en)', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote());
    expect(values['totals.one_time']).toBe('$810.00');
    expect(values['totals.monthly']).toBe('$0.00');
    expect(values['totals.annual']).toBe('$0.00');
    expect(values['totals.total']).toBe('$810.00');
  });

  it('an explicit renderLocale (persisted acceptance locale) beats the stamped documentLocale', () => {
    const values = resolveQuoteAutoVariables(
      fixtureQuote({ currencyCode: 'EUR', documentLocale: 'fr-FR', total: '1000.00' }),
      { renderLocale: 'en' },
    );
    expect(values['totals.total']).toBe('€1,000.00');
  });

  it('renders money in the stamped documentLocale (de-DE EUR)', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: 'de-DE' }));
    expect(values['totals.one_time']).toBe('810,00\u00a0€');
    expect(values['totals.total']).toBe('810,00\u00a0€');
  });

  it('pdf: true routes money through the WinAnsi-safe formatter (fr-FR narrow spaces folded, same digits)', () => {
    const html = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: 'fr-FR', total: '1000.00' }));
    const pdf = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: 'fr-FR', total: '1000.00' }), { pdf: true });
    expect(html['totals.total']).toContain('\u202f');
    expect(pdf['totals.total']).not.toContain('\u202f');
    expect(pdf['totals.total']).toBe((html['totals.total'] ?? '').replace(/\u202f/g, '\u00a0'));
  });

  it('falls back to the caller-resolved locale when the quote is unstamped (draft preview)', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: null }), { locale: 'fr-FR' });
    expect(values['totals.one_time']).toBe('810,00\u00a0€');
  });

  it('falls back to en when the quote is unstamped and the caller passes no locale', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: null }), { locale: null });
    expect(values['totals.one_time']).toBe('€810.00');
  });

  it('a stamped documentLocale always wins over the caller locale', () => {
    // 'en' as the caller locale (not 'fr-FR' as first drafted): on Node's ICU
    // de-DE and fr-FR both render EUR as "810,00 €", so a fr override could not
    // prove precedence — en's "€810.00" can.
    const values = resolveQuoteAutoVariables(fixtureQuote({ currencyCode: 'EUR', documentLocale: 'de-DE' }), { locale: 'en' });
    expect(values['totals.one_time']).toBe('810,00\u00a0€');
  });

  it('resolves the non-money auto variables from the quote fixture', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote());
    expect(values['client.name']).toBe('Acme Co');
    expect(values['client.address']).toBe('1 Main St, Springfield, IL, 62701, USA');
    expect(values['seller.name']).toBe('Breeze MSP');
    expect(values['quote.number']).toBe('Q-1001');
    expect(values['quote.title']).toBe('Managed Services Proposal');
  });

  it('defaults dates.effective to today and formats dates.expiry from the quote', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote());
    expect(values['dates.expiry']).toBe('Aug 01, 2026');
    expect(values['dates.effective']).toMatch(/^[A-Z][a-z]{2} \d{2}, \d{4}$/);
  });

  it('honors an explicit effectiveDate override', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote(), { effectiveDate: '2026-09-15' });
    expect(values['dates.effective']).toBe('Sep 15, 2026');
  });

  it('falls back to empty strings for null client/seller fields', () => {
    const values = resolveQuoteAutoVariables(fixtureQuote({ billToName: null, billToAddress: null, sellerSnapshot: null }));
    expect(values['client.name']).toBe('');
    expect(values['client.address']).toBe('');
    expect(values['seller.name']).toBe('');
  });
});

// #9867: the quote editor shows each auto variable's resolved value, not its
// {{token}}. A draft has no frozen bill-to/seller yet, so the editor resolves
// them the way send will freeze them (getQuote's billTo + branding's live seller).
describe('resolveQuoteEditorAutoVariables', () => {
  const billTo = { name: 'Org Name Inc', address: { line1: '9 Elm St', line2: null, city: 'Dover', region: 'DE', postalCode: '19901', country: 'USA' } };
  const seller = { name: 'Live Partner MSP', address: null, phone: null, email: null, website: null };

  it('draft: client and seller come from the resolved bill-to and live seller', () => {
    const values = resolveQuoteEditorAutoVariables(
      fixtureQuote({ status: 'draft', billToName: null, billToAddress: null, sellerSnapshot: null }),
      { billTo, seller, locale: 'en' },
    );
    expect(values['client.name']).toBe('Org Name Inc');
    expect(values['client.address']).toBe('9 Elm St, Dover, DE, 19901, USA');
    expect(values['seller.name']).toBe('Live Partner MSP');
    expect(values['totals.total']).toBe('$810.00');
    expect(values['quote.number']).toBe('Q-1001');
  });

  it('sent: the frozen snapshot wins over any live value', () => {
    const values = resolveQuoteEditorAutoVariables(fixtureQuote({ status: 'sent' }), { billTo, seller, locale: 'en' });
    expect(values['client.name']).toBe('Acme Co');
    expect(values['seller.name']).toBe('Breeze MSP');
  });

  it('accepted: dates.effective is pinned to the accept date, like the display render', () => {
    const values = resolveQuoteEditorAutoVariables(
      fixtureQuote({ status: 'accepted', acceptedAt: new Date('2026-07-20T12:00:00Z') }),
      { billTo: null, seller: null, locale: 'en' },
    );
    expect(values['dates.effective']).toBe('Jul 20, 2026');
  });
});

describe('renderContextFromQuote + resolveAutoVariables(ctx)', () => {
  it('quote context map equals resolveQuoteAutoVariables (back-compat wrapper) key for key', () => {
    const q = fixtureQuote({ currencyCode: 'EUR', documentLocale: 'de-DE' });
    const viaCtx = resolveAutoVariables(renderContextFromQuote(q, { effectiveDate: '2026-09-15' }));
    expect(viaCtx).toEqual(resolveQuoteAutoVariables(q, { effectiveDate: '2026-09-15' }));
    expect(Object.keys(viaCtx)).toHaveLength(11);
  });
  it('renderLocale precedence is unchanged: renderLocale > documentLocale > locale > en', () => {
    const q = fixtureQuote({ currencyCode: 'EUR', documentLocale: 'de-DE' });
    expect(renderContextFromQuote(q, { renderLocale: 'fr-FR', locale: 'en' }).renderLocale).toBe('fr-FR');
    expect(renderContextFromQuote(q, { locale: 'en' }).renderLocale).toBe('de-DE');
    expect(renderContextFromQuote(fixtureQuote({ documentLocale: null }), { locale: 'fr-CA' }).renderLocale).toBe('fr-CA');
    expect(renderContextFromQuote(fixtureQuote({ documentLocale: null })).renderLocale).toBe('en');
  });
  it('reads exactly the quote fields the pre-W1 resolver read (null client/seller → empty, currency → USD)', () => {
    const ctx = renderContextFromQuote(
      fixtureQuote({ billToName: null, billToAddress: null, sellerSnapshot: null, currencyCode: null as unknown as string }),
      { effectiveDate: '2026-09-15' },
    );
    expect(ctx).toMatchObject({ clientName: '', clientAddress: null, sellerName: '', currencyCode: 'USD', effectiveDate: '2026-09-15' });
    expect(ctx.quote).toEqual({
      number: 'Q-1001', title: 'Managed Services Proposal', expiryDate: '2026-08-01',
      totals: { oneTime: '810.00', monthly: '0.00', annual: '0.00', total: '810.00' },
    });
  });
  it('a context without a quote OMITS the quote-only keys (findUnresolvedVariables is key-presence)', () => {
    const map = resolveAutoVariables({
      clientName: 'Acme', clientAddress: null, sellerName: 'MSP', currencyCode: 'USD', renderLocale: 'en', effectiveDate: '2026-10-01',
    });
    expect(Object.keys(map).sort()).toEqual(['client.address', 'client.name', 'dates.effective', 'seller.name']);
    expect(map).not.toHaveProperty('totals.monthly');
    expect(map).not.toHaveProperty('dates.expiry');
    expect(map['dates.effective']).toBe('Oct 01, 2026');
  });
  it('renderContextFromRequest yields a 4-key map with quote-only keys absent (#8865 W1b)', () => {
    const ctx = renderContextFromRequest(
      {
        clientNameSnapshot: 'Acme Co',
        clientAddressSnapshot: { line1: '1 Main St', city: 'Springfield', country: 'US' },
        sellerSnapshot: { name: 'MSP LLC' },
        renderLocale: null, documentLocale: null, effectiveDate: null,
      },
      { effectiveDate: '2026-10-01', currencyCode: 'USD' },
    );
    expect(ctx.quote).toBeUndefined();
    const map = resolveAutoVariables(ctx);
    expect(Object.keys(map).sort()).toEqual(['client.address', 'client.name', 'dates.effective', 'seller.name']);
    for (const k of ['quote.number', 'quote.title', 'totals.one_time', 'totals.monthly', 'totals.annual', 'totals.total', 'dates.expiry']) {
      expect(map).not.toHaveProperty(k);
    }
    expect(map).toEqual({
      'client.name': 'Acme Co',
      'client.address': '1 Main St, Springfield, US',
      'seller.name': 'MSP LLC',
      'dates.effective': 'Oct 01, 2026',
    });
  });
  it('renderContextFromRequest locale precedence: render_locale > document_locale > en', () => {
    const base = { clientNameSnapshot: 'A', clientAddressSnapshot: null, sellerSnapshot: null, effectiveDate: null };
    const opts = { effectiveDate: '2026-10-01', currencyCode: 'EUR' };
    expect(renderContextFromRequest({ ...base, renderLocale: 'fr-FR', documentLocale: 'de-DE' }, opts).renderLocale).toBe('fr-FR');
    expect(renderContextFromRequest({ ...base, renderLocale: null, documentLocale: 'de-DE' }, opts).renderLocale).toBe('de-DE');
    expect(renderContextFromRequest({ ...base, renderLocale: null, documentLocale: null }, opts).renderLocale).toBe('en');
    expect(renderContextFromRequest({ ...base, renderLocale: null, documentLocale: null }, opts).currencyCode).toBe('EUR');
  });
  it('renderContextFromRequest: null snapshots fall back to empty strings; a sender-set effective_date beats the sign date', () => {
    const ctx = renderContextFromRequest(
      { clientNameSnapshot: null, clientAddressSnapshot: null, sellerSnapshot: null, renderLocale: null, documentLocale: null, effectiveDate: '2026-11-15' },
      { effectiveDate: '2026-10-01', currencyCode: 'USD' },
    );
    expect(ctx.clientName).toBe('');
    expect(ctx.sellerName).toBe('');
    expect(ctx.clientAddress).toBeNull();
    expect(resolveAutoVariables(ctx)['dates.effective']).toBe('Nov 15, 2026');
  });
  it('pdf: true routes money through formatMoneyForPdf for a quote context only', () => {
    const q = fixtureQuote({ currencyCode: 'EUR', documentLocale: 'fr-FR', total: '1000.00' });
    const pdf = resolveAutoVariables(renderContextFromQuote(q), { pdf: true });
    expect(pdf['totals.total']).not.toContain('\u202f');
    expect(resolveAutoVariables(renderContextFromQuote(q))['totals.total']).toContain('\u202f');
  });
});

describe('findUnresolvedVariables', () => {
  const data: ContractBlockRenderData = {
    blockId: 'block-1',
    templateId: 'tmpl-1',
    templateVersionId: 'ver-1',
    sourceType: 'authored',
    bodyHtml: '<p>{{client.name}} agrees to {{governing_state}}</p>',
    fileData: null,
    versionSha256: 'sha',
    declaredVariables: [
      { name: 'client.name', kind: 'auto' },
      { name: 'governing_state', kind: 'manual' },
    ],
    templateName: 'MSA',
    versionNumber: 1,
  };

  it('reports only variables missing from their respective (auto/manual) source', () => {
    const unresolved = findUnresolvedVariables(data, {}, { 'client.name': 'Acme' });
    expect(unresolved).toEqual(['governing_state']);
  });

  it('returns empty when every declared variable has a value', () => {
    const unresolved = findUnresolvedVariables(data, { governing_state: 'Texas' }, { 'client.name': 'Acme' });
    expect(unresolved).toEqual([]);
  });

  it('an auto variable missing from autoValues is still reported even if present in variableValues', () => {
    const unresolved = findUnresolvedVariables(data, { 'client.name': 'stray manual entry' }, {});
    // 'client.name' is kind:'auto' so it's looked up in autoValues (empty here) —
    // its presence under the wrong key (variableValues) doesn't resolve it.
    // 'governing_state' is kind:'manual' and also absent from variableValues.
    expect(unresolved).toEqual(['client.name', 'governing_state']);
  });
});

describe('loadContractBlockRenderData', () => {
  beforeEach(() => {
    vi.mocked(withSystemDbAccessContext).mockClear();
    vi.mocked(runOutsideDbContext).mockClear();
    vi.mocked(db.select).mockReset();
  });

  const versionRow = {
    id: 'ver-1',
    templateId: 'tmpl-1',
    orgId: null,
    partnerId: 'partner-1',
    versionNumber: 2,
    status: 'published',
    sourceType: 'authored' as const,
    bodyHtml: '<p>Hello {{client.name}}</p>',
    fileData: null,
    mime: null,
    byteSize: null,
    sha256: 'abc123',
    declaredVariables: [{ name: 'client.name', kind: 'auto' }],
    publishedAt: new Date('2026-07-01T00:00:00Z'),
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
  };
  const templateRow = {
    id: 'tmpl-1',
    orgId: null,
    partnerId: 'partner-1',
    name: 'MSA',
    description: null,
    status: 'active',
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
  };

  const contractBlock = {
    id: 'block-1',
    blockType: 'contract',
    content: { templateId: 'tmpl-1', templateVersionId: 'ver-1', variableValues: {} },
  };

  it('wraps reads in withSystemDbAccessContext (partner-owned template rows are invisible to org-scoped RLS)', async () => {
    const callOrder: string[] = [];
    vi.mocked(runOutsideDbContext).mockImplementationOnce(async (fn: () => unknown) => {
      callOrder.push('enter-outside');
      const result = await fn();
      callOrder.push('exit-outside');
      return result;
    });
    vi.mocked(withSystemDbAccessContext).mockImplementationOnce(async (fn: () => unknown) => {
      callOrder.push('enter-system');
      const result = await fn();
      callOrder.push('exit-system');
      return result;
    });
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([versionRow], () => callOrder.push('versions-select')) as never)
      .mockReturnValueOnce(selectReturning([templateRow], () => callOrder.push('templates-select')) as never);

    const result = await loadContractBlockRenderData([contractBlock]);

    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
    // Both reads must fire between enter-system/exit-system, not before
    // enter-outside — proves the DB calls are actually inside the wrapper,
    // not just that the wrapper was called somewhere unrelated (this exact
    // pattern has gone green-local/red-CI before when the wrapper was
    // mocked as a bare no-op instead of asserted on).
    expect(callOrder).toEqual([
      'enter-outside',
      'enter-system',
      'versions-select',
      'templates-select',
      'exit-system',
      'exit-outside',
    ]);
    expect(result).toHaveLength(1);
  });

  it('returns render data for an authored contract block, re-sanitized and mapped from the version/template rows', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([versionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [data] = await loadContractBlockRenderData([contractBlock]);

    expect(data).toEqual<ContractBlockRenderData>({
      blockId: 'block-1',
      templateId: 'tmpl-1',
      templateVersionId: 'ver-1',
      sourceType: 'authored',
      bodyHtml: '<p>Hello {{client.name}}</p>',
      fileData: null,
      versionSha256: 'abc123',
      declaredVariables: [{ name: 'client.name', kind: 'auto' }],
      templateName: 'MSA',
      versionNumber: 2,
    });
  });

  it('ignores non-contract blocks and short-circuits without touching the db', async () => {
    const result = await loadContractBlockRenderData([
      { id: 'block-2', blockType: 'heading', content: { text: 'Intro', level: 2 } },
    ]);
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('throws when a block references a version that no longer resolves', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([]) as never)
      .mockReturnValueOnce(selectReturning([]) as never);

    await expect(loadContractBlockRenderData([contractBlock])).rejects.toThrow(/missing or mismatched/);
  });

  it('omits an uploaded version fileData by default and returns it only when includeFileData is set', async () => {
    const uploadedVersion = {
      ...versionRow, id: 'ver-1', sourceType: 'uploaded' as const, bodyHtml: null,
      fileData: Buffer.from('%PDF-1.4 stored bytes'),
    };
    const uploadedBlock = { id: 'block-1', blockType: 'contract', content: { templateId: 'tmpl-1', templateVersionId: 'ver-1' } };

    // Default: file_data is left out of the projection, so the result carries null.
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([uploadedVersion]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);
    const [dflt] = await loadContractBlockRenderData([uploadedBlock]);
    expect(dflt!.fileData).toBeNull();

    // includeFileData: true → the stored bytes are returned for merge/stream/snapshot.
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([uploadedVersion]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);
    const [withData] = await loadContractBlockRenderData([uploadedBlock], { includeFileData: true });
    expect(withData!.fileData).toEqual(uploadedVersion.fileData);
  });
});

describe('renderContractBlocksForClient', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const authoredVersionRow = {
    id: 'ver-1',
    templateId: 'tmpl-1',
    orgId: null,
    partnerId: 'partner-1',
    versionNumber: 3,
    status: 'published',
    sourceType: 'authored' as const,
    bodyHtml: '<p>{{client.name}} agrees to {{governing_state}}</p>',
    fileData: null,
    mime: null,
    byteSize: null,
    sha256: 'abc123',
    declaredVariables: [
      { name: 'client.name', kind: 'auto' },
      { name: 'governing_state', kind: 'manual' },
    ],
    publishedAt: new Date('2026-07-01T00:00:00Z'),
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
  };
  const uploadedVersionRow = {
    ...authoredVersionRow,
    id: 'ver-2',
    sourceType: 'uploaded' as const,
    bodyHtml: null,
    fileData: Buffer.from('%PDF-1.4 fake'),
    mime: 'application/pdf',
  };
  const templateRow = {
    id: 'tmpl-1',
    orgId: null,
    partnerId: 'partner-1',
    name: 'MSA',
    description: null,
    status: 'active',
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
  };

  function contractBlockFixture(overrides: Record<string, unknown> = {}) {
    return {
      id: 'block-1',
      blockType: 'contract',
      content: { templateId: 'tmpl-1', templateVersionId: 'ver-1', variableValues: { governing_state: 'Texas' }, ...overrides },
    };
  }

  it('resolves an authored block to renderedHtml containing the substituted client name, with no template ids leaking', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([authoredVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [contractBlockFixture()],
      fixtureQuote({ billToName: 'Acme Co' }),
      (blockId) => `/portal/quotes/quote-1/contract-file/${blockId}`
    );

    const content = block!.content as Record<string, unknown>;
    expect(content.renderedHtml).toContain('Acme Co');
    expect(content.renderedHtml).toContain('Texas');
    expect(content.sourceType).toBe('authored');
    expect(content.fileUrl).toBeNull();
    expect(content.templateName).toBe('MSA');
    expect(content.versionNumber).toBe(3);
    expect(content).not.toHaveProperty('templateId');
    expect(content).not.toHaveProperty('templateVersionId');
    expect(content).not.toHaveProperty('variableValues');
    expect(JSON.stringify(content)).not.toContain('{{');
  });

  it('defensively blanks an unresolved variable at render time instead of leaking a raw {{token}}', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([authoredVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [contractBlockFixture({ variableValues: {} })], // governing_state left unresolved
      fixtureQuote({ billToName: 'Acme Co' }),
      () => '/unused'
    );

    const content = block!.content as Record<string, unknown>;
    expect(content.renderedHtml).toContain('Acme Co');
    expect(content.renderedHtml).not.toContain('{{');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unresolved variable'),
      expect.objectContaining({ missing: ['governing_state'] })
    );
    consoleErrorSpy.mockRestore();
  });

  it('pins {{dates.effective}} to the accept date for an accepted quote (not the viewing date)', async () => {
    const effectiveVersion = {
      ...authoredVersionRow,
      bodyHtml: '<p>Effective {{dates.effective}}</p>',
      declaredVariables: [{ name: 'dates.effective', kind: 'auto' }],
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([effectiveVersion]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [contractBlockFixture({ variableValues: {} })],
      fixtureQuote({ status: 'accepted', acceptedAt: new Date('2026-05-01T12:00:00Z') }),
      () => '/unused',
    );
    const html = (block!.content as Record<string, unknown>).renderedHtml as string;
    expect(html).toContain('May 01, 2026'); // the accept date, not "today"
  });

  it('resolves an uploaded block to a null renderedHtml and a caller-built fileUrl', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([uploadedVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [contractBlockFixture({ templateVersionId: 'ver-2' })],
      fixtureQuote(),
      (blockId) => `/portal/quotes/quote-1/contract-file/${blockId}`
    );

    const content = block!.content as Record<string, unknown>;
    expect(content.sourceType).toBe('uploaded');
    expect(content.renderedHtml).toBeNull();
    expect(content.fileUrl).toBe('/portal/quotes/quote-1/contract-file/block-1');
  });

  it('preserves an optional label when present and omits it when absent', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([authoredVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [contractBlockFixture({ label: 'Master Services Agreement' })],
      fixtureQuote(),
      () => '/unused'
    );
    expect((block!.content as Record<string, unknown>).label).toBe('Master Services Agreement');
  });

  // #9452: a contract block whose stored content does not parse must NEVER be
  // passed through raw to a customer surface (it would leak the authoring
  // fields). It renders as the "unavailable" variant instead: the shared quote
  // builder turns renderedHtml:null on an authored block into `unavailableText`.
  describe.each([
    ['non-object content (bad JSON stored as a string)', '{"templateId": "tmpl-1", oops'],
    ['array content', ['tmpl-1', 'ver-1']],
    ['null content', null],
    ['object missing templateVersionId (shape the parser rejects)', { templateId: 'tmpl-1', variableValues: { secret: 'internal-note' }, label: 'Raw label' }],
    ['object with non-string ids', { templateId: 7, templateVersionId: {}, variableValues: { secret: 'internal-note' } }],
  ])('unparseable contract content: %s', (_name, content) => {
    it('renders the unavailable variant, never the raw content, and warns with quote + block id', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const [block] = await renderContractBlocksForClient(
        [{ id: 'block-bad', blockType: 'contract', content }],
        fixtureQuote(),
        () => '/unused'
      );
      expect(block!.content).toEqual({
        templateName: '',
        versionNumber: 0,
        sourceType: 'authored',
        renderedHtml: null,
        fileUrl: null,
      });
      expect(JSON.stringify(block)).not.toContain('internal-note');
      expect(JSON.stringify(block)).not.toContain('Raw label');
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls[0]);
      expect(logged).toContain('quote-1');
      expect(logged).toContain('block-bad');
      expect(logged).not.toContain('internal-note');
      warn.mockRestore();
    });
  });

  it('still resolves a parseable sibling when another contract block is unparseable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([authoredVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);
    const heading = { id: 'block-h', blockType: 'heading', content: { text: 'Intro', level: 2 } };
    const [bad, good, h] = await renderContractBlocksForClient(
      [{ id: 'block-bad', blockType: 'contract', content: 'garbage' }, contractBlockFixture(), heading],
      fixtureQuote(),
      () => '/unused'
    );
    expect((bad!.content as Record<string, unknown>).renderedHtml).toBeNull();
    expect((good!.content as Record<string, unknown>).templateName).toBe('MSA');
    // Non-contract siblings must pass through untouched (guards the blockType check).
    expect(h).toEqual(heading);
  });

  it('leaves non-contract blocks unchanged and short-circuits without touching the db', async () => {
    const blocks = [{ id: 'block-2', blockType: 'heading', content: { text: 'Intro', level: 2 } }];
    const result = await renderContractBlocksForClient(blocks, fixtureQuote(), () => '/unused');
    expect(result).toEqual(blocks);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('stored-XSS: substituted href re-sanitized at every served/PDF surface', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });

  // A template whose sanitized body embeds a variable INSIDE an href — this is a
  // legal write-time shape (`{{link}}` is a scheme-less relative href, so the
  // write-time sanitizer keeps it). The XSS lands only once a hostile value is
  // substituted in, AFTER write-time sanitization — so the final substituted
  // HTML must be re-sanitized before it reaches any served/PDF surface.
  const hrefVersionRow = {
    id: 'ver-x',
    templateId: 'tmpl-1',
    orgId: null,
    partnerId: 'partner-1',
    versionNumber: 1,
    status: 'published',
    sourceType: 'authored' as const,
    bodyHtml: '<p>See <a href="{{link}}">the portal</a></p>',
    fileData: null,
    mime: null,
    byteSize: null,
    sha256: 'abc123',
    declaredVariables: [{ name: 'link', kind: 'manual' }],
    publishedAt: new Date('2026-07-01T00:00:00Z'),
    createdBy: 'user-1',
    createdAt: new Date('2026-07-01T00:00:00Z'),
  };
  const templateRow = {
    id: 'tmpl-1', orgId: null, partnerId: 'partner-1', name: 'MSA', description: null,
    status: 'active', createdBy: 'user-1', createdAt: new Date('2026-07-01T00:00:00Z'), updatedAt: new Date('2026-07-01T00:00:00Z'),
  };
  const hostileBlock = {
    id: 'block-x',
    blockType: 'contract',
    content: { templateId: 'tmpl-1', templateVersionId: 'ver-x', variableValues: { link: 'javascript:alert(1)' } },
  };

  it('renderContractBlocksForClient strips a javascript: value substituted into an href', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([hrefVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient([hostileBlock], fixtureQuote(), () => '/unused');
    const html = (block!.content as Record<string, unknown>).renderedHtml as string;
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('href="javascript');
    // The link element survives but with no live href (bare <a>), text preserved.
    expect(html).toContain('the portal');
  });

  it('loadContractPdfInputs strips a javascript: value substituted into an href', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([hrefVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const { contractRenderData } = await loadContractPdfInputs([hostileBlock], fixtureQuote());
    const html = contractRenderData.get('block-x')!.html!;
    expect(html).not.toContain('javascript:');
    expect(html).toContain('the portal');
  });

  it('a protocol-relative //host value substituted into an href is stripped too', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([hrefVersionRow]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    const [block] = await renderContractBlocksForClient(
      [{ ...hostileBlock, content: { ...hostileBlock.content, variableValues: { link: '//evil.example' } } }],
      fixtureQuote(),
      () => '/unused',
    );
    const html = (block!.content as Record<string, unknown>).renderedHtml as string;
    expect(html).not.toContain('//evil.example');
    expect(html).toContain('the portal');
  });
});

describe('loadContractPdfInputs (uploaded block with no stored bytes)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });

  const templateRow = {
    id: 'tmpl-1', orgId: null, partnerId: 'partner-1', name: 'MSA', description: null,
    status: 'active', createdBy: 'user-1', createdAt: new Date('2026-07-01T00:00:00Z'), updatedAt: new Date('2026-07-01T00:00:00Z'),
  };
  const uploadedVersionRowNoBytes = {
    id: 'ver-2', templateId: 'tmpl-1', orgId: null, partnerId: 'partner-1', versionNumber: 1, status: 'published',
    sourceType: 'uploaded' as const, bodyHtml: null, fileData: null, mime: 'application/pdf', byteSize: null, sha256: 'abc123',
    declaredVariables: [], publishedAt: new Date('2026-07-01T00:00:00Z'), createdBy: 'user-1', createdAt: new Date('2026-07-01T00:00:00Z'),
  };
  const uploadedBlock = {
    id: 'block-1', blockType: 'contract', content: { templateId: 'tmpl-1', templateVersionId: 'ver-2' },
  };

  it('throws CONTRACT_RENDER_DATA_MISSING (500) instead of silently omitting the upload', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([uploadedVersionRowNoBytes]) as never)
      .mockReturnValueOnce(selectReturning([templateRow]) as never);

    await expect(loadContractPdfInputs([uploadedBlock], fixtureQuote())).rejects.toMatchObject({
      status: 500,
      code: 'CONTRACT_RENDER_DATA_MISSING',
    });
  });
});

describe('loadContractBlockAuthoring (admin-only editor fields)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(withSystemDbAccessContext).mockClear();
  });

  const contractBlock = {
    id: 'blk-1',
    blockType: 'contract',
    content: { templateId: 'tpl-1', templateVersionId: 'ver-1', variableValues: { initial_term: '12 months' } },
  };
  const pinnedVersionRow = {
    id: 'ver-1', templateId: 'tpl-1', versionNumber: 1, status: 'published',
    declaredVariables: [{ name: 'client.name', kind: 'auto' }, { name: 'initial_term', kind: 'manual' }],
  };

  it('returns raw authoring fields + the latest published version as the nudge target', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([pinnedVersionRow]) as never) // pinned versions
      .mockReturnValueOnce(selectOrdered([ // published versions, desc versionNumber
        { id: 'ver-2', templateId: 'tpl-1', versionNumber: 2 },
        { id: 'ver-1', templateId: 'tpl-1', versionNumber: 1 },
      ]) as never);

    const map = await loadContractBlockAuthoring([contractBlock]);
    expect(map.get('blk-1')).toEqual({
      templateId: 'tpl-1',
      templateVersionId: 'ver-1',
      variableValues: { initial_term: '12 months' },
      declaredVariables: [{ name: 'client.name', kind: 'auto' }, { name: 'initial_term', kind: 'manual' }],
      latestPublishedVersionId: 'ver-2',
      latestPublishedVersionNumber: 2,
    });
  });

  it('reports no nudge target (null) when the pinned version is already the latest published', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([pinnedVersionRow]) as never)
      .mockReturnValueOnce(selectOrdered([{ id: 'ver-1', templateId: 'tpl-1', versionNumber: 1 }]) as never);

    const map = await loadContractBlockAuthoring([contractBlock]);
    const a = map.get('blk-1')!;
    // The editor compares versionNumber (1) against latestPublishedVersionNumber
    // (1) → no "Update to vN". latestPublishedVersionId still points at the pin.
    expect(a.latestPublishedVersionNumber).toBe(1);
    expect(a.latestPublishedVersionId).toBe('ver-1');
  });

  it('returns an empty map (no DB read) when there are no contract blocks', async () => {
    const map = await loadContractBlockAuthoring([{ id: 'h1', blockType: 'heading', content: { text: 'x' } }]);
    expect(map.size).toBe(0);
    expect(db.select).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});

describe('loadTemplateVersionRenderData (staff paths: caller-context read, #8865 W1c)', () => {
  beforeEach(() => {
    vi.mocked(withSystemDbAccessContext).mockClear();
    vi.mocked(runOutsideDbContext).mockClear();
    vi.mocked(db.select).mockReset();
  });

  const publishedVersion = {
    id: 'ver-9',
    templateId: 'tmpl-9',
    status: 'published',
    sourceType: 'authored' as const,
    bodyHtml: '<p>PO {{custom.po}}</p><script>x</script>',
    sha256: 'vsha-9',
    declaredVariables: [{ name: 'custom.po', kind: 'manual' }],
    versionNumber: 3,
  };

  it('reads the version + template in the CALLER context — never system scope — and returns render data', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([publishedVersion]) as never)
      .mockReturnValueOnce(selectReturning([{ id: 'tmpl-9', name: 'Master Services' }]) as never);

    const data = await loadTemplateVersionRenderData('ver-9');

    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(data).toEqual({
      templateId: 'tmpl-9',
      templateVersionId: 'ver-9',
      sourceType: 'authored',
      bodyHtml: '<p>PO {{custom.po}}</p>',
      fileData: null,
      versionSha256: 'vsha-9',
      declaredVariables: [{ name: 'custom.po', kind: 'manual' }],
      templateName: 'Master Services',
      versionNumber: 3,
    });
  });

  it('returns the uploaded bytes only when includeFileData is set', async () => {
    const uploaded = { ...publishedVersion, sourceType: 'uploaded' as const, bodyHtml: null, fileData: Buffer.from('%PDF-1.4') };
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([uploaded]) as never)
      .mockReturnValueOnce(selectReturning([{ id: 'tmpl-9', name: 'Scan' }]) as never);
    const data = await loadTemplateVersionRenderData('ver-9', { includeFileData: true });
    expect(data.fileData?.toString()).toBe('%PDF-1.4');
    expect(data.bodyHtml).toBeNull();
  });

  it('404 VERSION_NOT_FOUND when the version is invisible to the caller', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectReturning([]) as never);
    await expect(loadTemplateVersionRenderData('ver-x')).rejects.toMatchObject({ status: 404, code: 'VERSION_NOT_FOUND' });
  });

  it('404 VERSION_NOT_FOUND when the version is not published (draft)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectReturning([{ ...publishedVersion, status: 'draft' }]) as never);
    await expect(loadTemplateVersionRenderData('ver-9')).rejects.toMatchObject({ status: 404, code: 'VERSION_NOT_FOUND' });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('404 VERSION_NOT_FOUND when the parent template is invisible to the caller', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([publishedVersion]) as never)
      .mockReturnValueOnce(selectReturning([]) as never);
    await expect(loadTemplateVersionRenderData('ver-9')).rejects.toMatchObject({ status: 404, code: 'VERSION_NOT_FOUND' });
  });
});

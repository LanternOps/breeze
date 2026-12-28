import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createHmac } from 'crypto';

const { captureExceptionMock } = vi.hoisted(() => ({ captureExceptionMock: vi.fn() }));
vi.mock('../sentry', () => ({ captureException: captureExceptionMock }));
const { slotMock } = vi.hoisted(() => ({
  slotMock: vi.fn((_p: unknown, _s: unknown, _c: unknown, fn: () => unknown) => fn()),
}));
vi.mock('./accountingRateLimit', () => ({ withProviderCallSlot: slotMock }));
import {
  quickbooksProvider, mapQboCustomer, mapQboAddress, mapQboHomeCurrency, mapQboCdcPayment, QBO_PREFERENCES_TIMEOUT_MS,
  QBO_CDC_CURSOR_SLACK_MS, qboCompanyInfoPath,
} from './quickbooksProvider';
import { AccountingProviderError, AccountingCompanyNotConfirmedError } from './accountingProviderError';
import type { AccountingConnection } from './accountingConnectionService';
import type { AccountingInvoicePushHooks, AccountingPaymentPayload, RemoteInvoiceHint } from './types';
import type { AccountingPushQuestionFacts } from '@breeze/shared';
import { isQboPaymentLinkedRefusal } from './quickbooksFault';

function conn(overrides: Partial<AccountingConnection> = {}): AccountingConnection {
  return {
    id: 'c1', partnerId: 'p1', provider: 'quickbooks',
    realmId: 'realm123', accessToken: 'tok', refreshToken: 'r',
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    refreshTokenExpiresAt: new Date(Date.now() + 86_400_000),
    environment: 'sandbox', homeCurrency: 'USD', multiCurrencyEnabled: null,
    defaultIncomeAccountRef: null, defaultTaxCodeRef: null,
    defaultExemptTaxCodeRef: null, defaultPaymentAccountRef: null, providerConnectionRef: null,
    pushMode: 'auto', status: 'connected',
    createdAt: null, updatedAt: null, lastError: null,
    realmIdFingerprint: null, pullPayments: true, pushPayments: true, lastReconcileAt: null, cdcCursor: null,
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

// --- pushInvoice/voidInvoice fixture helpers -------------------------------

function line(overrides: Partial<{
  invoiceLineId: string; description: string; quantity: string;
  unitPrice: string; lineTotal: string; taxable: boolean;
}> = {}) {
  return {
    invoiceLineId: 'l1', description: 'Onsite support',
    quantity: '2.00', unitPrice: '50.00', lineTotal: '100.00', taxable: true,
    ...overrides,
  };
}

function invoicePayload(overrides: Partial<{
  invoiceId: string; docNumber: string | null; txnDate: string; dueDate: string | null;
  customerRef: { id: string }; currencyCode: string; subtotal: string; taxTotal: string;
  total: string; lines: ReturnType<typeof line>[];
  mapping: { remoteEntityId: string; remoteSyncToken: string | null } | null;
}> = {}) {
  return {
    invoiceId: 'inv-1', docNumber: 'INV-1', txnDate: '2026-09-01', dueDate: '2026-09-15',
    customerRef: { id: '55' }, currencyCode: 'USD',
    subtotal: '100.00', taxTotal: '7.00', total: '107.00',
    lines: [line()], mapping: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function mockFetchJsonOnce(body: unknown, status = 200) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(body, status));
}

function lastFetchInit(fetchMock: ReturnType<typeof vi.spyOn>) {
  const calls = fetchMock.mock.calls as unknown as [unknown, RequestInit][];
  return calls[calls.length - 1]![1];
}

/** A 200 whose headers arrive and whose body never completes, unless the request's abort signal fires. */
function stalledBodyResponse(init: RequestInit | undefined): Response {
  const signal = init?.signal;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('mapQboAddress', () => {
  it('maps QBO address fields, including CountrySubDivisionCode -> region', () => {
    expect(mapQboAddress({
      Line1: '123 Main', Line2: 'Suite 4', City: 'Austin',
      CountrySubDivisionCode: 'TX', PostalCode: '78701', Country: 'US',
    })).toEqual({
      line1: '123 Main', line2: 'Suite 4', city: 'Austin',
      region: 'TX', postalCode: '78701', country: 'US',
    });
  });

  it('returns undefined when the address is empty/missing', () => {
    expect(mapQboAddress(undefined)).toBeUndefined();
    expect(mapQboAddress({})).toBeUndefined();
  });
});

describe('mapQboCustomer', () => {
  it('maps display name, company, email, phone, contact name, addresses, active', () => {
    const c = mapQboCustomer({
      Id: '42', DisplayName: 'Acme Co', CompanyName: 'Acme Inc',
      SyncToken: '3',
      PrimaryEmailAddr: { Address: 'ap@acme.test' },
      PrimaryPhone: { FreeFormNumber: '555-1212' },
      GivenName: 'Jane', FamilyName: 'Doe', Active: true,
      BillAddr: { Line1: '1 Bill St', City: 'Austin' },
      ShipAddr: { Line1: '2 Ship Rd', City: 'Dallas' },
    });
    expect(c).toMatchObject({
      id: '42', displayName: 'Acme Co', companyName: 'Acme Inc',
      remoteVersion: '3',
      email: 'ap@acme.test', phone: '555-1212', contactName: 'Jane Doe',
      active: true,
      billAddr: { line1: '1 Bill St', city: 'Austin' },
      shipAddr: { line1: '2 Ship Rd', city: 'Dallas' },
    });
  });

  it('falls back to CompanyName when DisplayName is missing, and tolerates missing optionals', () => {
    const c = mapQboCustomer({ Id: '7', CompanyName: 'Solo LLC' });
    expect(c.id).toBe('7');
    expect(c.displayName).toBe('Solo LLC');
    expect(c.email).toBeUndefined();
    expect(c.billAddr).toBeUndefined();
  });

  it('surfaces CurrencyRef.value as currencyCode (multi-currency §11)', () => {
    const c = mapQboCustomer({ Id: '42', DisplayName: 'Acme Co', CurrencyRef: { value: 'CAD' } });
    expect(c.currencyCode).toBe('CAD');
  });

  it('leaves currencyCode undefined when QBO omits CurrencyRef', () => {
    const c = mapQboCustomer({ Id: '42', DisplayName: 'Acme Co' });
    expect(c.currencyCode).toBeUndefined();
  });
});

describe('listRemoteItems', () => {
  it('pages Items and maps the fields needed for reconciliation', async () => {
    const page1 = { QueryResponse: { Item: Array.from({ length: 1000 }, (_, i) => ({
      Id: String(i), Name: `Item ${i}`, Sku: `SKU-${i}`, Type: 'Service',
      UnitPrice: 25, Active: true, SyncToken: '0',
    })) } };
    const page2 = { QueryResponse: { Item: [{
      Id: '1000', Name: 'Last Item', Type: 'NonInventory', UnitPrice: 50,
      Active: true, SyncToken: '4',
    }] } };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(page1), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(page2), { status: 200 }));

    const result = await quickbooksProvider.listRemoteItems(conn());

    expect(result).toHaveLength(1001);
    expect(result[0]).toEqual({
      id: '0', displayName: 'Item 0', sku: 'SKU-0', description: undefined,
      type: 'Service', unitPrice: 25, active: true, remoteVersion: '0',
    });
    expect(result[1000]).toMatchObject({ id: '1000', type: 'NonInventory', remoteVersion: '4' });
    expect(String(fetchMock.mock.calls[1]![0])).toContain('STARTPOSITION%201001');
  });
});

describe('listRemoteIncomeAccounts', () => {
  it('returns active QBO income accounts with stable IDs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      QueryResponse: { Account: [{
        Id: '79', Name: 'Services Income', AccountType: 'Income',
        AccountSubType: 'ServiceFeeIncome', Active: true,
      }] },
    }), { status: 200 }));

    await expect(quickbooksProvider.listRemoteIncomeAccounts(conn())).resolves.toEqual([{
      id: '79', displayName: 'Services Income', accountType: 'Income',
      accountSubType: 'ServiceFeeIncome',
    }]);
  });
});

describe('upsertCustomer', () => {
  it('reuses a bounded requestid when a Customer create is retried after a lost response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Customer: { Id: '12', SyncToken: '0' } }), { status: 200 }));
    const input = { organizationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD' };
    await expect(quickbooksProvider.upsertCustomer(conn(), input, null)).rejects.toThrow('response lost');
    await quickbooksProvider.upsertCustomer(conn(), input, null);
    const ids = fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('requestid'));
    expect(ids).toEqual(['customer-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'customer-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']);
    expect(ids[0]!.length).toBeLessThanOrEqual(50);
  });

  it('returns customer addresses from a sparse update for importing into Breeze', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Customer: { Id: '12', SyncToken: '8', BillAddr: { Line1: '1 Bill St' }, ShipAddr: { City: 'Dallas' } },
    }), { status: 200 }));
    const ref = await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD',
    }, { remoteEntityId: '12', remoteSyncToken: '7' });
    expect(ref).toMatchObject({ billAddr: { line1: '1 Bill St' }, shipAddr: { city: 'Dallas' } });
  });

  it('creates a Customer without sparse-update fields', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Customer: { Id: '12', SyncToken: '0' },
    }), { status: 200 }));

    const ref = await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', companyName: 'Acme LLC',
      billingEmail: 'ap@acme.test', phone: '555-1212', taxId: 'TAX-1',
      billAddr: { line1: '1 Main', city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' },
      currencyCode: 'USD',
    }, null);

    expect(ref).toEqual({ id: '12', remoteVersion: '0' });
    const request = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(request.method).toBe('POST');
    expect(JSON.parse(String(request.body))).toEqual({
      DisplayName: 'Acme',
      CompanyName: 'Acme LLC',
      PrimaryEmailAddr: { Address: 'ap@acme.test' },
      PrimaryPhone: { FreeFormNumber: '555-1212' },
      PrimaryTaxIdentifier: 'TAX-1',
      BillAddr: {
        Line1: '1 Main', City: 'Austin', CountrySubDivisionCode: 'TX',
        PostalCode: '78701', Country: 'US',
      },
    });
  });

  it('surfaces CurrencyRef.value as currencyCode on the CREATE response, symmetrically with listRemoteCustomers (multi-currency §11)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Customer: { Id: '12', SyncToken: '0', CurrencyRef: { value: 'CAD' } },
    }), { status: 200 }));

    const ref = await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme',
      billingEmail: null, taxId: null, currencyCode: 'CAD',
    }, null);

    expect(ref).toEqual({ id: '12', remoteVersion: '0', currencyCode: 'CAD' });
  });

  it('sparse-updates a Customer with its current Id and SyncToken', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Customer: { Id: '12', SyncToken: '8' },
    }), { status: 200 }));

    await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme LLC',
      billingEmail: null, taxId: null, currencyCode: 'USD',
    }, { remoteEntityId: '12', remoteSyncToken: '7' });

    expect(String(fetchMock.mock.calls[0]![0])).not.toContain('requestid');
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({
      sparse: true, Id: '12', SyncToken: '7', DisplayName: 'Acme LLC',
    });
  });
  // #7134: a mapping backfilled from a QuickBooks import carried a remote id but
  // no SyncToken; the update threw locally and never reached QuickBooks.
  it('reads the live SyncToken when the mapping has none, then sparse-updates with it', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Customer: { Id: '12', SyncToken: '3' } }))
      .mockResolvedValueOnce(jsonResponse({ Customer: { Id: '12', SyncToken: '4' } }));

    const ref = await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD',
    }, { remoteEntityId: '12', remoteSyncToken: null });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/customer/12?');
    expect((fetchMock.mock.calls[0]![1] as RequestInit | undefined)?.method ?? 'GET').toBe('GET');
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)))
      .toMatchObject({ sparse: true, Id: '12', SyncToken: '3' });
    expect(ref.remoteVersion).toBe('4');
  });

  it('re-reads the live SyncToken and retries the sparse update once on a 5010 Stale Object fault', async () => {
    const stale = () => new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stale())
      .mockResolvedValueOnce(jsonResponse({ Customer: { Id: '12', SyncToken: '9' } }))
      .mockResolvedValueOnce(jsonResponse({ Customer: { Id: '12', SyncToken: '10' } }));

    const ref = await quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD',
    }, { remoteEntityId: '12', remoteSyncToken: '7' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)))
      .toMatchObject({ sparse: true, Id: '12', SyncToken: '9' });
    expect(ref.remoteVersion).toBe('10');
  });

  it('does not loop: a second 5010 after the re-read propagates', async () => {
    const stale = () => new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stale())
      .mockResolvedValueOnce(jsonResponse({ Customer: { Id: '12', SyncToken: '9' } }))
      .mockResolvedValueOnce(stale());

    await expect(quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD',
    }, { remoteEntityId: '12', remoteSyncToken: '7' })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a 5010 on a CREATE (no revision of ours to refresh)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    ));
    await expect(quickbooksProvider.upsertCustomer(conn(), {
      organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD',
    }, null)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('upsertItem', () => {
  const input = {
    catalogItemId: 'ci-1', name: 'Managed Service', sku: 'MS-1',
    description: 'Monthly management', type: 'Service' as const,
    unitPrice: '125.50', currencyCode: 'USD', taxable: true,
    incomeAccountRef: '79', active: true,
  };

  it('creates an Item with the configured income account, converting the decimal-string price', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Item: { Id: '9', SyncToken: '0' },
    }), { status: 200 }));

    await expect(quickbooksProvider.upsertItem(conn(), input, null)).resolves.toEqual({ id: '9', remoteVersion: '0' });
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({
      Name: 'Managed Service', Sku: 'MS-1', Description: 'Monthly management',
      Type: 'Service', UnitPrice: 125.5, Taxable: true, Active: true,
      IncomeAccountRef: { value: '79' },
    });
  });


  it('reuses a bounded requestid when an Item create is retried after a lost response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Item: { Id: '9', SyncToken: '0' } }), { status: 200 }));
    const payload = { ...input, catalogItemId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
    await expect(quickbooksProvider.upsertItem(conn(), payload, null)).rejects.toThrow('response lost');
    await quickbooksProvider.upsertItem(conn(), payload, null);
    const ids = fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('requestid'));
    expect(ids).toEqual(['item-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'item-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']);
    expect(ids[0]!.length).toBeLessThanOrEqual(50);
  });

  it('omits the create requestid for a sparse Item update', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ Item: { Id: '9', SyncToken: '1' } }), { status: 200 }));
    await quickbooksProvider.upsertItem(conn(), input, { remoteEntityId: '9', remoteSyncToken: '0' });
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain('requestid');
  });

  it('reads the live SyncToken when the mapping has none, then sparse-updates with it (#7134)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Item: { Id: '9', SyncToken: '2' } }))
      .mockResolvedValueOnce(jsonResponse({ Item: { Id: '9', SyncToken: '3' } }));
    const ref = await quickbooksProvider.upsertItem(conn(), input, { remoteEntityId: '9', remoteSyncToken: null });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/item/9?');
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)))
      .toMatchObject({ sparse: true, Id: '9', SyncToken: '2' });
    expect(ref.remoteVersion).toBe('3');
  });

  it('re-reads the live SyncToken and retries an Item sparse update once on a 5010 Stale Object fault', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Item: { Id: '9', SyncToken: '5' } }))
      .mockResolvedValueOnce(jsonResponse({ Item: { Id: '9', SyncToken: '6' } }));
    const ref = await quickbooksProvider.upsertItem(conn(), input, { remoteEntityId: '9', remoteSyncToken: '0' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)))
      .toMatchObject({ sparse: true, Id: '9', SyncToken: '5' });
    expect(ref.remoteVersion).toBe('6');
  });

  it('refuses creation without an income account before any HTTP call', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(quickbooksProvider.upsertItem(conn(), { ...input, incomeAccountRef: undefined }, null))
      .rejects.toThrow(/income account/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pushInvoice', () => {
  const taxConn = conn({ defaultTaxCodeRef: 'TXC1' });

  // #8605 W04 oracle (captured on the pre-W04 code): a line with no service
  // date sends its description verbatim (no trim, no rewrite, multi-byte text
  // untouched, up to and including QuickBooks' 4000-character limit) and no
  // ServiceDate key at all.
  describe('description and service date baseline (#8605 oracle)', () => {
    const AT_CAP = `${'a'.repeat(3969)} — 0.50 h worked, 1.00 h billed`; // exactly 4000
    it.each<[string, string]>([
      ['plain', 'Onsite support — 0.50 h worked, 1.00 h billed'],
      ['emoji', 'Fixed the 🖨️ queue 😀 — 0.50 h worked, 1.00 h billed'],
      ['CJK', 'サーバーの再起動と確認 — 2.50 h worked, 2.00 h billed'],
      ['leading/trailing spaces kept', '  Labor  '],
      ['exactly at the 4000 cap', AT_CAP],
    ])('%s', async (_name, description) => {
      expect(AT_CAP).toHaveLength(4000);
      const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '0', TotalAmt: 107.0, TxnTaxDetail: { TotalTax: 7.0 } } });
      await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ lines: [line({ description })] }), []);
      const body = JSON.parse(String(lastFetchInit(fetchMock).body));
      expect(body.Line[0].Description).toBe(description);
      expect(body.Line[0].SalesItemLineDetail).not.toHaveProperty('ServiceDate');
    });
  });

  // #8605 W04: Intuit's Invoice reference — SalesItemLineDetail.ServiceDate
  // (optional Date, "Date when the service is performed"); SalesItemLine
  // Description "max character: Max 4000 chars".
  describe('service date and description cap (#8605)', () => {
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const send = async (l: Record<string, unknown>) => {
      const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '0', TotalAmt: 107.0, TxnTaxDetail: { TotalTax: 7.0 } } });
      await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ lines: [line(l as never)] }), []);
      return JSON.parse(String(lastFetchInit(fetchMock).body)).Line[0];
    };

    it('maps serviceDate to SalesItemLineDetail.ServiceDate and keeps the date out of the description', async () => {
      const sent = await send({ description: 'Labor — 0.50 h worked, 1.00 h billed', descriptionSuffix: ' — 0.50 h worked, 1.00 h billed', serviceDate: '2026-09-16' });
      expect(sent.SalesItemLineDetail.ServiceDate).toBe('2026-09-16');
      expect(sent.Description).toBe('Labor — 0.50 h worked, 1.00 h billed');
    });

    it('a re-push (sparse update) carries the ServiceDate too', async () => {
      const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '4' } });
      await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
        mapping: { remoteEntityId: '310', remoteSyncToken: '3' },
        lines: [line({ serviceDate: '2026-09-16' } as never)],
      }), []);
      const body = JSON.parse(String(lastFetchInit(fetchMock).body));
      expect(body).toMatchObject({ sparse: true, Id: '310', SyncToken: '3' });
      expect(body.Line[0].SalesItemLineDetail.ServiceDate).toBe('2026-09-16');
    });

    it('sends no ServiceDate key for a null serviceDate', async () => {
      const sent = await send({ description: 'Patch cable', serviceDate: null });
      expect(sent.SalesItemLineDetail).not.toHaveProperty('ServiceDate');
    });

    it('caps a 4500-character description at 4000, keeping the worked-vs-billed suffix whole', async () => {
      const suffix = ' — 0.50 h worked, 1.00 h billed';
      const sent = await send({ description: `${'x'.repeat(4500)}${suffix}`, descriptionSuffix: suffix });
      expect(sent.Description).toHaveLength(4000);
      expect(sent.Description.endsWith(suffix)).toBe(true);
      expect(sent.Description.startsWith('x'.repeat(4000 - suffix.length))).toBe(true);
    });

    it('caps emoji text without splitting a surrogate pair, suffix intact', async () => {
      const suffix = ' — 0.50 h worked, 1.00 h billed';
      const sent = await send({ description: `${'😀'.repeat(3000)}${suffix}`, descriptionSuffix: suffix });
      expect(sent.Description.length).toBeLessThanOrEqual(4000);
      expect(sent.Description.length).toBeGreaterThanOrEqual(3999);
      expect(LONE_SURROGATE.test(sent.Description)).toBe(false);
      expect(sent.Description.endsWith(suffix)).toBe(true);
    });

    it('caps CJK text at 4000', async () => {
      const sent = await send({ description: '再起動'.repeat(1500) });
      expect(sent.Description).toBe('再起動'.repeat(1500).slice(0, 4000));
    });

    // The one intentional change for partners with the date off: an
    // over-limit description used to be sent whole (QuickBooks rejects it);
    // it is now truncated to the documented 4000 characters.
    it('date-off partner: an over-limit description with no suffix is truncated to 4000 instead of sent whole', async () => {
      const sent = await send({ description: 'y'.repeat(4500) });
      expect(sent.Description).toBe('y'.repeat(4000));
      expect(sent.SalesItemLineDetail).not.toHaveProperty('ServiceDate');
    });
  });

  it('POSTs a create body with DocNumber, CustomerRef, per-line SalesItemLineDetail and TxnTaxDetail override', async () => {
    const fetchMock = mockFetchJsonOnce({
      Invoice: { Id: '310', SyncToken: '0', DocNumber: 'INV-2026-0042', TotalAmt: 107.0, TxnTaxDetail: { TotalTax: 7.0 } },
    });

    const result = await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      docNumber: 'INV-2026-0042', subtotal: '100.00', taxTotal: '7.00', total: '107.00',
      customerRef: { id: '55' },
      lines: [line({ description: 'Onsite support', quantity: '2.00', unitPrice: '50.00', lineTotal: '100.00', taxable: true })],
    }), [{ invoiceLineId: 'l1', remoteItemRef: { id: '77' } }]);

    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body.DocNumber).toBe('INV-2026-0042');
    expect(body.CustomerRef).toEqual({ value: '55' });
    expect(body.Line[0]).toMatchObject({
      DetailType: 'SalesItemLineDetail', Amount: 100, Description: 'Onsite support',
      SalesItemLineDetail: { ItemRef: { value: '77' }, Qty: 2, UnitPrice: 50, TaxCodeRef: { value: 'TAX' } },
    });
    expect(body.TxnTaxDetail).toEqual({ TxnTaxCodeRef: { value: taxConn.defaultTaxCodeRef }, TotalTax: 7 });
    expect(result).toEqual({ id: '310', remoteVersion: '0', docNumber: 'INV-2026-0042', remoteTaxTotal: '7', remoteTotal: '107' });
  });

  it('omits ItemRef for an unmapped line and sets TaxCodeRef NON when not taxable', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '0' } });

    await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      lines: [line({ invoiceLineId: 'l1', taxable: false })],
    }), []); // no mapping for l1 at all

    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body.Line[0].SalesItemLineDetail).not.toHaveProperty('ItemRef');
    expect(body.Line[0].SalesItemLineDetail).toMatchObject({ TaxCodeRef: { value: 'NON' } });
  });

  it('pushes a contract base line and its overage sibling, the overage with no ItemRef (#3205 W04)', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '311', SyncToken: '0' } });

    await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      subtotal: '262.00', taxTotal: '26.20', total: '288.20',
      lines: [
        line({ invoiceLineId: 'base', description: 'Endpoints', quantity: '25.00', unitPrice: '10.00', lineTotal: '250.00', taxable: true }),
        line({ invoiceLineId: 'over', description: 'Overage: 1 above 25 included — Endpoints', quantity: '1.00', unitPrice: '12.00', lineTotal: '12.00', taxable: true }),
      ],
    }), [{ invoiceLineId: 'base', remoteItemRef: { id: '77' } }]); // the overage is never catalog-linked

    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body.Line).toHaveLength(2);
    expect(body.Line[0].SalesItemLineDetail).toMatchObject({ ItemRef: { value: '77' }, Qty: 25, UnitPrice: 10, TaxCodeRef: { value: 'TAX' } });
    expect(body.Line[1]).toMatchObject({ Amount: 12, Description: 'Overage: 1 above 25 included — Endpoints' });
    expect(body.Line[1].SalesItemLineDetail).not.toHaveProperty('ItemRef');
    expect(body.Line[1].SalesItemLineDetail).toMatchObject({ Qty: 1, UnitPrice: 12, TaxCodeRef: { value: 'TAX' } });
  });

  it('sends sparse update with Id + SyncToken when a mapping is provided, and throws without a sync token', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '4' } });

    await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      mapping: { remoteEntityId: '310', remoteSyncToken: '3' },
    }), [{ invoiceLineId: 'l1', remoteItemRef: { id: '77' } }]);

    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body).toMatchObject({ sparse: true, Id: '310', SyncToken: '3' });

    fetchMock.mockClear();
    await expect(quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      mapping: { remoteEntityId: '310', remoteSyncToken: null },
    }), [])).rejects.toThrow('QuickBooks Invoice update requires the current SyncToken');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Phase C bug (#4624 follow-up): QuickBooks bumps an Invoice's SyncToken every
  // time a Payment is applied to or removed from it, so the token Breeze stored
  // at push time goes stale without Breeze ever writing the invoice again.
  it('re-reads the live SyncToken and retries the sparse update once on a 5010 Stale Object fault', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '4' } }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '5', TotalAmt: 107.0 } }));

    const result = await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      mapping: { remoteEntityId: '310', remoteSyncToken: '0' },
    }), [{ invoiceLineId: 'l1', remoteItemRef: { id: '77' } }]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // First attempt used the stored (stale) token.
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).SyncToken).toBe('0');
    // Then a read of the live Invoice.
    const readUrl = String(fetchMock.mock.calls[1]![0]);
    expect(readUrl).toContain('/invoice/310');
    expect((fetchMock.mock.calls[1]![1] as RequestInit).method ?? 'GET').toBe('GET');
    // Retry carries the LIVE token, still sparse against the same Id.
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)))
      .toMatchObject({ sparse: true, Id: '310', SyncToken: '4' });
    // And the caller gets the token QuickBooks returned, to persist.
    expect(result.remoteVersion).toBe('5');
  });

  it('does not loop on a stale fault: a second 5010 after the re-read propagates', async () => {
    const stale = () => new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stale())
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '4' } }))
      .mockResolvedValueOnce(stale());

    await expect(quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      mapping: { remoteEntityId: '310', remoteSyncToken: '0' },
    }), [])).rejects.toThrow(/failed with 400/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('never re-reads a SyncToken on the CREATE path — a 5010 there propagates untouched', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    ));

    await expect(quickbooksProvider.pushInvoice(taxConn, invoicePayload({ mapping: null }), []))
      .rejects.toThrow(/failed with 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('omits TxnTaxDetail entirely when the connection has no defaultTaxCodeRef', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '0' } });

    await quickbooksProvider.pushInvoice(conn({ defaultTaxCodeRef: null }), invoicePayload(), [
      { invoiceLineId: 'l1', remoteItemRef: { id: '77' } },
    ]);

    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body).not.toHaveProperty('TxnTaxDetail');
  });

  it('retries once WITHOUT DocNumber on a 400 Duplicate Document Number fault and returns QBO’s assigned DocNumber', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ Fault: { Error: [{ Message: 'Duplicate Document Number Error' }] } }), { status: 400 }))
      // Whose number it is: nobody's that our customer has, so another number is safe (#15344).
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: {} }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '311', SyncToken: '0', DocNumber: 'INV-9001' } }));

    const result = await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ docNumber: 'INV-2026-0042' }), [
      { invoiceLineId: 'l1', remoteItemRef: { id: '77' } },
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(firstBody.DocNumber).toBe('INV-2026-0042');
    const secondBody = JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body));
    expect(secondBody).not.toHaveProperty('DocNumber');
    expect(result.docNumber).toBe('INV-9001');
  });

  describe('the caller rechecks its destination before each retried write', () => {
    const duplicate = () => new Response(JSON.stringify({ Fault: { Error: [{ Message: 'Duplicate Document Number Error' }] } }), { status: 400 });
    const nobody = () => jsonResponse({ QueryResponse: {} });
    const stale = () => new Response(JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }), { status: 400 });

    it('runs the recheck before the DocNumber-less retry, not before the first write', async () => {
      const order: string[] = [];
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        order.push('fetch');
        return [duplicate(), nobody(), jsonResponse({ Invoice: { Id: '311', SyncToken: '0', DocNumber: 'INV-9001' } })][order.filter((e) => e === 'fetch').length - 1]!;
      });
      const beforeRetry = vi.fn(async () => { order.push('recheck'); });

      await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ docNumber: 'INV-2026-0042' }), [], { beforeRetry });

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(order).toEqual(['fetch', 'fetch', 'recheck', 'fetch']); // the create, whose number it is, and the create again
    });

    it('sends no retry when the recheck refuses', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(duplicate()).mockResolvedValueOnce(nobody());
      const beforeRetry = vi.fn(async () => { throw new Error('reconnected to a different company'); });

      await expect(quickbooksProvider.pushInvoice(taxConn, invoicePayload({ docNumber: 'INV-2026-0042' }), [], { beforeRetry }))
        .rejects.toThrow(/different company/);
      expect(beforeRetry).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]![1] as RequestInit | undefined)?.method ?? 'GET').toBe('GET');
    });

    it('runs the recheck before the fresh-SyncToken retry, and sends no retry when it refuses', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(stale())
        .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '4' } }));
      const beforeRetry = vi.fn(async () => { throw new Error('reconnected to a different company'); });

      await expect(quickbooksProvider.pushInvoice(taxConn, invoicePayload({
        mapping: { remoteEntityId: '310', remoteSyncToken: '0' },
      }), [], { beforeRetry })).rejects.toThrow(/different company/);
      expect(beforeRetry).toHaveBeenCalledOnce();
      // The first write and the SyncToken read; the retry write never went out.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]![1] as RequestInit).method ?? 'GET').toBe('GET');
    });
  });

  // Review finding 4 (Phase C Task 3 fix round): a network-level retry of a
  // create that actually landed must not mint a second QuickBooks invoice.
  it('stamps a CREATE request with a &requestid derived from the Breeze invoice id, stable across the DocNumber retry', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ Fault: { Error: [{ Message: 'Duplicate Document Number Error' }] } }), { status: 400 }))
      // Whose number it is: nobody's that our customer has, so another number is safe (#15344).
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: {} }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '311', SyncToken: '0', DocNumber: 'INV-9001' } }));

    await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ invoiceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', docNumber: 'INV-2026-0042' }), [
      { invoiceLineId: 'l1', remoteItemRef: { id: '77' } },
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstUrl = String(fetchMock.mock.calls[0]![0]);
    const secondUrl = String(fetchMock.mock.calls[2]![0]);
    expect(firstUrl).toContain('requestid=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    // Same key on the DocNumber-stripped retry — it's the same logical create.
    expect(secondUrl).toContain('requestid=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('omits requestid entirely on a sparse UPDATE (an existing Id + SyncToken is already idempotent)', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '4' } });

    await quickbooksProvider.pushInvoice(taxConn, invoicePayload({
      invoiceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      mapping: { remoteEntityId: '310', remoteSyncToken: '3' },
    }), [{ invoiceLineId: 'l1', remoteItemRef: { id: '77' } }]);

    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).not.toContain('requestid');
  });

  it('throws with attached status/body (sliced) on non-ok, and never sends CurrencyRef', async () => {
    const fetchMock = mockFetchJsonOnce({ Fault: { Error: [{ Message: 'Business Validation Error' }] } }, 500);

    const err = await quickbooksProvider.pushInvoice(taxConn, invoicePayload({ currencyCode: 'EUR' }), [
      { invoiceLineId: 'l1', remoteItemRef: { id: '77' } },
    ]).then(
      () => { throw new Error('expected pushInvoice to reject on a non-2xx'); },
      (e: Error & { status?: number; body?: string }) => e,
    );

    expect(err.status).toBe(500);
    expect(err.body).toContain('Business Validation Error');
    const body = JSON.parse(String(lastFetchInit(fetchMock).body));
    expect(body).not.toHaveProperty('CurrencyRef');
  });
});

describe('voidInvoice', () => {
  function voidPayload(overrides: Partial<{ invoiceId: string; docNumber: string | null; currencyCode: string }> = {}) {
    return { invoiceId: 'inv-1', docNumber: 'INV-1', currencyCode: 'USD', ...overrides };
  }

  it('POSTs invoice?operation=void with Id + SyncToken from the mapping', async () => {
    const fetchMock = mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '5', status: 'Voided' } });

    await quickbooksProvider.voidInvoice(conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' });

    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('invoice?operation=void&minorversion=70');
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(body).toEqual({ Id: '310', SyncToken: '4' });
  });

  it('returns the SyncToken QuickBooks stamped on the void, for the coordinator to persist', async () => {
    mockFetchJsonOnce({ Invoice: { Id: '310', SyncToken: '5', status: 'Voided' } });

    await expect(quickbooksProvider.voidInvoice(conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' }))
      .resolves.toEqual({ remoteVersion: '5' });
  });

  // Walk item 37 / prod v0.110.0: QuickBooks bumps an Invoice's SyncToken every
  // time a Payment is applied, so voiding a PAID invoice always failed with a
  // 400 on the stored token and left the mapping in error. QuickBooks does
  // allow the void — it just wants the live revision.
  it('re-reads the live SyncToken and retries the void exactly once on a 5010 Stale Object fault', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '7' } }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '8', status: 'Voided' } }));

    const result = await quickbooksProvider.voidInvoice(
      conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // First void used the stored (stale) token.
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ Id: '310', SyncToken: '4' });
    // Then a plain GET of the live Invoice.
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/invoice/310');
    expect((fetchMock.mock.calls[1]![1] as RequestInit).method ?? 'GET').toBe('GET');
    // Retry carries the LIVE token.
    expect(String(fetchMock.mock.calls[2]![0])).toContain('invoice?operation=void');
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body))).toEqual({ Id: '310', SyncToken: '7' });
    expect(result).toEqual({ remoteVersion: '8' });
  });

  it('does not loop on a stale fault: a second 5010 after the re-read propagates', async () => {
    const stale = () => new Response(
      JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
      { status: 400 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stale())
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '7' } }))
      .mockResolvedValueOnce(stale());

    await expect(quickbooksProvider.voidInvoice(conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' }))
      .rejects.toThrow(/failed with 400/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // #5180 — the seam that makes the whole terminal-classification chain work.
  // Everything downstream (the coordinator's catch, the worker's TERMINAL_CODES)
  // keys off the fields `qboRequest` attaches HERE. If that attachment regresses
  // — wrong property name, inverted condition — every hand-built-error test
  // downstream stays green while the feature never fires against real
  // QuickBooks, which is exactly the "five identical refusals, no signal"
  // failure this issue was about. So this test starts from a real fetch reply.
  it('attaches the payment-linked classification off the FULL fault body, so the coordinator can call the void terminal', async () => {
    const detail = 'Business Validation Error: You cannot void this invoice because it has payments applied to it.'
      // Padding so the reason sits PAST the 500-character truncation point that
      // `body` storage applies — the classification must survive that.
      + ` ${'x'.repeat(600)}`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '6000', Message: 'Business Validation Error', Detail: detail }] } }),
      { status: 400 },
    ));

    const err = await quickbooksProvider
      .voidInvoice(conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' })
      .catch((e: unknown) => e) as Error & { body?: string; qboPaymentLinked?: boolean };

    // Not a 5010, so the provider does NOT re-read and retry — it propagates.
    expect(err.message).toMatch(/failed with 400/);
    expect(err.qboPaymentLinked).toBe(true);
    expect(isQboPaymentLinkedRefusal(err)).toBe(true);
    // The truncated copy stored for forensics still never carries Intuit's
    // Detail past 500 characters, and the flag did not depend on it.
    expect(err.body!.length).toBeLessThanOrEqual(500);
  });

  it('does NOT flag an ordinary 400 fault as payment-linked — an unrelated rejection keeps its retries', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '6140', Message: 'Duplicate Document Number Error', Detail: 'DocNumber INV-1 already exists.' }] } }),
      { status: 400 },
    ));

    const err = await quickbooksProvider
      .voidInvoice(conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: '4' })
      .catch((e: unknown) => e) as Error & { qboPaymentLinked?: boolean };

    expect(err.qboPaymentLinked).toBeUndefined();
    expect(isQboPaymentLinkedRefusal(err)).toBe(false);
  });

  it('reads the live SyncToken FIRST when the mapping has none, instead of refusing the void', async () => {
    // An adopted or re-owned invoice mapping can legitimately carry no token,
    // and refusing left the only route to a QuickBooks void as doing it by hand.
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '7' } }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '310', SyncToken: '8', status: 'Voided' } }));

    const result = await quickbooksProvider.voidInvoice(
      conn(), voidPayload(), { remoteEntityId: '310', remoteSyncToken: null },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/invoice/310');
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body))).toEqual({ Id: '310', SyncToken: '7' });
    expect(result).toEqual({ remoteVersion: '8' });
  });
});

describe('listRemoteCustomers', () => {
  it('pages through the QBO query API until a short page is returned', async () => {
    const page1 = { QueryResponse: { Customer: Array.from({ length: 1000 }, (_, i) => ({ Id: String(i), DisplayName: `C${i}` })) } };
    const page2 = { QueryResponse: { Customer: [{ Id: '1000', DisplayName: 'last', CurrencyRef: { value: 'CAD' } }] } };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(page1), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(page2), { status: 200 }));

    const result = await quickbooksProvider.listRemoteCustomers(conn());

    expect(result).toHaveLength(1001);
    expect(result[1000]).toMatchObject({ id: '1000', currencyCode: 'CAD' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = String(fetchMock.mock.calls[0]![0]);
    expect(firstUrl).toContain('sandbox-quickbooks.api.intuit.com');
    expect(firstUrl).toContain('STARTPOSITION%201'); // url-encoded space
    const secondUrl = String(fetchMock.mock.calls[1]![0]);
    expect(secondUrl).toContain('STARTPOSITION%201001');
  });

  it('uses the production base URL when environment is production', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ QueryResponse: {} }), { status: 200 }));
    await quickbooksProvider.listRemoteCustomers(conn({ environment: 'production' }));
    expect(String(fetchMock.mock.calls[0]![0])).toContain('https://quickbooks.api.intuit.com');
  });

  it('throws when the QBO API returns a non-2xx response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('nope', { status: 401 }));
    await expect(quickbooksProvider.listRemoteCustomers(conn())).rejects.toThrow(/QuickBooks customer query failed/);
  });

  it('throws when the connection has no realmId or access token', async () => {
    await expect(quickbooksProvider.listRemoteCustomers(conn({ realmId: null }))).rejects.toThrow(/realm/i);
    await expect(quickbooksProvider.listRemoteCustomers(conn({ accessToken: null }))).rejects.toThrow(/access token/i);
  });
});

// Pre-existing OAuth + webhook coverage from QuickBooks Phase A (#1849), retained
// here (adapted to the spyOn + restoreAllMocks style) so this task does not delete it.
describe('QuickbooksProvider OAuth + webhook', () => {
  it('buildAuthUrl embeds state, scope, redirect_uri', () => {
    const url = quickbooksProvider.buildAuthUrl('state-abc');
    expect(url).toContain('com.intuit.quickbooks.accounting');
    expect(url).toContain('state=state-abc');
    expect(url).toContain('response_type=code');
    expect(url).toContain('redirect_uri=');
  });

  it('refresh returns the ROTATED refresh token, not the input', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'new-at',
      refresh_token: 'ROTATED-rt',
      expires_in: 3600,
      x_refresh_token_expires_in: 8640000,
    }), { status: 200 }));

    const tokens = await quickbooksProvider.refresh('old-rt');
    expect(tokens.refreshToken).toBe('ROTATED-rt');
    expect(tokens.accessToken).toBe('new-at');
    expect(tokens.accessTokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('exchangeCode posts grant_type=authorization_code and parses expiry', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 3600,
        x_refresh_token_expires_in: 8640000,
      }), { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ CompanyInfo: { Id: '1', CompanyName: 'Synthetic Co' } }));

    const tokens = await quickbooksProvider.exchangeCode('the-code', '9130000000000009');
    expect(tokens.realmId).toBe('9130000000000009');
    const body = String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body ?? '');
    expect(body).toContain('grant_type=authorization_code');
    expect(body).toContain('code=the-code');
  });

  describe('exchangeCode confirms the company with the token it just obtained', () => {
    const tokenResponse = () => new Response(JSON.stringify({
      access_token: 'fresh-at', refresh_token: 'rt', expires_in: 3600, x_refresh_token_expires_in: 8640000,
    }), { status: 200 });

    it('reads the company information of that company with the new token before returning', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ CompanyInfo: { Id: '1', CompanyName: 'Synthetic Co' } }));

      const tokens = await quickbooksProvider.exchangeCode('the-code', '9130000000000001');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
      expect(url).toMatch(/\/v3\/company\/9130000000000001\/companyinfo\/9130000000000001\?/);
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer fresh-at');
      expect(tokens.realmId).toBe('9130000000000001');
    });

    it.each([401, 403])('refuses a company the token is not authorized for (%s) and returns no tokens', async (status) => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ Fault: { Error: [{ code: '3100', Message: 'ApplicationAuthorizationFailed' }] } }, status));

      const err = await quickbooksProvider.exchangeCode('the-code', '9130000000000002').catch((e) => e);

      expect(err).toBeInstanceOf(AccountingCompanyNotConfirmedError);
      expect(err).toMatchObject({ reason: 'refused', httpStatus: status });
    });

    it('refuses an answer that is not the company information', async () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ QueryResponse: {} }));

      const err = await quickbooksProvider.exchangeCode('the-code', '9130000000000003').catch((e) => e);

      expect(err).toBeInstanceOf(AccountingCompanyNotConfirmedError);
      expect(err).toMatchObject({ reason: 'unexpected_response' });
    });

    it.each([
      ['dot segments', '..'],
      ['a single dot', '.'],
      ['a slash', '123/456'],
      ['a question mark', '123?x=1'],
      ['a percent sign', '123%2e'],
      ['letters', '9130abc'],
      ['an empty value', ''],
      ['more than 32 digits', '1'.repeat(33)],
    ])('refuses a company id with %s before any request to QuickBooks', async (_label, realmId) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch');

      const err = await quickbooksProvider.exchangeCode('the-code', realmId).catch((e) => e);

      expect(err).toBeInstanceOf(AccountingCompanyNotConfirmedError);
      expect(err).toMatchObject({ reason: 'invalid_company_id' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('encodes the company id as one path segment in the confirmation address', () => {
      const path = qboCompanyInfoPath('12/3?x=1#y %');

      expect(path).toBe('/v3/company/12%2F3%3Fx%3D1%23y%20%25/companyinfo/12%2F3%3Fx%3D1%23y%20%25');
    });

    it('keeps the confirmation deadline running while the company answer is read', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(globalThis, 'fetch')
          .mockResolvedValueOnce(tokenResponse())
          .mockImplementationOnce(async (_url, init) => stalledBodyResponse(init));

        let settled = false;
        const pending = quickbooksProvider.exchangeCode('the-code', '9130000000000005');
        const outcome = pending.then(() => 'resolved', (e: unknown) => e).finally(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(QBO_PREFERENCES_TIMEOUT_MS + 1);

        expect(settled, 'the exchange is still waiting on a body that never completes').toBe(true);
        const err = await outcome;
        expect(err).toBeInstanceOf(AccountingProviderError);
        expect(err).not.toBeInstanceOf(AccountingCompanyNotConfirmedError);
        expect(String((err as Error).message)).toMatch(/timed out/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails the exchange as a provider error, not a refusal, when the company read fails for another reason', async () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(new Response('upstream', { status: 503 }));

      const err = await quickbooksProvider.exchangeCode('the-code', '9130000000000004').catch((e) => e);

      expect(err).toBeInstanceOf(AccountingProviderError);
      expect(err).not.toBeInstanceOf(AccountingCompanyNotConfirmedError);
      expect(err).toMatchObject({ httpStatus: 503 });
    });
  });

  it('verifies webhook signatures with HMAC-SHA256', () => {
    const body = '{"eventNotifications":[]}';
    const signature = createHmac('sha256', 'verifier-token').update(body).digest('base64');
    expect(quickbooksProvider.verifyWebhook(signature, body, 'verifier-token')).toBe(true);
    expect(quickbooksProvider.verifyWebhook(signature, body, 'wrong-token')).toBe(false);
  });
});

describe('mapQboHomeCurrency', () => {
  it('reads Preferences.CurrencyPrefs.HomeCurrency.value and normalizes it', () => {
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: ' cad ' } } } })).toBe('CAD');
  });

  it('returns null when any level is missing', () => {
    expect(mapQboHomeCurrency({})).toBeNull();
    expect(mapQboHomeCurrency({ Preferences: {} })).toBeNull();
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: {} } })).toBeNull();
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: null } } })).toBeNull();
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: null } } } })).toBeNull();
  });

  it('returns null for a non three-letter value rather than persisting junk', () => {
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: 'DOLLARS' } } } })).toBeNull();
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: '' } } } })).toBeNull();
  });

  it('accepts a code OUTSIDE Breeze supported currencies — it is an external fact', () => {
    expect(mapQboHomeCurrency({ Preferences: { CurrencyPrefs: { HomeCurrency: { value: 'BHD' } } } })).toBe('BHD');
  });
});

describe('fetchRealmSettings', () => {
  const prefsBody = { Preferences: { CurrencyPrefs: { HomeCurrency: { value: 'CAD' }, MultiCurrencyEnabled: true } } };

  it('calls the sandbox preferences endpoint with minorversion 70 and a bearer token, returning homeCurrency + multiCurrencyEnabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(prefsBody), { status: 200 }));

    await expect(quickbooksProvider.fetchRealmSettings(conn())).resolves.toEqual({ homeCurrency: 'CAD', multiCurrencyEnabled: true });

    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('sandbox-quickbooks.api.intuit.com');
    expect(url).toContain('/v3/company/realm123/preferences');
    expect(url).toContain('minorversion=70');
    expect(url).not.toContain('companyinfo');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect((init.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('uses the production host for a production connection', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(prefsBody), { status: 200 }));

    await quickbooksProvider.fetchRealmSettings(conn({ environment: 'production' }));

    expect(String(fetchMock.mock.calls[0]![0])).toContain('https://quickbooks.api.intuit.com');
  });

  it('returns null/null when QBO omits CurrencyPrefs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ Preferences: {} }), { status: 200 }));

    await expect(quickbooksProvider.fetchRealmSettings(conn())).resolves.toEqual({ homeCurrency: null, multiCurrencyEnabled: null });
  });

  it('coerces a non-boolean MultiCurrencyEnabled to null rather than persisting junk', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      Preferences: { CurrencyPrefs: { HomeCurrency: { value: 'USD' }, MultiCurrencyEnabled: 'true' } },
    }), { status: 200 }));

    await expect(quickbooksProvider.fetchRealmSettings(conn())).resolves.toEqual({ homeCurrency: 'USD', multiCurrencyEnabled: null });
  });

  it('throws a SANITIZED typed error on a non-2xx — status and operation only, never the QBO body', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ Fault: { Error: [{ Detail: 'realm 4620816365 customer Acme Ltd' }] } }), { status: 403 }),
    );

    // `.then(onFulfilled, onRejected)` rather than `.catch`: it narrows the type to
    // the error (a bare `.catch` widens to `string | null | Error`) AND fails loudly
    // if the call ever resolves instead of throwing.
    const err = await quickbooksProvider.fetchRealmSettings(conn()).then(
      () => { throw new Error('expected fetchRealmSettings to reject on a non-2xx'); },
      (e: Error & { status?: number; operation?: string; body?: string }) => e,
    );

    expect(err.status).toBe(403);
    expect(err.operation).toBe('fetchRealmSettings');
    // This error is handed to captureException by the OAuth callback, so it must
    // carry no provider payload, no realm id and no token.
    expect(err.body).toBeUndefined();
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain('Acme Ltd');
    expect(err.message).not.toContain('realm123');
    expect(err.message).not.toContain('tok');
  });

  it('rejects when the connection lacks a realmId or an access token', async () => {
    await expect(quickbooksProvider.fetchRealmSettings(conn({ realmId: null }))).rejects.toThrow(/realmId/);
    await expect(quickbooksProvider.fetchRealmSettings(conn({ accessToken: null }))).rejects.toThrow(/access token/);
  });

  it('throws the SAME sanitized error when a 200 is not JSON — the body never reaches telemetry', async () => {
    // Intuit endpoints sit behind proxies/WAFs that can answer 200 with an HTML
    // page. An unguarded response.json() would throw a SyntaxError whose message
    // embeds a snippet of that body, and the OAuth callback hands the error
    // straight to captureException — defeating the non-2xx sanitization.
    const html = '<html><body>Blocked: realm 4620816365 customer Acme Ltd</body></html>';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    );

    const err = await quickbooksProvider.fetchRealmSettings(conn()).then(
      () => { throw new Error('expected fetchRealmSettings to reject on a non-JSON 200'); },
      (e: Error & { status?: number; operation?: string; body?: string }) => e,
    );

    expect(err.status).toBe(200);
    expect(err.operation).toBe('fetchRealmSettings');
    expect(err.body).toBeUndefined();
    const serialized = JSON.stringify({ ...err, message: err.message });
    expect(serialized).not.toContain('Acme Ltd');
    expect(serialized).not.toContain('4620816365');
    expect(serialized).not.toContain('<html>');
    expect(err).not.toBeInstanceOf(SyntaxError);
  });

  it('does not leave the error-path response body unconsumed (undici holds the connection until GC)', async () => {
    const response = new Response(JSON.stringify({ Fault: {} }), { status: 403 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);

    await expect(quickbooksProvider.fetchRealmSettings(conn())).rejects.toThrow();

    // cancel() (or a read) disturbs the stream; an untouched body leaves this false.
    expect(response.bodyUsed).toBe(true);
  });

  it('passes an abort signal so a hung Intuit cannot stall the OAuth callback', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(prefsBody), { status: 200 }));

    await quickbooksProvider.fetchRealmSettings(conn());

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps the preferences deadline running while the body is read', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => stalledBodyResponse(init));

      let settled = false;
      const outcome = quickbooksProvider.fetchRealmSettings(conn())
        .then(() => 'resolved', (e: unknown) => e).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(QBO_PREFERENCES_TIMEOUT_MS + 1);

      expect(settled, 'the preferences read is still waiting on a body that never completes').toBe(true);
      expect(String(((await outcome) as Error).message)).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the preferences request well inside undici\'s ~300s headers timeout', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
        new Promise((_resolve, reject) => {
          (init as RequestInit).signal!.addEventListener('abort', () =>
            reject((init as RequestInit).signal!.reason));
        }),
      );

      const pending = quickbooksProvider.fetchRealmSettings(conn());
      const assertion = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(QBO_PREFERENCES_TIMEOUT_MS + 1);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(QBO_PREFERENCES_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

// --- reconcileChanges (CDC) fixture helpers --------------------------------

/**
 * The CDC fixtures are dated 2026-09-02, but the provider computes QBO's 30-day
 * lookback floor from the real clock, so they aged out on 2026-10-02 and every
 * cursor started tripping the "older than the lookback floor" path. Pin only
 * `Date` to the fixture day; real timers keep the async fetch mocks working.
 */
function pinClockToCdcFixtures() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-02T20:10:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());
}

function cdcResponse(entityBlocks: Record<string, unknown>[], time = '2026-09-02T20:10:00.000Z') {
  return { CDCResponse: [{ QueryResponse: entityBlocks }], time };
}

function qboPayment(overrides: Record<string, unknown> = {}) {
  return {
    Id: '180', SyncToken: '0', TxnDate: '2026-09-02', TotalAmt: 150.0,
    CurrencyRef: { value: 'USD', name: 'United States Dollar' },
    CustomerRef: { value: '58' },
    PaymentMethodRef: { value: '2', name: 'Check' },
    PaymentRefNum: '10441',
    Line: [{ Amount: 150.0, LinkedTxn: [{ TxnId: '145', TxnType: 'Invoice' }] }],
    MetaData: { CreateTime: '2026-09-02T20:04:34-07:00', LastUpdatedTime: '2026-09-02T20:04:34-07:00' },
    ...overrides,
  };
}

describe('reconcileChanges (CDC)', () => {
  pinClockToCdcFixtures();
  it('requests entities=Payment,Invoice with changedSince 5 minutes behind the cursor', async () => {
    const spy = mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 1 }]));
    const since = new Date('2026-09-02T20:00:00.000Z');
    await quickbooksProvider.reconcileChanges(conn(), since);
    const url = String(spy.mock.calls[0]![0]);
    expect(url).toContain('/cdc?entities=Payment%2CInvoice');
    expect(url).toContain(`changedSince=${encodeURIComponent('2026-09-02T19:55:00.000Z')}`);
    expect(url).toContain('minorversion=70');
  });

  it('floors a null cursor at 30 days and never earlier than the connection createdAt', async () => {
    mockFetchJsonOnce(cdcResponse([]));
    const created = new Date(Date.now() - 5 * 24 * 3600_000);
    const spy = vi.mocked(globalThis.fetch);
    await quickbooksProvider.reconcileChanges(conn({ createdAt: created }), null);
    expect(String(spy.mock.calls[0]![0])).toContain(encodeURIComponent(new Date(created.getTime() - QBO_CDC_CURSOR_SLACK_MS).toISOString()));
  });

  it('emits one payment line per Invoice-linked Line, in minor units', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment()] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.payments).toEqual([{
      remoteInvoiceId: '145', remotePaymentId: '180', amountMinor: 15000, currency: 'USD',
      txnDate: '2026-09-02', remotePaymentVersion: '0', paymentMethodName: 'Check', method: 'check', paymentRefNum: '10441',
      breezePaymentId: null,
    }]);
  });

  it('splits one Payment applied across two invoices into two lines', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment({
      TotalAmt: 250.0,
      Line: [
        { Amount: 100.0, LinkedTxn: [{ TxnId: '145', TxnType: 'Invoice' }] },
        { Amount: 150.0, LinkedTxn: [{ TxnId: '146', TxnType: 'Invoice' }] },
      ],
    })] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.payments.map((p) => [p.remoteInvoiceId, p.amountMinor])).toEqual([['145', 10000], ['146', 15000]]);
  });

  it('reports a payment with no Invoice-linked line as UNAPPLIED, never as deleted', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment({
      Line: [{ Amount: 150.0, LinkedTxn: [{ TxnId: '9', TxnType: 'CreditMemo' }] }],
    })] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.payments).toEqual([]);
    // The Payment is ALIVE, it just settles no invoice. Calling it a deletion
    // made the pull clear a Breeze-origin row's remote id, after which the
    // invoice fan-out re-owned the mapping and pushed a SECOND QuickBooks
    // Payment for money that moved once (finding C1).
    expect(cs.unappliedPayments).toEqual(['180']);
    expect(cs.deletedPayments).toEqual([]);
  });

  it('reports a QBO-voided payment (TotalAmt 0, no lines) as UNAPPLIED, not as deleted', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment({ TotalAmt: 0, Line: [] })] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.payments).toEqual([]);
    // QBO never DELETES a Payment on a void — it zeroes it and keeps the row,
    // which is precisely why a delete Breeze still owes it needs the remote id.
    expect(cs.unappliedPayments).toEqual(['180']);
    expect(cs.deletedPayments).toEqual([]);
  });

  it('collects status:"Deleted" Payment and Invoice entities into the deletion lists', async () => {
    mockFetchJsonOnce(cdcResponse([
      { Payment: [{ Id: '181', status: 'Deleted', domain: 'QBO', MetaData: { LastUpdatedTime: '2026-09-02T20:06:00-07:00' } }] },
      { Invoice: [{ Id: '145', status: 'Deleted', domain: 'QBO', MetaData: { LastUpdatedTime: '2026-09-02T20:07:00-07:00' } }] },
    ]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.deletedPayments).toEqual(['181']);
    // `status: "Deleted"` is the ONLY thing that reaches the deletion list.
    expect(cs.unappliedPayments).toEqual([]);
    expect(cs.deletedInvoices).toEqual(['145']);
  });

  it('treats a zero-balance Invoice with a "Voided" PrivateNote as a deletion (QBO does not mark it status:"Deleted")', async () => {
    mockFetchJsonOnce(cdcResponse([{ Invoice: [{
      Id: '146', TotalAmt: 0, Balance: 0, PrivateNote: 'Voided on 2026-09-02',
      MetaData: { LastUpdatedTime: '2026-09-02T20:08:00-07:00' },
    }] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.deletedInvoices).toEqual(['146']);
  });

  it('does NOT treat a normal zero-balance-but-not-voided Invoice as deleted', async () => {
    mockFetchJsonOnce(cdcResponse([{ Invoice: [{
      Id: '147', TotalAmt: 0, Balance: 0,
      MetaData: { LastUpdatedTime: '2026-09-02T20:09:00-07:00' },
    }] }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.deletedInvoices).toEqual([]);
  });

  // --- overflow: /query backfill (final-review finding A) -------------------
  //
  // QBO's /cdc takes only `changedSince`, so the pre-review window-halving
  // re-issued a BYTE-IDENTICAL request and could never resolve an overflow.
  // The overflowing entity is now paged through /query instead.

  it('pages the overflowing entity through /query instead of re-issuing the identical CDC request', async () => {
    const since = new Date('2026-09-02T20:00:00.000Z');
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(
        cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 2 }]),
      ))
      .mockResolvedValueOnce(jsonResponse({
        QueryResponse: { Payment: [qboPayment(), qboPayment({ Id: '182' })] },
        time: '2026-09-02T20:11:00.000Z',
      }));

    const cs = await quickbooksProvider.reconcileChanges(conn(), since);

    expect(spy).toHaveBeenCalledTimes(2);
    const queryUrl = decodeURIComponent(String(spy.mock.calls[1]![0]));
    expect(queryUrl).toContain('/query?query=');
    expect(queryUrl).toContain(
      "select * from Payment where MetaData.LastUpdatedTime >= '2026-09-02T19:55:00.000Z'"
      + ' orderby MetaData.LastUpdatedTime startposition 1 maxresults 1000',
    );
    expect(cs.payments.map((p) => p.remotePaymentId).sort()).toEqual(['180', '182']);
    expect(cs.overflowed).toBe(false);
  });

  it('keeps paging /query until a short page, and de-duplicates against the CDC rows by Id', async () => {
    const fullPage = Array.from({ length: 1000 }, (_, i) => qboPayment({ Id: String(2000 + i) }));
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(
        cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 1500 }]),
      ))
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: { Payment: fullPage } }))
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: { Payment: [qboPayment()] } }));

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    expect(spy).toHaveBeenCalledTimes(3);
    expect(decodeURIComponent(String(spy.mock.calls[2]![0]))).toContain('startposition 1001');
    // 1000 query rows + payment 180 exactly once (query row wins over the CDC row).
    expect(cs.payments).toHaveLength(1001);
    expect(cs.payments.filter((p) => p.remotePaymentId === '180')).toHaveLength(1);
    expect(cs.overflowed).toBe(false);
  });

  it('reports overflowed:true when the /query backfill itself fails, keeping the CDC rows', async () => {
    captureExceptionMock.mockClear();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('unexpected extra fetch() call — this test only mocks 2 responses');
    });
    spy
      .mockResolvedValueOnce(jsonResponse(
        cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 2 }]),
      ))
      .mockResolvedValueOnce(jsonResponse({ Fault: { Error: [{ Detail: 'realm secrets' }] } }, 500));

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    expect(cs.overflowed).toBe(true);
    expect(cs.payments.map((p) => p.remotePaymentId)).toEqual(['180']);
    // #5193: `op` and `entity` have no allowlisted equivalent and must be
    // dropped, not just `service` left correct — assert the exact key set so
    // this fails if either one is reintroduced.
    expect(Object.keys(captureExceptionMock.mock.calls[0]![2] ?? {})).toEqual(['service']);
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      service: 'quickbooksProvider',
    });
  });

  it('reports the page-cap error via captureException with allowlisted tags when a /query backfill never resolves', async () => {
    captureExceptionMock.mockClear();
    const fullPage = Array.from({ length: 1000 }, (_, i) => qboPayment({ Id: String(3000 + i) }));
    let queryCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: RequestInfo | URL) => {
      if (String(url).includes('/query?query=')) {
        queryCalls++;
        return jsonResponse({ QueryResponse: { Payment: fullPage } });
      }
      return jsonResponse(
        cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 100_000 }]),
      );
    });

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    // QBO_CDC_QUERY_MAX_PAGES: the loop gives up after this many full pages
    // without ever seeing a short (final) one.
    expect(queryCalls).toBe(50);
    expect(cs.overflowed).toBe(true);
    // Exactly one report: no per-page fetch throws in this test, so the only
    // captureException is the page-cap giveup itself.
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    const pageCapCall = captureExceptionMock.mock.calls[0]!;
    expect(String(pageCapCall[0])).toContain('exceeded');
    // #5193: `op` and `entity` have no allowlisted equivalent and must be
    // dropped, not just `service` left correct — assert the exact key set so
    // this fails if either one is reintroduced.
    expect(Object.keys(pageCapCall[2] ?? {})).toEqual(['service']);
    expect(pageCapCall[2]).toMatchObject({ service: 'quickbooksProvider' });
  });

  it('backfills an overflowing Invoice block through /query and keeps the CDC deletion lists', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(cdcResponse([{
        Invoice: [{ Id: '145', status: 'Deleted' }],
        startPosition: 1, maxResults: 1, totalCount: 2,
      }])))
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: { Invoice: [
        { Id: '146', TotalAmt: 0, Balance: 0, PrivateNote: 'Voided on 2026-09-02' },
        { Id: '147', TotalAmt: 90, Balance: 90 },
      ] } }));

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    expect(decodeURIComponent(String(spy.mock.calls[1]![0]))).toContain('select * from Invoice where');
    // The CDC deletion survives: /query never returns deleted entities.
    expect(cs.deletedInvoices.sort()).toEqual(['145', '146']);
    expect(cs.overflowed).toBe(false);
  });

  it('RESURRECTS a payment the truncated CDC list called deleted when /query still returns it', async () => {
    // The CDC list is truncated, so its DELETION entries are as unreliable as
    // its change entries — and `/query` never returns a deleted entity, so a row
    // it DOES return is alive whatever CDC said. Without this arm the pull would
    // reverse a live Payment: delete the Breeze `invoice_payments` row and
    // recompute the invoice against money that never stopped existing.
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(cdcResponse([{
        Payment: [{ Id: '180', status: 'Deleted' }],
        startPosition: 1, maxResults: 1, totalCount: 2,
      }])))
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: { Payment: [qboPayment({ Id: '180' })] } }));

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    expect(spy).toHaveBeenCalledTimes(2);
    expect(cs.deletedPayments).toEqual([]); // resurrected
    expect(cs.payments.map((p) => p.remotePaymentId)).toEqual(['180']);
    expect(cs.overflowed).toBe(false);
  });

  it('re-buckets unapplied payments both ways when the /query backfill covers them', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(cdcResponse([{
        Payment: [
          // Unapplied at CDC read time...
          qboPayment({ Id: '180', TotalAmt: 0, Line: [] }),
          // ...and applied at CDC read time.
          qboPayment({ Id: '182' }),
        ],
        startPosition: 1, maxResults: 2, totalCount: 5,
      }])))
      .mockResolvedValueOnce(jsonResponse({ QueryResponse: { Payment: [
        // /query is AUTHORITATIVE: 180 has since been re-applied...
        qboPayment({ Id: '180' }),
        // ...and 182 has since been unapplied.
        qboPayment({ Id: '182', TotalAmt: 0, Line: [] }),
      ] } }));

    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z'));

    expect(spy).toHaveBeenCalledTimes(2);
    expect(cs.payments.map((p) => p.remotePaymentId)).toEqual(['180']);
    expect(cs.unappliedPayments).toEqual(['182']);
    expect(cs.deletedPayments).toEqual([]);
    expect(cs.overflowed).toBe(false);
  });

  // --- stale cursor past the 30-day floor (finding H) ----------------------

  it('warns and captures ONCE when the stored cursor is older than the 30-day CDC floor', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    captureExceptionMock.mockClear();
    mockFetchJsonOnce(cdcResponse([]));
    const ancient = new Date(Date.now() - 45 * 24 * 3600_000);

    await quickbooksProvider.reconcileChanges(conn(), ancient);

    // The floor SILENTLY moved the window forward — everything between the
    // stored cursor and the floor is unreadable and will never be swept.
    expect(warnSpy).toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(String(captureExceptionMock.mock.calls[0]![0])).toMatch(/30-day/);
    // #5193: tag keys must be the allowlisted snake_case names (`op` and
    // `skippedDays` have no allowlisted equivalent and are silently dropped).
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      service: 'quickbooksProvider',
      accounting_connection_id: 'c1',
    });
    warnSpy.mockRestore();
  });

  it('says nothing when the stored cursor is inside the lookback window', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    captureExceptionMock.mockClear();
    mockFetchJsonOnce(cdcResponse([]));

    await quickbooksProvider.reconcileChanges(conn(), new Date(Date.now() - 2 * 3600_000));

    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('says nothing on a FIRST run (null cursor is not a skipped range)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    captureExceptionMock.mockClear();
    mockFetchJsonOnce(cdcResponse([]));

    await quickbooksProvider.reconcileChanges(conn(), null);

    expect(captureExceptionMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('leaves overflowed false on an ordinary, non-truncated window', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 1 }]));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.overflowed).toBe(false);
  });

  it('never leaks a raw QBO fault body on failure', async () => {
    const faultBody = { Fault: { Error: [{ Detail: 'realm secrets' }] } };
    // Two reconcileChanges() calls below == two fetch() calls. A base
    // mockImplementation that throws (rather than falling through to the real
    // `fetch`) turns any THIRD, unmocked call into a loud test failure instead
    // of a silent outbound request to sandbox-quickbooks.api.intuit.com.
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('unexpected extra fetch() call — this test only mocks 2 responses');
    });
    spy
      .mockResolvedValueOnce(jsonResponse(faultBody, 500))
      .mockResolvedValueOnce(jsonResponse(faultBody, 500));

    await expect(quickbooksProvider.reconcileChanges(conn(), new Date())).rejects.toThrow(/QuickBooks change data capture failed with 500/);
    await expect(quickbooksProvider.reconcileChanges(conn(), new Date())).rejects.not.toThrow(/realm secrets/);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('uses the CDC response\'s server time as the cursor when present (spec: "the response\'s server time, not ours")', async () => {
    mockFetchJsonOnce(cdcResponse([{ Payment: [qboPayment()] }], '2026-09-02T20:10:00.000Z'));
    const cs = await quickbooksProvider.reconcileChanges(conn(), new Date());
    expect(cs.cursor).toEqual(new Date('2026-09-02T20:10:00.000Z'));
  });

  it('falls back to the local clock when the CDC response omits or fails to parse `time`', async () => {
    vi.useFakeTimers();
    try {
      const fixedNow = new Date('2026-09-02T21:00:00.000Z');
      vi.setSystemTime(fixedNow);
      mockFetchJsonOnce({ CDCResponse: [{ QueryResponse: [{ Payment: [qboPayment()] }] }] }); // no top-level `time`
      const cs = await quickbooksProvider.reconcileChanges(conn(), new Date(fixedNow.getTime() - 3600_000));
      expect(cs.cursor).toEqual(fixedNow);
    } finally {
      vi.useRealTimers();
    }
  });
});

function paymentPayload(overrides: Partial<AccountingPaymentPayload> = {}): AccountingPaymentPayload {
  return {
    invoicePaymentId: '0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
    remoteCustomerId: '55', remoteInvoiceId: '145',
    amount: '107.00', currencyCode: 'USD', txnDate: '2026-09-02',
    reference: 'ch_123', marker: 'Breeze payment 0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
    pushGeneration: 0,
    ...overrides,
  };
}

describe('createPayment', () => {
  it.each([
    ['1234.56', 1234.56],
    ['0.05', 0.05],
    ['107.00', 107],
  ])('sends %s as an exact TotalAmt and Line Amount', async (amount, expected) => {
    // The wire amount IS the money. A rounding or parsing slip here posts the
    // wrong cash against a customer's invoice and nothing downstream would
    // notice — the mapping stamps `synced` either way. `0.05` catches a
    // minor-unit slip, `1234.56` a float-formatting one.
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '181', SyncToken: '0' } }));

    await quickbooksProvider.createPayment(conn(), paymentPayload({ amount }));

    const body = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body));
    expect(body.TotalAmt).toBe(expected);
    expect(body.Line).toHaveLength(1);
    expect(body.Line[0].Amount).toBe(expected);
    // The two must never disagree: QuickBooks accepts an over-applied Payment
    // and silently leaves the difference as an unapplied credit.
    expect(body.Line[0].Amount).toBe(body.TotalAmt);
  });

  it('posts a Payment applied to the invoice, with requestid, PrivateNote and no CurrencyRef', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '181', SyncToken: '0' } }));

    const ref = await quickbooksProvider.createPayment(conn(), paymentPayload());

    expect(ref).toEqual({ id: '181', remoteVersion: '0' });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect((init as RequestInit).method).toBe('POST');
    expect(String(url)).toContain('/v3/company/realm123/payment?minorversion=70');
    // Deterministic per Breeze payment: a network-level retry of a create that
    // actually landed must return the ORIGINAL Payment, not mint a second one.
    // Generation 0 (every row that predates the generation column, and every
    // first push) keeps the BARE id — unchanged wire behaviour.
    expect(String(url)).toMatch(/requestid=0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b$/);
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body).toEqual({
      CustomerRef: { value: '55' },
      TotalAmt: 107,
      TxnDate: '2026-09-02',
      PaymentRefNum: 'ch_123',
      PrivateNote: 'Breeze payment 0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
      Line: [{ Amount: 107, LinkedTxn: [{ TxnId: '145', TxnType: 'Invoice' }] }],
    });
    // Explicitly absent (spec decision 8 + the CurrencyRef rule pushInvoice follows).
    expect(body).not.toHaveProperty('CurrencyRef');
    expect(body).not.toHaveProperty('DepositToAccountRef');
    expect(body).not.toHaveProperty('PaymentMethodRef');
  });

  it('suffixes the requestid with the push generation once the mapping has been re-owned', async () => {
    // QuickBooks replays the ORIGINAL create response for a requestid for 24h.
    // After somebody deletes the Breeze-created Payment in QuickBooks, the
    // fan-out re-owns the mapping and bumps its generation; without a NEW
    // requestid the replay hands back the id of the Payment that no longer
    // exists and the mapping is stamped synced against nothing.
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '190', SyncToken: '0' } }));

    await quickbooksProvider.createPayment(conn(), paymentPayload({ pushGeneration: 2 }));

    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).toContain('requestid=0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b%3Ag2');
    // The adoption marker is generation-FREE: the pull matches Payments on it.
    const body = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body));
    expect(body.PrivateNote).toBe('Breeze payment 0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b');
  });

  it('omits PaymentRefNum entirely when there is no reference', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '182', SyncToken: '0' } }));
    await quickbooksProvider.createPayment(conn(), paymentPayload({ reference: null }));
    const body = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body));
    expect('PaymentRefNum' in body).toBe(false);
  });

  it('throws when the response carries no Id', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ Payment: {} }));
    await expect(quickbooksProvider.createPayment(conn(), paymentPayload()))
      .rejects.toThrow(/missing an Id/);
  });
});

describe('deletePayment', () => {
  it('posts operation=delete with the known SyncToken', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));

    const result = await quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' });

    expect(result).toBe('deleted');
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('payment?operation=delete&minorversion=70');
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).method).toBe('POST');
    expect(JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body)))
      .toEqual({ Id: '181', SyncToken: '3' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an empty body', {}],
    ['a Payment with neither an Id nor a Deleted status', { Payment: {} }],
    // The two the AND let through: each carries ONE of the two signals.
    ['a Payment with an Id but no Deleted status', { Payment: { Id: '181' } }],
    ['a Payment with an Id and a non-Deleted status', { Payment: { Id: '181', status: 'Pending' } }],
    ['a Deleted status with no Id', { Payment: { status: 'Deleted' } }],
  ])('refuses to report success on a 2xx with %s', async (_label, body) => {
    // The guard read `!Id && status !== 'Deleted'` — an AND, so a body carrying
    // an Id but no `Deleted` status (or vice versa) passed. Its own comment says
    // a 2xx that does not actually confirm the delete must not be success, and
    // that is an OR: BOTH signals have to be absent before Breeze believes it.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .rejects.toThrow(/did not confirm deletion/);
  });

  it('accepts a 2xx that confirms with an Id AND a Deleted status', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('deleted');
  });

  it('treats an Object Not Found fault as success — the desired end state already holds', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }),
      { status: 400 },
    ));
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('already_absent');
  });

  it('still re-reads the SyncToken when the fault code sits PAST the 500-char body cap', async () => {
    // `qboRequest` truncates `body` to 500 chars for storage, and the
    // classifiers used to regex that truncated text — so a fault whose code sat
    // behind a long `Detail` read as "not a stale object", the re-read never
    // fired, and the delete failed permanently on a fault designed to be
    // retried. The classification is taken from the FULL text.
    const padded = JSON.stringify({
      Fault: { Error: [{ Detail: 'D'.repeat(900), code: '5010', Message: 'Stale Object Error' }] },
    });
    expect(padded.indexOf('5010')).toBeGreaterThan(500); // the fixture is the point
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(padded, { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '7' } }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('deleted');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('classifies a CODE-only fault (no Message) as already_absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '610' }] } }), { status: 400 },
    ));
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('already_absent');
  });

  it('classifies a MESSAGE-only fault (no code) as already_absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ Message: 'Object Not Found' }] } }), { status: 400 },
    ));
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('already_absent');
  });

  it('classifies a MESSAGE-only stale fault (no code) and re-reads the token', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ Message: 'Stale Object Error' }] } }), { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '7' } }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('deleted');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('re-reads the SyncToken ONCE on a stale-object fault and retries the delete', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '7' } }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('deleted');

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(String(fetchSpy.mock.calls[1]![0])).toContain('payment/181?minorversion=70');
    // The SyncToken re-read is a plain GET — the provider must never send
    // `method: 'POST'` for it (that would be a second, unintended delete).
    expect((fetchSpy.mock.calls[1]![1] as RequestInit | undefined)?.method).not.toBe('POST');
    expect(JSON.parse(String((fetchSpy.mock.calls[2]![1] as RequestInit).body)))
      .toEqual({ Id: '181', SyncToken: '7' });
  });

  it('gives up after ONE stale retry so a token war cannot loop', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ Fault: { Error: [{ code: '5010' }] } }), { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '7' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ Fault: { Error: [{ code: '5010' }] } }), { status: 400 }));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .rejects.toMatchObject({ status: 400 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('reads a fresh SyncToken first when Breeze holds none', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '2' } }))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', status: 'Deleted' } }));
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: null }))
      .resolves.toBe('deleted');
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('payment/181?minorversion=70');
    // The delete must carry the token the READ returned. Sending anything else
    // (or nothing) earns a 5010 at best and, on the retry path, a delete of the
    // wrong revision at worst.
    expect(JSON.parse(String((fetchSpy.mock.calls[1]![1] as RequestInit).body)))
      .toEqual({ Id: '181', SyncToken: '2' });
  });

  it('reports already_absent when the null-token READ says the Payment is gone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }), { status: 400 },
    ));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: null }))
      .resolves.toBe('already_absent');
    // Exactly one call: the read answered, so no delete was ever attempted.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports already_absent when the STALE-PATH re-read says the Payment is gone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }), { status: 400 },
      ))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }), { status: 400 },
      ));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('already_absent');
    // Delete, re-read — and NO third call: somebody removed it between the two.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('reports already_absent when the RETRIED delete says the Payment is gone', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }), { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181', SyncToken: '7' } }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }), { status: 400 },
      ));

    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .resolves.toBe('already_absent');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('throws — rather than reporting already_absent — when a 2xx read carries no SyncToken (no held token)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181' } })); // no SyncToken
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: null }))
      .rejects.toThrow(/no SyncToken/);
    // The malformed read must never be treated as "go ahead and delete" —
    // no second (delete) request should have been issued.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('throws — rather than reporting already_absent — when a 2xx read carries no SyncToken (stale-retry path)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ Payment: { Id: '181' } })); // no SyncToken
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .rejects.toThrow(/no SyncToken/);
    // Malformed read after the stale fault must not trigger a second delete attempt.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('propagates an unrelated fault as a rejection — it is NOT classified already_absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ Fault: { Error: [{ code: '6240', Message: 'Invalid Reference Id' }] } }),
      { status: 400 },
    ));
    await expect(quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe('mapQboCdcPayment PrivateNote marker', () => {
  it('parses a Breeze-authored note onto the change-set line', async () => {
    const line = mapQboCdcPayment({
      Id: '181', SyncToken: '0', TxnDate: '2026-09-02', TotalAmt: 107,
      PrivateNote: 'Breeze payment 0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
      Line: [{ Amount: 107, LinkedTxn: [{ TxnId: '145', TxnType: 'Invoice' }] }],
    }, conn());
    expect(line[0]!.breezePaymentId).toBe('0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b');
  });

  it('leaves breezePaymentId null for an operator-authored note', () => {
    const line = mapQboCdcPayment({
      Id: '182', SyncToken: '0', TxnDate: '2026-09-02', TotalAmt: 50,
      PrivateNote: 'cheque dropped off at reception',
      Line: [{ Amount: 50, LinkedTxn: [{ TxnId: '145', TxnType: 'Invoice' }] }],
    }, conn());
    expect(line[0]!.breezePaymentId).toBeNull();
  });
});

describe('rate limiting (Xero W01)', () => {
  it('every API call goes through the connection\'s call slot with the QBO limits', async () => {
    // Cleared first: a call recorded by an earlier test must not satisfy this one.
    slotMock.mockClear();
    mockFetchJsonOnce({ QueryResponse: { Customer: [] } });
    await quickbooksProvider.listRemoteCustomers(conn());
    expect(slotMock).toHaveBeenCalledTimes(1);
    expect(slotMock).toHaveBeenCalledWith('quickbooks', quickbooksProvider.limits.rate, 'c1', expect.any(Function));
  });

  it('a 429 is rate_limited with Retry-After honoured, and is the PROVIDER\'s throttle (F1)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }));
    const err = await quickbooksProvider.listRemoteCustomers(conn()).catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 30_000, status: 429, throttleSource: 'provider' });
  });

  it('a limiter refusal passes through the boundary with its LOCAL source intact (F1)', async () => {
    const local = new AccountingProviderError({
      kind: 'rate_limited', provider: 'quickbooks', operation: 'accounting call slot (per connection)', retryAfterMs: 2_000, throttleSource: 'local',
    });
    slotMock.mockImplementationOnce(async () => { throw local; });
    const err = await quickbooksProvider.listRemoteCustomers(conn()).catch((e) => e);
    expect(err).toBe(local);
    expect(err.throttleSource).toBe('local');
  });

  it('a 429 without Retry-After waits 60s', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', { status: 429 }));
    const err = await quickbooksProvider.listRemoteCustomers(conn()).catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 60_000 });
  });
});

describe('rate limiting — slot coverage, refusal pass-through and catch audit (Xero W01, Task 13)', () => {
  pinClockToCdcFixtures();
  const refusal = () => new AccountingProviderError({
    kind: 'rate_limited', provider: 'quickbooks', operation: 'accounting call slot (concurrency)',
    message: 'Accounting provider rate limit reached (concurrency); retrying automatically', retryAfterMs: 2_000,
  });
  const prefsBody = { Preferences: { CurrencyPrefs: { HomeCurrency: { value: 'CAD' }, MultiCurrencyEnabled: true } } };
  const passthrough = (_p: unknown, _s: unknown, _c: unknown, fn: () => unknown) => fn();
  const customer = { organizationId: 'org-1', displayName: 'Acme', billingEmail: null, taxId: null, currencyCode: 'USD' };
  const staleFault = { Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } };

  afterEach(() => {
    slotMock.mockReset();
    slotMock.mockImplementation(passthrough);
  });

  it('fetchRealmSettings (its own fetch, not qboRequest) also takes the call slot', async () => {
    slotMock.mockClear();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(prefsBody), { status: 200 }));
    await quickbooksProvider.fetchRealmSettings(conn());
    expect(slotMock).toHaveBeenCalledTimes(1);
    expect(slotMock).toHaveBeenCalledWith('quickbooks', quickbooksProvider.limits.rate, 'c1', expect.any(Function));
  });

  it('a limiter refusal on fetchRealmSettings rejects as rate_limited without calling Intuit', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    slotMock.mockImplementationOnce(async () => { throw refusal(); });
    const err = await quickbooksProvider.fetchRealmSettings(conn()).catch((e) => e);
    expect(err).toBeInstanceOf(AccountingProviderError);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 2_000 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the token endpoint (exchangeCode / refresh) stays OUTSIDE the slot', async () => {
    slotMock.mockClear();
    const tokenBody = { access_token: 'a', refresh_token: 'r', expires_in: 3600, x_refresh_token_expires_in: 8_640_000 };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(tokenBody), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ CompanyInfo: { Id: '1' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(tokenBody), { status: 200 }));
    await quickbooksProvider.exchangeCode('code', '9130000000000123');
    await quickbooksProvider.refresh('r');
    expect(slotMock).not.toHaveBeenCalled();
  });

  it('a limiter refusal passes through the boundary unchanged (same instance, not re-classified)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const r = refusal();
    slotMock.mockImplementationOnce(async () => { throw r; });
    const err = await quickbooksProvider.listRemoteCustomers(conn()).catch((e) => e);
    expect(err).toBe(r);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('slots are leaf-level: one per HTTP round trip, never nested (mapped push that re-reads a stale SyncToken)', async () => {
    let depth = 0;
    let maxDepth = 0;
    slotMock.mockReset();
    slotMock.mockImplementation(async (_p: unknown, _s: unknown, _c: unknown, fn: () => unknown) => {
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
      try { return await fn(); } finally { depth -= 1; }
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(staleFault, 400))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { SyncToken: '9' } }))
      .mockResolvedValueOnce(jsonResponse({ Invoice: { Id: '145', SyncToken: '10' } }));
    await quickbooksProvider.pushInvoice(
      conn(), invoicePayload({ mapping: { remoteEntityId: '145', remoteSyncToken: '3' } }) as never, [],
    );
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(slotMock).toHaveBeenCalledTimes(3);
    expect(maxDepth).toBe(1);
  });

  // P5 catch audit: the CDC overflow backfill catch was the one catch that
  // turned ANY error into a fallback (`overflowed: true`, CDC rows returned).
  it('a limiter refusal during the CDC overflow backfill propagates instead of degrading to overflowed', async () => {
    captureExceptionMock.mockClear();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(
      cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 2 }]),
    ));
    slotMock
      .mockImplementationOnce(passthrough)
      .mockImplementationOnce(async () => { throw refusal(); });
    const err = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z')).catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 2_000 });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a QBO 429 during the CDC overflow backfill propagates as rate_limited', async () => {
    captureExceptionMock.mockClear();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(cdcResponse([{ Payment: [qboPayment()], startPosition: 1, maxResults: 1, totalCount: 2 }])))
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '12' } }));
    const err = await quickbooksProvider.reconcileChanges(conn(), new Date('2026-09-02T20:00:00.000Z')).catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAfterMs: 12_000, status: 429 });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a limiter refusal on the stale-token re-read of a mapped Customer propagates (no second write)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(staleFault, 400));
    slotMock
      .mockImplementationOnce(passthrough)
      .mockImplementationOnce(async () => { throw refusal(); });
    const err = await quickbooksProvider.upsertCustomer(conn(), customer, { remoteEntityId: '12', remoteSyncToken: '7' })
      .catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('a limiter refusal on deletePayment is never read as already_absent', async () => {
    slotMock.mockImplementationOnce(async () => { throw refusal(); });
    const err = await quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }).catch((e) => e);
    expect(err).toMatchObject({ kind: 'rate_limited' });
  });

  // Defence in depth: the 610/5010 detectors fall back to regexing the stored
  // body, so a throttle reply that happened to mention either must still be a
  // throttle — never `already_absent`, never a SyncToken re-read.
  it('a 429 whose body mentions 610 / 5010 is still rate_limited (no already_absent, no re-read)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }, 429));
    const del = await quickbooksProvider.deletePayment(conn(), { remotePaymentId: '181', remoteVersion: '3' }).catch((e) => e);
    expect(del).toMatchObject({ kind: 'rate_limited', status: 429 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockReset();
    fetchSpy.mockResolvedValueOnce(jsonResponse(staleFault, 429));
    const up = await quickbooksProvider.upsertCustomer(conn(), customer, { remoteEntityId: '12', remoteSyncToken: '7' })
      .catch((e) => e);
    expect(up).toMatchObject({ kind: 'rate_limited', status: 429 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});


describe('QuickBooks processing fee entries',()=>{
it.each(['receipt','refund'] as const)('posts a non-taxable fee %s using one stable operation',async direction=>{
  const entry={operationId:'75c63cda-0d5c-41dc-978b-97efdd340abf',remoteCustomerId:'customer-1',amount:'1.50',
    currencyCode:'USD',txnDate:'2026-10-01',direction,incomeRef:'fee-item',bankAccountRef:'bank-1',exemptTaxCodeRef:null,
    firstSubmittedAt:new Date().toISOString()};
  const entity=direction==='receipt'?'SalesReceipt':'RefundReceipt';
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(jsonResponse({QueryResponse:{}}))
    .mockResolvedValueOnce(jsonResponse({[entity]:{Id:'fee-1',SyncToken:'0'}}));
  expect(await quickbooksProvider.postFeeEntry(conn({homeCurrency:'USD'}),entry)).toEqual({id:'fee-1',remoteVersion:'0'});
  const [url,init]=fetcher.mock.calls[1]!;
  expect(String(url)).toContain(`requestid=${entry.operationId}`);
  const body=JSON.parse(init!.body as string);
  expect(body.CustomerRef).toEqual({value:'customer-1'});
  expect(body.DepositToAccountRef).toEqual({value:'bank-1'});
  expect(body.Line).toEqual([{Amount:1.5,DetailType:'SalesItemLineDetail',Description:'Payment processing fee',
    SalesItemLineDetail:{ItemRef:{value:'fee-item'},Qty:1,UnitPrice:1.5,TaxCodeRef:{value:'NON'}}}]);
  expect(body).not.toHaveProperty('LinkedTxn');
});
it('adopts a fee after remote success without another create',async()=>{
  const entry={operationId:'75c63cda-0d5c-41dc-978b-97efdd340abf',remoteCustomerId:'customer-1',amount:'1.50',currencyCode:'USD',
    txnDate:'2026-10-01',direction:'receipt' as const,incomeRef:'fee-item',bankAccountRef:null,exemptTaxCodeRef:null,
    firstSubmittedAt:'2020-01-01T00:00:00Z'};
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(jsonResponse({QueryResponse:{SalesReceipt:[{
    Id:'fee-1',SyncToken:'0',PrivateNote:`Breeze fee ${entry.operationId}`,TotalAmt:1.5,CustomerRef:{value:'customer-1'},CurrencyRef:{value:'USD'},
  }]}}));
  expect((await quickbooksProvider.postFeeEntry(conn({homeCurrency:'USD'}),entry)).id).toBe('fee-1');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(['receipt','refund'] as const)('refuses a fee %s submission without a frozen payment account',async direction=>{
  const entry={operationId:'75c63cda-0d5c-41dc-978b-97efdd340abf',remoteCustomerId:'customer-1',amount:'1.50',
    currencyCode:'USD',txnDate:'2026-10-01',direction,incomeRef:'fee-item',bankAccountRef:null,exemptTaxCodeRef:null,
    firstSubmittedAt:new Date().toISOString()};
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(jsonResponse({QueryResponse:{}}));
  await expect(quickbooksProvider.postFeeEntry(conn({homeCurrency:'USD'}),entry)).rejects.toMatchObject({
    kind:'validation',message:expect.stringContaining('payment account'),
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]![1]?.method ?? 'GET').toBe('GET');
});

});

// #15344: a create whose outcome nobody recorded is looked up before it is repeated.
describe('an invoice whose earlier create may have landed', () => {
  const query = (rows: unknown[] | null) => new Response(JSON.stringify(rows ? { QueryResponse: { Invoice: rows } } : { time: 'now' }), { status: 200 });
  const payload = () => invoicePayload();
  const mine = (over: Record<string, unknown> = {}) => ({
    Id: '310', SyncToken: '4', DocNumber: payload().docNumber, CustomerRef: { value: payload().customerRef.id }, TotalAmt: 107, Balance: 107,
    TxnTaxDetail: { TotalTax: 7 }, ...over,
  });
  type Earlier = NonNullable<AccountingInvoicePushHooks['earlierCreate']>;
  const push = (over: Partial<Earlier> = {}, hooks: AccountingInvoicePushHooks = {}) =>
    quickbooksProvider.pushInvoice(conn(), payload(), [], { ...hooks, earlierCreate: { expired: false, automatic: false, asked: false, ...over } });
  const hint = (over: Partial<RemoteInvoiceHint> = {}): RemoteInvoiceHint => ({
    docNumber: payload().docNumber, customerId: payload().customerRef.id, currencyCode: 'USD', subtotal: payload().subtotal, txnDate: payload().txnDate,
    linkedElsewhere: async () => new Set<string>(), ...over,
  });
  const created = () => new Response(JSON.stringify({ Invoice: { Id: '311', SyncToken: '0' } }), { status: 200 });
  const fault = (code: string, Message: string, status = 400) => new Response(JSON.stringify({ Fault: { Error: [{ code, Message }] } }), { status });
  const methods = (fetchMock: { mock: { calls: unknown[][] } }) => fetchMock.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? 'GET');
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('is adopted as it stands: one read, no write', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([mine()]));
    await expect(push()).resolves.toMatchObject({ id: '310', remoteVersion: '4', remoteTotal: '107.00', remoteTaxTotal: '7.00' });
    expect(methods(fetchMock)).toEqual(['GET']);
  });
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['another tax', { TotalAmt: 107.01, TxnTaxDetail: { TotalTax: 7.01 } }, { remoteTotal: '107.01', remoteTaxTotal: '7.01' }],
    ['no tax at all', { TotalAmt: 100, TxnTaxDetail: undefined }, { remoteTotal: '100.00' }],
    ['prices with tax in them', { TotalAmt: 100, TxnTaxDetail: { TotalTax: 6.54 }, GlobalTaxCalculation: 'TaxInclusive' }, { remoteTotal: '100.00' }],
  ])('is adopted when QuickBooks worked out %s, and the difference is reported', async (_name, over, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([mine(over)]));
    await expect(push()).resolves.toMatchObject({ id: '310', ...expected });
  });
  it('is created when the books do not have it', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([])).mockResolvedValueOnce(created());
    await expect(push()).resolves.toMatchObject({ id: '311' });
    expect(methods(fetchMock)).toEqual(['GET', 'POST']);
  });
  it.each<[string, unknown[] | null, Record<string, unknown>]>([
    ['another amount', [mine({ TotalAmt: 250 })], { kind: 'validation', providerCode: 'remote_unclear' }],
    ['another currency', [mine({ CurrencyRef: { value: 'CAD' } })], { kind: 'validation', providerCode: 'remote_unclear' }],
    ['two invoices with the number', [mine(), mine({ Id: '312' })], { kind: 'validation', providerCode: 'remote_unclear' }],
    ['a voided one', [mine({ TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' })], { kind: 'not_found', providerCode: 'remote_missing' }],
    ['an answer that is not a query answer', null, { kind: 'transient' }],
  ])('%s: refused, and nothing is created', async (_name, rows, error) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query(rows));
    await expect(push()).rejects.toMatchObject(error);
    expect(methods(fetchMock)).toEqual(['GET']);
  });
  const stranger = () => mine({ Id: '7', CustomerRef: { value: 'somebody-else' }, TotalAmt: 9, TxnTaxDetail: undefined });
  const factsOf = async (result: Promise<unknown>) => (await result.then(() => null, (e: { facts?: AccountingPushQuestionFacts }) => e.facts)) ?? null;
  const duplicate = () => fault('6140', 'Duplicate Document Number Error');
  it('the number on another customer: our day is read as well, and a person decides', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([stranger()])).mockResolvedValueOnce(query([mine({ DocNumber: '1043' })]));
    expect(await factsOf(push())).toMatchObject({ kind: 'taken', canCreate: true, found: [
      { remoteId: '7', role: 'other_customer', canLink: false }, { remoteId: '310', number: '1043', role: 'candidate', canLink: true },
    ] });
    expect(methods(fetchMock)).toEqual(['GET', 'GET']);
    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get('query'))
      .toBe(`select * from Invoice where CustomerRef = '${payload().customerRef.id}' and TxnDate = '${payload().txnDate}' maxresults 100`);
  });
  it('an invoice that belongs to another Breeze invoice is not ours, whatever else matches', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([mine()])).mockResolvedValueOnce(query([]));
    expect(await factsOf(push({}, { linkedElsewhere: async (ids) => new Set(ids) }))).toMatchObject({ kind: 'taken', found: [{ role: 'other_invoice', canLink: false }] });
  });
  it('too old to repeat and not in the books: an automatic push asks, and a person who pushes gets a new one', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([])).mockResolvedValueOnce(query([]));
    expect(await factsOf(push({ expired: true, automatic: true }))).toMatchObject({ kind: 'absent', found: [], canCreate: true });
    expect(methods(fetchMock)).toEqual(['GET', 'GET']);
    fetchMock.mockReset().mockResolvedValueOnce(query([])).mockResolvedValueOnce(query([])).mockResolvedValueOnce(created());
    await expect(push({ expired: true })).resolves.toMatchObject({ id: '311' });
  });
  it('too old to repeat: an alike invoice under another number is for a person', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([])).mockResolvedValueOnce(query([mine({ DocNumber: '1043' })]));
    expect(await factsOf(push({ expired: true }))).toMatchObject({ kind: 'other_number', found: [{ number: '1043', canLink: true }] });
  });
  it('a duplicate number that nobody shows is most likely our own create: no second one', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([])).mockResolvedValueOnce(duplicate()).mockResolvedValueOnce(query([])).mockResolvedValueOnce(query([]));
    await expect(push()).rejects.toMatchObject({ providerCode: 'remote_not_visible' });
    expect(methods(fetchMock).filter((m) => m === 'POST')).toHaveLength(1);
  });
  it('"create a new one": under another number when the number is another customer\'s, and never while our customer has it', async () => {
    const taken = () => [query([stranger()]), query([])];
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    for (const r of taken()) fetchMock.mockResolvedValueOnce(r);
    const facts = (await factsOf(push()))!;
    fetchMock.mockReset();
    for (const r of [...taken(), duplicate(), ...taken(), created()]) fetchMock.mockResolvedValueOnce(r);
    await expect(push({}, { createDespite: facts })).resolves.toMatchObject({ id: '311' });
    expect(methods(fetchMock).filter((m) => m === 'POST')).toHaveLength(2);
    expect(JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body))).not.toHaveProperty('DocNumber');
    // The same answer, but now the number is our customer's.
    fetchMock.mockReset().mockResolvedValueOnce(query([mine({ TotalAmt: 250 })]));
    expect(await factsOf(push({}, { createDespite: facts }))).toMatchObject({ kind: 'differs', canCreate: false });
    expect(methods(fetchMock)).toEqual(['GET']);
  });
  it('a first push whose number our own customer has already does not make a second invoice either', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(duplicate()).mockResolvedValueOnce(query([mine({ TotalAmt: 250 })]));
    expect(await factsOf(quickbooksProvider.pushInvoice(conn(), payload(), []))).toMatchObject({ kind: 'differs', canCreate: false });
    expect(methods(fetchMock)).toEqual(['POST', 'GET']);
  });
  it('reads one invoice for a person who links it: as it is now, or null when it is gone', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ Invoice: mine() }), { status: 200 }));
    await expect(quickbooksProvider.getRemoteInvoice(conn(), '310')).resolves.toMatchObject({ id: '310', customerId: payload().customerRef.id, beforeTax: [100], gone: false });
    fetchMock.mockReset().mockResolvedValueOnce(fault('610', 'Object Not Found'));
    await expect(quickbooksProvider.getRemoteInvoice(conn(), '310')).resolves.toBeNull();
    fetchMock.mockReset().mockResolvedValueOnce(fault('10000', 'Service unavailable', 503));
    await expect(quickbooksProvider.getRemoteInvoice(conn(), '310')).rejects.toMatchObject({ kind: 'transient' });
  });
  it('a first push does not pay for the lookup', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(created());
    await quickbooksProvider.pushInvoice(conn(), payload(), []);
    expect(methods(fetchMock)).toEqual(['POST']);
  });
  it.each<[string, () => Response | Error, number]>([
    ['400', () => fault('6000', 'A business validation error has occurred'), 1],
    ['401', () => fault('3200', 'Authentication failed', 401), 1],
    ['429', () => fault('3001', 'Throttled', 429), 1],
    ['503', () => fault('10000', 'Service unavailable', 503), 0],
    ['no answer', () => new TypeError('fetch failed'), 0],
  ])('says before each create that it leaves, and after a certain refusal that it made nothing (%s)', async (_name, answer, refusals) => {
    const order: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      order.push('sent'); const a = answer(); if (a instanceof Error) throw a; return a;
    });
    const hooks = { beforeCreate: vi.fn(async () => { order.push('noted'); }), createRefused: vi.fn() };
    await expect(quickbooksProvider.pushInvoice(conn(), payload(), [], hooks)).rejects.toBeTruthy();
    expect(order).toEqual(['noted', 'sent']);
    expect(hooks.createRefused).toHaveBeenCalledTimes(refusals);
  });
  it('an update never counts as a create', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(created());
    const beforeCreate = vi.fn();
    await quickbooksProvider.pushInvoice(conn(), { ...payload(), mapping: { remoteEntityId: '311', remoteSyncToken: '0' } }, [], { beforeCreate });
    expect(beforeCreate).not.toHaveBeenCalled();
  });
  it('quotes the number for the query language', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([]));
    await quickbooksProvider.findRemoteInvoice(conn(), 'inv-1', hint({ docNumber: "O'Neil\\7", txnDate: null }));
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('query')).toBe("select * from Invoice where DocNumber = 'O\\'Neil\\\\7' maxresults 100");
  });
  it.each<[string, Record<string, unknown>, unknown]>([
    ['the same amount', {}, { id: '310', remoteVersion: '4' }],
    ['already voided', { TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' }, null],
  ])('a void finds it: %s', async (_name, over, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([mine(over)]));
    await expect(quickbooksProvider.findRemoteInvoice(conn(), 'inv-1', hint())).resolves.toEqual(expected);
  });
  it.each<[string, Record<string, unknown>, string | null]>([
    ['another amount', { TotalAmt: 250 }, '55'],
    ['another currency', { CurrencyRef: { value: 'CAD' } }, '55'],
    ['no customer to compare', {}, null],
  ])('a void is not guessed: %s', async (_name, over, customerId) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([mine(over)]));
    await expect(quickbooksProvider.findRemoteInvoice(conn(), 'inv-1', hint({ customerId })))
      .rejects.toMatchObject({ kind: 'validation', providerCode: 'remote_unclear' });
  });
  it('a void never points at the invoice of another customer', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(query([stranger()])).mockResolvedValueOnce(query([]))
      .mockResolvedValueOnce(query([stranger()])).mockResolvedValueOnce(query([mine({ DocNumber: '1043' })]));
    await expect(quickbooksProvider.findRemoteInvoice(conn(), 'inv-1', hint())).resolves.toBeNull();
    expect(await factsOf(quickbooksProvider.findRemoteInvoice(conn(), 'inv-1', hint()))).toMatchObject({ kind: 'taken' });
  });
  it('a void of an invoice that is gone from QuickBooks is done, and only a read can say so', async () => {
    const gone = () => fault('610', 'Object Not Found');
    const doVoid = () => quickbooksProvider.voidInvoice(conn(), { invoiceId: 'inv-1', docNumber: 'INV-1', currencyCode: 'USD' }, { remoteEntityId: '310', remoteSyncToken: '4' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(gone()).mockResolvedValueOnce(gone());
    await expect(doVoid()).resolves.toEqual({ remoteVersion: null });
    expect(methods(fetchMock)).toEqual(['POST', 'GET']);
    // Still there: the 610 was about something else.
    fetchMock.mockReset().mockResolvedValueOnce(gone()).mockResolvedValueOnce(new Response(JSON.stringify({ Invoice: mine() }), { status: 200 })).mockResolvedValueOnce(gone());
    await expect(doVoid()).rejects.toMatchObject({ kind: 'not_found' });
  });
  it('every QuickBooks call has a time limit, and running out of it is a failure that can be tried again', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(quickbooksProvider.pushInvoice(conn(), payload(), [])).rejects.toMatchObject({ kind: 'transient' });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    fetchMock.mockReset().mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 1, x_refresh_token_expires_in: 1 }), { status: 200 }));
    await quickbooksProvider.refresh('old');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });
  it.each([['void already', true], ['not void', false]] as const)('a void that is refused reads the invoice once: %s', async (_name, isVoid) => {
    const refused = new Response(JSON.stringify({ Fault: { Error: [{ code: '6000', Message: 'A business validation error has occurred' }] } }), { status: 400 });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(refused)
      .mockResolvedValueOnce(new Response(JSON.stringify({ Invoice: mine(isVoid ? { TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' } : {}) }), { status: 200 }));
    const result = quickbooksProvider.voidInvoice(conn(), { invoiceId: 'inv-1', docNumber: 'INV-1', currencyCode: 'USD' }, { remoteEntityId: '310', remoteSyncToken: '4' });
    if (isVoid) await expect(result).resolves.toEqual({ remoteVersion: '4' });
    else await expect(result).rejects.toMatchObject({ httpStatus: 400 });
    expect(methods(fetchMock)).toEqual(['POST', 'GET']);
  });
  it('a void whose answer was lost finds the invoice void and sends nothing more', async () => {
    const stale = new Response(JSON.stringify({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }), { status: 400 });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(new Response(JSON.stringify({ Invoice: mine({ SyncToken: '5', TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' }) }), { status: 200 }));
    await expect(quickbooksProvider.voidInvoice(conn(), { invoiceId: 'inv-1', docNumber: 'INV-1', currencyCode: 'USD' }, { remoteEntityId: '310', remoteSyncToken: '4' }))
      .resolves.toEqual({ remoteVersion: '5' });
    expect(methods(fetchMock)).toEqual(['POST', 'GET']);
  });
});

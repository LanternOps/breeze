/**
 * The names of the records behind a billing row, read from real tables: the
 * contract and quote of an invoice, the contract of a signed agreement and the
 * invoice of the last automatic charge. A record of another organization, or
 * one the reader may not open, is never named.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import type { AuthContext } from '../../middleware/auth';
import { listAutopayEnrollments } from '../../services/autopay/enrollmentViews';
import { listContractDocuments } from '../../services/contractDocumentService';
import { contractAccessConditions } from '../../services/contractListQuery';
import { readInvoiceSource } from '../../services/invoiceSource';
import { insertContract, rows, seedPublishedTemplate, seedTwoOrgs, sys } from './agreementRequestsFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
type Seed = Awaited<ReturnType<typeof seedTwoOrgs>>;

const actorOf = (partnerId: string, orgIds: string[], allowedSiteIds?: string[]) =>
  ({ userId: randomUUID(), partnerId, accessibleOrgIds: orgIds, allowedSiteIds });
const readableBy = (partnerId: string, orgIds: string[]) => contractAccessConditions({}, actorOf(partnerId, orgIds));

async function insertInvoice(partnerId: string, orgId: string, number: string): Promise<string> {
  return sys(async () => rows(await db.execute(sql`
    INSERT INTO invoices (partner_id, org_id, currency_code, invoice_number)
    VALUES (${partnerId}::uuid, ${orgId}::uuid, 'USD', ${number}) RETURNING id`))[0]!.id as string);
}

describe('readInvoiceSource', () => {
  const notReissued = { replacesInvoiceId: null, replacedByInvoiceId: null };
  const noLinks = { billsPeriod: false, replaces: null, replacedBy: null };
  async function seed() {
    const s = await seedTwoOrgs();
    const contract = await insertContract(s.partner.id, s.orgA.id);
    const invoice = await insertInvoice(s.partner.id, s.orgA.id, 'INV-1');
    const quote = await sys(async () => {
      // Two lines of one contract name it once.
      await db.execute(sql`
        INSERT INTO invoice_lines (invoice_id, org_id, source_type, source_contract_id, description, quantity, unit_price)
        SELECT ${invoice}::uuid, ${s.orgA.id}::uuid, 'contract', ${contract}::uuid, d, 1, 1 FROM unnest(ARRAY['a','b']) d`);
      return rows(await db.execute(sql`
        INSERT INTO quotes (partner_id, org_id, currency_code, status, quote_number, converted_invoice_id)
        VALUES (${s.partner.id}::uuid, ${s.orgA.id}::uuid, 'USD', 'converted', 'Q-1', ${invoice}::uuid) RETURNING id`))[0]!.id as string;
    });
    return { ...s, contract, invoice, quote };
  }

  runDb('names the contract once and the quote', async () => {
    const s = await seed();
    const source = await withDbAccessContext(s.ctxA, () => readInvoiceSource({ id: s.invoice, orgId: s.orgA.id, ...notReissued },
      { contractReadable: readableBy(s.partner.id, [s.orgA.id]), canReadQuotes: true }));
    expect(source).toEqual({ contracts: [{ id: s.contract, name: 'Managed services' }], quote: { id: s.quote, quoteNumber: 'Q-1' }, fromQuote: true, ...noLinks });
  });

  runDb('names nothing to a reader without those rights, of another organization, or of another site', async () => {
    const s = await seed();
    const invoice = { id: s.invoice, orgId: s.orgA.id, ...notReissued };
    // Who may open the invoice learns that there is a quote, not which one.
    const none = { contracts: [], quote: null, fromQuote: true, ...noLinks };
    expect(await sys(() => readInvoiceSource(invoice, { canReadQuotes: false }))).toEqual(none);
    expect(await withDbAccessContext(s.ctxB, () => readInvoiceSource(invoice,
      { contractReadable: readableBy(s.partner.id, [s.orgB.id]), canReadQuotes: true }))).toEqual({ ...none, fromQuote: false });
    const sites = [randomUUID()];
    expect(await sys(() => readInvoiceSource(invoice, {
      contractReadable: contractAccessConditions({}, actorOf(s.partner.id, [s.orgA.id], sites)), canReadQuotes: true, allowedSiteIds: sites,
    }))).toEqual(none);
  });
});

describe('listContractDocuments', () => {
  runDb('names the linked contract only when the reader may open it', async () => {
    const s: Seed = await seedTwoOrgs();
    const contract = await insertContract(s.partner.id, s.orgA.id);
    const tv = await seedPublishedTemplate(s.partner.id);
    await sys(() => db.execute(sql`
      INSERT INTO contract_documents (org_id, contract_id, source_kind, template_id, template_version_id,
        pdf_data, byte_size, sha256, signer_name, signed_at, acceptance_origin)
      SELECT ${s.orgA.id}::uuid, c, 'quote', ${tv.templateId}::uuid, ${tv.versionId}::uuid,
             '\\x00'::bytea, 1, ${'c'.repeat(64)}, 'Jane Doe', now(), 'customer'
        FROM unnest(ARRAY[${contract}::uuid, NULL]) c`));
    const auth = { orgCondition: () => undefined } as unknown as AuthContext;
    const names = async (contractReadable?: ReturnType<typeof readableBy>) =>
      (await sys(() => listContractDocuments(auth, { orgId: s.orgA.id, linked: 'all', contractReadable })))
        .map((d) => [d.contractId, d.contractName]).sort();
    // Both rows stay in every answer; only the name depends on the reader.
    expect(await names(readableBy(s.partner.id, [s.orgA.id]))).toEqual([[contract, 'Managed services'], [null, null]].sort());
    expect(await names(readableBy(s.partner.id, [s.orgB.id]))).toEqual([[contract, null], [null, null]].sort());
    expect(await names()).toEqual([[contract, null], [null, null]].sort());
  });
});

describe('listAutopayEnrollments', () => {
  runDb('names the invoice of the last charge only to a reader of invoices', async () => {
    const s = await seedTwoOrgs();
    const org = s.orgA.id, partner = s.partner.id;
    const invoice = await insertInvoice(partner, org, 'INV-9');
    const [connection, enrollment, method, schedule] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await sys(async () => {
      await db.execute(sql`INSERT INTO stripe_connect_accounts(id,partner_id,stripe_account_id,api_key,key_last4) VALUES (${connection}::uuid,${partner}::uuid,${'acct_' + connection},'enc:test-key','test')`);
      await db.execute(sql`INSERT INTO org_autopay_enrollments(id,org_id,partner_id,stripe_connection_id,stripe_account_id,status,effective_from) VALUES (${enrollment}::uuid,${org}::uuid,${partner}::uuid,${connection}::uuid,${'acct_' + connection},'active',now())`);
      await db.execute(sql`INSERT INTO org_payment_methods(id,org_id,enrollment_id,stripe_payment_method_id,type,status,is_autopay_method) VALUES (${method}::uuid,${org}::uuid,${enrollment}::uuid,${'pm_' + method},'card','active',true)`);
      await db.execute(sql`INSERT INTO invoice_autopay_schedules(id,org_id,invoice_id,enrollment_id,enrollment_generation,eligible,terms_snapshot,state,collect_on) VALUES (${schedule}::uuid,${org}::uuid,${invoice}::uuid,${enrollment}::uuid,1,true,'{"last4":"4242"}','scheduled',CURRENT_DATE)`);
      await db.execute(sql`INSERT INTO invoice_collection_attempts(org_id,invoice_id,schedule_id,attempt_no,payment_method_id,idempotency_key,principal_amount,currency,initiated_by,state) VALUES (${org}::uuid,${invoice}::uuid,${schedule}::uuid,1,${method}::uuid,${randomUUID()},10,'USD','scheduler','failed')`);
    });
    const last = async (canReadInvoices: boolean, sites?: string[]) =>
      (await listAutopayEnrollments(actorOf(partner, [org], sites), org, { canReadInvoices }))[0]?.lastCharge;
    expect(await last(true)).toMatchObject({ state: 'failed', invoice: { id: invoice, number: 'INV-9' } });
    expect(await last(false)).toMatchObject({ state: 'failed' });
    expect(await last(false)).not.toHaveProperty('invoice');
    // The invoice has no site, so a reader of one site cannot open it.
    expect(await last(true, [randomUUID()])).not.toHaveProperty('invoice');
  });
});

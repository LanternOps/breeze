import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { contractBillingPeriods, contracts, invoiceLines, invoices, organizations } from '../db/schema';
import type { ContractActor } from './contractTypes';

/**
 * Names for the records a contract answer points at, so that a page can show
 * "INV-0042" where it otherwise has only an id. Decoration of an answer the
 * caller already got: nothing here grants or refuses access to the contract.
 *
 * A name is given only to a reader who may open the record itself: the reader's
 * permission for that kind of record, the contract's own organization, and the
 * site rule of the invoice (`requireSiteAccess`: an invoice without a site is
 * not for a site-restricted reader). For everyone else the field is null and
 * the page falls back to wording without a name.
 */
export interface RecordNameReader {
  actor: Pick<ContractActor, 'allowedSiteIds'>;
  canReadInvoices: boolean;
  canReadOrganizations: boolean;
}

export interface InvoiceName {
  id: string;
  invoiceNumber: string | null;
  status: string;
  total: string;
  currencyCode: string;
  createdAt: Date;
}

export async function readInvoiceNames(
  ids: Array<string | null | undefined>, orgId: string, reader: RecordNameReader,
): Promise<Map<string, InvoiceName>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const sites = reader.actor.allowedSiteIds;
  if (wanted.length === 0 || !reader.canReadInvoices || sites?.length === 0) return new Map();
  const rows = await db.select({
    id: invoices.id, invoiceNumber: invoices.invoiceNumber, status: invoices.status,
    total: invoices.total, currencyCode: invoices.currencyCode, createdAt: invoices.createdAt,
  }).from(invoices).where(and(
    inArray(invoices.id, wanted),
    eq(invoices.orgId, orgId),
    sites ? inArray(invoices.siteId, sites) : undefined,
  ));
  return new Map(rows.map((r) => [r.id, r]));
}

/** GET /contracts/:id: the organization's name, and the invoice of each billing period. */
export async function withContractRecordNames<
  P extends { invoiceId: string | null },
  T extends { contract: { orgId: string }; periods: P[] | null },
>(data: T, reader: RecordNameReader) {
  const { orgId } = data.contract;
  const [organization] = reader.canReadOrganizations
    ? await db.select({ id: organizations.id, name: organizations.name })
      .from(organizations).where(eq(organizations.id, orgId)).limit(1)
    : [];
  const names = await readInvoiceNames((data.periods ?? []).map((p) => p.invoiceId), orgId, reader);
  // `periods` is replaced, so the rest carries no second type for it.
  const { periods, ...rest } = data;
  return {
    ...rest,
    organization: organization ?? null,
    periods: periods?.map((p) => {
      const invoice = p.invoiceId ? names.get(p.invoiceId) : undefined;
      return { ...p, invoiceNumber: invoice?.invoiceNumber ?? null, invoiceStatus: invoice?.status ?? null };
    }) ?? null,
  };
}

/** GET /contracts/:id/hour-periods: the number of the invoice that carried the extra hours. */
export async function withOverageInvoiceNames<R extends { overageInvoiceId: string | null }>(
  contractId: string, items: R[], reader: RecordNameReader,
) {
  const ids = items.map((r) => r.overageInvoiceId).filter((id): id is string => !!id);
  const [contract] = ids.length > 0 && reader.canReadInvoices
    ? await db.select({ orgId: contracts.orgId }).from(contracts).where(eq(contracts.id, contractId)).limit(1)
    : [];
  const names = contract ? await readInvoiceNames(ids, contract.orgId, reader) : new Map<string, InvoiceName>();
  return items.map((r) => {
    const invoice = r.overageInvoiceId ? names.get(r.overageInvoiceId) : undefined;
    return { ...r, overageInvoiceNumber: invoice?.invoiceNumber ?? null, overageInvoiceStatus: invoice?.status ?? null };
  });
}

/** One row that blocks a change of currency, described so that a person can recognise it. */
export interface CurrencyBlockerRow {
  /** The id as `details` lists it: an invoice, a billing period or an invoice line. */
  id: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  invoiceStatus: string | null;
  invoiceTotal: string | null;
  currencyCode: string | null;
  invoiceCreatedAt: Date | null;
  periodStart: string | null;
  periodEnd: string | null;
  /** The text of a blocking invoice line. */
  description: string | null;
}

const idList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Rows this reader may not see are left out; their ids stay in `details` as before. */
export async function describeCurrencyBlockers(
  contractId: string, details: Record<string, unknown> | undefined, reader: RecordNameReader,
): Promise<CurrencyBlockerRow[]> {
  const invoiceIds = [...idList(details?.draftInvoiceIds), ...idList(details?.invoiceIds)];
  const periodIds = idList(details?.billingPeriodIds);
  const lineIds = idList(details?.lineIds);
  if (invoiceIds.length + periodIds.length + lineIds.length === 0) return [];
  const [contract] = await db.select({ orgId: contracts.orgId }).from(contracts)
    .where(eq(contracts.id, contractId)).limit(1);
  if (!contract) return [];

  const lines = lineIds.length > 0 && reader.canReadInvoices
    ? await db.select({ id: invoiceLines.id, invoiceId: invoiceLines.invoiceId, description: invoiceLines.description })
      .from(invoiceLines).where(and(inArray(invoiceLines.id, lineIds), eq(invoiceLines.orgId, contract.orgId)))
    : [];
  const periodKeys = [
    ...(periodIds.length > 0 ? [inArray(contractBillingPeriods.id, periodIds)] : []),
    ...(invoiceIds.length > 0 ? [inArray(contractBillingPeriods.invoiceId, invoiceIds)] : []),
  ];
  const periods = periodKeys.length === 1
    ? await db.select({
      id: contractBillingPeriods.id, invoiceId: contractBillingPeriods.invoiceId,
      periodStart: contractBillingPeriods.periodStart, periodEnd: contractBillingPeriods.periodEnd,
    }).from(contractBillingPeriods).where(and(eq(contractBillingPeriods.contractId, contractId), periodKeys[0]))
    : [];
  const names = await readInvoiceNames([...invoiceIds, ...lines.map((l) => l.invoiceId)], contract.orgId, reader);

  const row = (id: string, invoice: InvoiceName | undefined, rest: Partial<CurrencyBlockerRow>): CurrencyBlockerRow => ({
    id,
    invoiceId: invoice?.id ?? null, invoiceNumber: invoice?.invoiceNumber ?? null,
    invoiceStatus: invoice?.status ?? null, invoiceTotal: invoice?.total ?? null,
    currencyCode: invoice?.currencyCode ?? null, invoiceCreatedAt: invoice?.createdAt ?? null,
    periodStart: null, periodEnd: null, description: null, ...rest,
  });
  return [
    ...invoiceIds.flatMap((id) => {
      const invoice = names.get(id);
      const period = periods.find((p) => p.invoiceId === id);
      return invoice ? [row(id, invoice, { periodStart: period?.periodStart ?? null, periodEnd: period?.periodEnd ?? null })] : [];
    }),
    ...periodIds.flatMap((id) => {
      const period = periods.find((p) => p.id === id);
      return period ? [row(id, undefined, { periodStart: period.periodStart, periodEnd: period.periodEnd })] : [];
    }),
    ...lines.flatMap((l) => {
      const invoice = names.get(l.invoiceId);
      return invoice ? [row(l.id, invoice, { description: l.description })] : [];
    }),
  ];
}

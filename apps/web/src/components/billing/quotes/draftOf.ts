import { listQuotes } from '../../../lib/api/quotes';
import type { Quote } from './quoteTypes';

/** The draft that a request made: the customer and title it was asked with, and the contents of its source. */
export const isDraftOf = (orgId: string, title: string | null | undefined, source: Quote | null, siteId: string | null = null) => (row: Quote) =>
  row.status === 'draft' && row.orgId === orgId && !row.revisionOfQuoteId
  && (row.title ?? '').trim() === (title ?? '').trim()
  && (source
    // For another customer the lines that count devices are counted anew, so the sum can differ.
    ? row.currencyCode === source.currencyCode && (orgId !== source.orgId || (Number(row.subtotal) === 0) === (Number(source.subtotal) === 0))
    : Number(row.subtotal) === 0 && (row.siteId ?? null) === siteId);

export const readNewestDrafts = (orgId: string) => listQuotes({ orgId, status: 'draft', limit: 50 });

/** What GET /invoices, /quotes and /contracts take beyond their own filters. */
export interface BillingListParams<SortKey extends string = string> {
  search?: string;
  sort?: SortKey;
  dir?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
  includeTotal?: boolean;
}

export function appendBillingListParams(qs: URLSearchParams, p: BillingListParams): void {
  if (p.search) qs.set('search', p.search);
  if (p.sort) { qs.set('sort', p.sort); qs.set('dir', p.dir ?? 'desc'); }
  if (p.limit != null) qs.set('limit', String(p.limit));
  if (p.cursor) qs.set('cursor', p.cursor);
  if (p.includeTotal) qs.set('includeTotal', 'true');
}

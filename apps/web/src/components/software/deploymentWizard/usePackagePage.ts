import { useState } from 'react';
import { asList } from '@/lib/asList';
import { fetchWithAuth } from '../../../stores/auth';
import { useDebouncedSearch } from '../../billing/shared/usePagedBillingList';
import { useKnownTotal } from '../../shared/list/useKnownTotal';
import { readBody, useRead, type Read } from '../../shared/states/useRead';
import { readPackageOptions, totalOf, type SoftwareOption } from './packageOptions';

/** The server's page size of `GET /software/catalog`. */
export const PACKAGE_PAGE_SIZE = 50;

interface PackagePage {
  items: SoftwareOption[];
  total: number | null;
}

export interface PackagePageView {
  /**
   * The page asked of the server; null while the first page, which the wizard
   * has already read, answers for itself.
   */
  read: Read<PackagePage> | null;
  page: number;
  setPage(page: number): void;
  /** The server was not asked for this search yet: what is not found so far may still be there. */
  settling: boolean;
  /** Packages the search matches on the server; null while not known. */
  total: number | null;
}

/**
 * What the package step shows of a library with more packages than one page:
 * the search and the pages are the server's. A library that fits on the page
 * already read is searched there, without a request.
 */
export function usePackagePage(query: string, libraryTotal: number | null): PackagePageView {
  const paged = libraryTotal !== null && libraryTotal > PACKAGE_PAGE_SIZE;
  const settled = useDebouncedSearch(query);
  const search = paged ? settled : '';
  // The page belongs to its search: another search starts at the first page.
  const [chosen, setChosen] = useState({ search: '', page: 1 });
  const page = paged && chosen.search === search ? chosen.page : 1;

  const params = new URLSearchParams();
  if (page > 1) params.set('page', String(page));
  if (search) params.set('search', search);
  const asked = params.toString();
  const read = useRead<PackagePage>(asked ? `/software/catalog?${asked}` : null, async (url, signal) => {
    const payload = await readBody<unknown>(await fetchWithAuth(url, { signal }));
    const rows: unknown = asList(payload, 'catalog');
    return { items: await readPackageOptions(Array.isArray(rows) ? rows : []), total: totalOf(payload) };
  });
  const searchTotal = useKnownTotal(search, asked ? (read.data?.total ?? null) : libraryTotal);
  return {
    read: asked ? read : null,
    page,
    settling: paged && settled !== query.trim(),
    setPage: (next) => setChosen({ search, page: next }),
    total: searchTotal,
  };
}

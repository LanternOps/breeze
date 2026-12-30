/**
 * The addresses of the Catalog tab of /software:
 *
 *   (empty) | #catalog[&source=<source>][&search=<text>][&category=<category>]
 *                     [&page=<n>][&size=<rows>][&package=<id>[&packageTab=versions]]
 *
 * `package` is the open package. Also read, because other pages link to them:
 * `#source=<source>`, and `#versions=<id>` for a package on its Versions tab.
 */
import type { ListPageSize } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';

/**
 * Where a library entry's install comes from (`source` of GET /software/catalog):
 * winget / Homebrew, or an uploaded or URL-hosted installer. An entry can have
 * several.
 */
export const SOURCE_FILTERS = ['winget', 'brew', 'installer'] as const;
export type SourceFilter = (typeof SOURCE_FILTERS)[number];

export const isSourceFilter = (value: string | undefined): value is SourceFilter =>
  (SOURCE_FILTERS as readonly string[]).includes(value ?? '');

export type PackageTab = 'details' | 'versions';

export interface CatalogListView {
  source?: SourceFilter;
  search: string;
  /** `all`, or one category. */
  category: string;
  page: number;
  pageSize: ListPageSize;
  /** The open package. */
  packageId?: string;
  packageTab: PackageTab;
}

export const CATALOG_TAB = 'catalog';
/** GET /software/catalog gives at most 100 rows. */
export const LIBRARY_PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];
export const LIBRARY_PAGE_SIZE: ListPageSize = 50;
export const FIRST_CATALOG_VIEW: CatalogListView = {
  search: '',
  category: 'all',
  page: 1,
  pageSize: LIBRARY_PAGE_SIZE,
  packageTab: 'details',
};

const one = (value: string | undefined): string[] | null => (value ? [value] : null);

export function catalogHash({ source, search, category, page, pageSize, packageId, packageTab }: CatalogListView): string {
  return writeHashKeys(
    `#${CATALOG_TAB}`,
    {
      source: one(source),
      search: one(search),
      category: one(category === 'all' ? '' : category),
      page: one(page > 1 ? String(page) : ''),
      size: one(pageSize === LIBRARY_PAGE_SIZE ? '' : String(pageSize)),
      package: one(packageId),
      packageTab: one(packageId && packageTab === 'versions' ? packageTab : ''),
    },
    [CATALOG_TAB],
  );
}

/** What the hash asks of the library; undefined when it is no address of this tab. */
export function parseCatalogHash(hash: string): CatalogListView | undefined {
  const { tab, params } = parseHashGrammar(hash, [CATALOG_TAB]);
  if (tab !== CATALOG_TAB && !params.source && !params.package && !params.versions) return undefined;
  const source = params.source?.[0];
  const page = params.page?.[0] ?? '';
  const packageId = params.package?.[0] ?? params.versions?.[0];
  return {
    ...(isSourceFilter(source) ? { source } : {}),
    search: params.search?.join(',') ?? '',
    category: params.category?.join(',') ?? 'all',
    page: /^[1-9]\d{0,8}$/.test(page) ? Number(page) : 1,
    pageSize: LIBRARY_PAGE_SIZES.find((size) => String(size) === params.size?.[0]) ?? LIBRARY_PAGE_SIZE,
    ...(packageId ? { packageId } : {}),
    packageTab: packageId && (params.versions || params.packageTab?.[0] === 'versions') ? 'versions' : 'details',
  };
}

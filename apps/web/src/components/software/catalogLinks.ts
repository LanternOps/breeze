/**
 * The addresses of the Catalog tab of /software:
 *
 *   (empty) | #catalog[&source=<source>][&search=<text>][&category=<category>]
 *                     [&package=<id>[&packageTab=versions]]
 *
 * `package` is the open package. Also read, because other pages link to them:
 * `#source=<source>`, and `#versions=<id>` for a package on its Versions tab.
 */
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
  /** The open package. */
  packageId?: string;
  packageTab: PackageTab;
}

export const CATALOG_TAB = 'catalog';
export const FIRST_CATALOG_VIEW: CatalogListView = { search: '', category: 'all', packageTab: 'details' };

const one = (value: string | undefined): string[] | null => (value ? [value] : null);

export function catalogHash({ source, search, category, packageId, packageTab }: CatalogListView): string {
  return writeHashKeys(
    `#${CATALOG_TAB}`,
    {
      source: one(source),
      search: one(search),
      category: one(category === 'all' ? '' : category),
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
  const packageId = params.package?.[0] ?? params.versions?.[0];
  return {
    ...(isSourceFilter(source) ? { source } : {}),
    search: params.search?.join(',') ?? '',
    category: params.category?.join(',') ?? 'all',
    ...(packageId ? { packageId } : {}),
    packageTab: packageId && (params.versions || params.packageTab?.[0] === 'versions') ? 'versions' : 'details',
  };
}

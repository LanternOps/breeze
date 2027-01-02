const FORMER_SITES = /^\/settings\/sites(?=$|[/?#])/;

/**
 * Today's address of a site link that was saved, or that an older server sent,
 * while sites were under `/settings/sites`. Any other address is returned as
 * it is. The pages at the former address redirect, so this only saves the
 * detour and keeps one page from counting as two.
 */
export function currentSiteAddress<T extends string | undefined>(href: T): T {
  return href?.replace(FORMER_SITES, '/sites') as T;
}

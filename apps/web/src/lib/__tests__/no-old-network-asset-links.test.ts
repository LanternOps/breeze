/**
 * Guard: a link of the product to Discovery, Monitoring or Printers holds the filter
 * in today's form (`filters=`), not in the keys those pages used before they shared
 * one list. The pages still read the old keys, for bookmarks only
 * (`components/networkAssets/legacyAssetKeys.ts`, `legacyPrinterKeys.ts`).
 *
 * Lexical: it knows a key inside a link and one given to `formatDiscoveryHash`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from './uiCoherenceGuard';

const OLD_KEYS = 'status|type|profile|subnet';
const OLD_LINKS = [
  // `#assets&assets.profile=`, also with the value put in
  new RegExp(`\\bassets\\.(?:${OLD_KEYS})=`),
  // `/monitoring#assets&state=`, `/monitoring/printers#supplies&state=`, and the hash alone on the page itself
  /(?:\/monitoring(?:\/printers)?#|['"`]#(?:assets|supplies|usage)&)[^'"`\s]*(?<!\.)\b(?:state|type)=/,
  // `formatDiscoveryHash({ tab: 'assets', filters: { profile: … } })`, in either order, and `writeDiscoveryFilters(hash, 'assets', { … })`
  new RegExp(`\\btab:\\s*['"]assets['"][^}]*\\bfilters:\\s*\\{[^}]*\\b(?:${OLD_KEYS})\\b\\s*[:,}]`),
  new RegExp(`\\bfilters:\\s*\\{[^}]*\\b(?:${OLD_KEYS})\\b\\s*[:,}][^}]*\\}?[^}]*\\btab:\\s*['"]assets['"]`),
  new RegExp(`\\bwriteDiscoveryFilters\\([^{]*['"]assets['"],\\s*\\{[^}]*\\b(?:${OLD_KEYS})\\b\\s*[:,}]`),
];

const writesOldKey = (source: string) => OLD_LINKS.some((link) => link.test(source));

describe('no-old-network-asset-links', () => {
  it('no link of the product holds an old key', () => {
    const offenders = listSourceFiles().filter((rel) => writesOldKey(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
    expect(offenders, 'Write the condition with `encodeListFilter` under the key `filters`; see DiscoveryJobList.tsx.').toEqual([]);
  }, 30_000);

  it.each([
    "const a = '#assets&assets.profile=p-1';",
    'const a = `/discovery#assets&assets.subnet=${cidr}`;',
    "const a = '/monitoring#assets&state=attention';",
    'const a = `/monitoring/printers#supplies&site=${id}&state=low`;',
    "formatDiscoveryHash({ tab: 'assets', filters: { profile: job.profileId } })",
    "formatDiscoveryHash({ tab: 'assets', siteId, filters: { type } })",
    "formatDiscoveryHash({ filters: { profile: job.profileId }, tab: 'assets' })",
    "formatDiscoveryHash({ filters: { profile }, tab: 'assets' })",
    "writeDiscoveryFilters(hash, 'assets', { status: 'pending' })",
    "const a = '#supplies&state=low';",
    "const a = '#assets&state=attention';",
  ])('finds an old key in %s', (source) => expect(writesOldKey(source)).toBe(true));

  it.each([
    "formatDiscoveryHash({ tab: 'assets', filters: { filters: encodeListFilter(filter) } })",
    "formatDiscoveryHash({ tab: 'profiles', filters: { profile: job.profileId } })",
    "const a = '/monitoring#results&checkType=tcp_port';",
    "formatDiscoveryHash({ filters: { profile }, tab: 'profiles' })",
  ])('leaves %s alone', (source) => expect(writesOldKey(source)).toBe(false));
});

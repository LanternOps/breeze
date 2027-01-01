import { describe, expect, it } from 'vitest';
import { parseListHash } from '@/components/configurationPolicies/policyListQuery';
import { parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { parsePrintersHash } from '@/components/monitoring/printers/printersHash';
import { parseListHash as parseSharedListHash } from '@/components/shared/list/useListHashState';
import { parseTopologyHash } from '@/components/topology/topologyHash';
import { orgBackups, orgConfigPolicies, orgCustomFields, orgNetworkAssets, orgNetworkMap, orgPrinters, orgSoftwareInventory } from './orgLinks';

const ORG = '11111111-2222-4333-8444-555555555555';
const hashOf = (href: string | null) => (href ?? '').split('#')[1] ?? '';

describe('orgLinks', () => {
  it('policies carry the organization in the list hash the page parses', () => {
    const href = orgConfigPolicies(ORG);
    expect(href).toMatch(/^\/configuration-policies#/);
    expect(hashOf(href)).toContain(`org=${ORG}`);
    expect(parseListHash(hashOf(href)).org).toBe(ORG);
  });

  it('assets open Discovery on the assets tab with no site', () => {
    const href = orgNetworkAssets(ORG);
    expect(href).toBe('/discovery#assets');
    expect(parseDiscoveryHash(hashOf(href))).toEqual({ tab: 'assets', siteId: null });
    expect(parseSharedListHash(hashOf(href), { hashPrefix: 'assets' })).toMatchObject({ filter: null, search: '', sort: null });
  });

  it('printers open on the supplies with no site and no filter', () => {
    const hash = hashOf(orgPrinters(ORG));
    expect(parsePrintersHash(hash)).toMatchObject({ tab: 'supplies', filters: { siteId: null } });
    expect(parseSharedListHash(hash)).toMatchObject({ filter: null, search: '', sort: null });
  });

  it('the map opens the topology overview with no site', () => {
    const href = orgNetworkMap(ORG);
    expect(href?.startsWith('/discovery#')).toBe(true);
    expect(parseTopologyHash(hashOf(href))).toEqual({ view: 'overview', search: '' });
    expect(parseDiscoveryHash(hashOf(href)).tab).toBe('topology');
  });

  it('software inventory is the plain page', () => {
    expect(orgSoftwareInventory(ORG)).toBe('/software-inventory');
  });

  it('printers, custom fields and backups are the plain pages', () => {
    expect([orgPrinters(ORG), orgCustomFields(ORG), orgBackups(ORG)]).toEqual(['/monitoring/printers', '/settings/custom-fields', '/backup']);
  });

  it.each([orgConfigPolicies, orgSoftwareInventory, orgNetworkAssets, orgNetworkMap, orgPrinters, orgCustomFields, orgBackups])(
    'returns null for a non-uuid id',
    (fn) => {
      expect(fn('org-1')).toBeNull();
      expect(fn('')).toBeNull();
      expect(fn('../x#y')).toBeNull();
    },
  );
});

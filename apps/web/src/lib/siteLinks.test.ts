import { parseTopologyHash } from '@/components/topology/topologyHash';
import { formatDiscoveryHash, parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { discoveredAssets, networkChanges, networkMap } from './siteLinks';
import { describe, expect, it } from 'vitest';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { parseListHash as parsePolicyListHash } from '@/components/configurationPolicies/policyListQuery';
import { SITE_RECORD_TABS, tabFromHash } from '@/components/sites/record/siteRecordTabs';
import { tabFromHash as orgTabFromHash } from '@/components/organizations/record/orgRecordTabs';
import { dialogInHash, dialogSiteInHash } from '@/components/devices/devicesDialogHash';
import { toDeviceListQuery } from '@/lib/deviceList/deviceListClient';
import linkContract from '../../../../packages/shared/src/fixtures/site-applied-policy-links.json';
import { orgPolicies, orgTickets, siteAddDevice, siteDevicesMatching, siteDevicesTab, siteOverviewTab, sitePoliciesTab, siteRecordHref } from './siteLinks';

const ORG = '11111111-2222-4333-8444-555566667777';
const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const hashOf = (href: string | null) => (href ? href.slice(href.indexOf('#')) : '');

describe('siteLinks', () => {
  it('siteDevicesTab feeds the devices list parser a siteId-equals preset', () => {
    const href = siteDevicesTab({ id: SITE, orgId: ORG });
    expect(href).toMatch(new RegExp(`^/settings/sites/${SITE}#devices&devices\\.filters=`));
    const hash = hashOf(href);
    expect(tabFromHash(hash)).toBe('devices');
    const state = parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS });
    expect(state.filter?.conditions).toEqual([{ field: 'siteId', operator: 'equals', value: SITE }]);
  });

  // The other half is `siteAppliedPolicies.integration.test.ts` in the API: it
  // sends this same query and gets a total equal to the row's count (#14513).
  it.each(linkContract.cases)('siteDevicesMatching opens the devices a policy row counts: $name', ({ row, conditions }) => {
    const { orgId, siteId, groupId } = linkContract;
    const href = siteDevicesMatching({ id: siteId, orgId }, {
      level: row.level as 'partner', group: row.inGroup ? { id: groupId, name: 'Servers' } : null, roleFilter: row.roleFilter, osFilter: row.osFilter,
    });
    expect(href?.startsWith(`/settings/sites/${siteId}#`)).toBe(true);
    const hash = hashOf(href);
    expect(tabFromHash(hash)).toBe('devices');
    const state = parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS });
    expect(state.cls).toBe('agent');
    const query = toDeviceListQuery({ ...state, pageSize: state.pageSize ?? 50, cls: state.cls ?? undefined }, { scope: 'org', orgId });
    expect(query).toMatchObject({
      scope: { orgIds: [orgId] },
      class: 'agent',
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: siteId }, ...conditions] },
    });
    expect(query.filter?.conditions).toHaveLength(1 + conditions.length);
    expect(query.search).toBeUndefined();
  });

  it('siteDevicesMatching has no link when no list shows the counted devices', () => {
    const site = { id: SITE, orgId: ORG };
    const row = { level: 'device_group', group: null, roleFilter: null, osFilter: null } as const;
    expect(siteDevicesMatching(site, row)).toBeNull(); // the group is withheld
    expect(siteDevicesMatching(site, { ...row, level: 'partner', osFilter: [] })).toBeNull();
    expect(siteDevicesMatching(site, { ...row, level: 'partner', roleFilter: [] })).toBeNull();
    expect(siteDevicesMatching({ id: 'not-a-uuid', orgId: ORG }, { ...row, level: 'partner' })).toBeNull();
    expect(siteDevicesMatching({ id: SITE, orgId: 'not-a-uuid' }, { ...row, level: 'partner' })).toBeNull();
    expect(siteDevicesMatching(site, { ...row, group: { id: 'not-a-uuid', name: 'x' } })).toBeNull();
  });

  it('siteAddDevice opens the Devices page dialog on that site', () => {
    const href = siteAddDevice(SITE);
    expect(href).toBe(`/devices#add-device&site=${SITE}`);
    expect(dialogInHash(hashOf(href))).toBe('add-device');
    expect(dialogSiteInHash(hashOf(href))).toBe(SITE);
  });

  it('record tab links select their tab', () => {
    expect(tabFromHash(hashOf(sitePoliciesTab(SITE)))).toBe('policies');
    expect(tabFromHash(hashOf(siteOverviewTab(SITE)))).toBe('overview');
    expect(siteRecordHref(SITE, 'details')).toBe(`/settings/sites/${SITE}#details`);
  });

  it('orgPolicies opens the policy list on that organization', () => {
    const href = orgPolicies(ORG);
    expect(href?.startsWith('/configuration-policies#')).toBe(true);
    expect(parsePolicyListHash(hashOf(href)).org).toBe(ORG);
  });

  it('orgTickets goes to the organization record Tickets tab for partner scope', () => {
    const href = orgTickets(ORG, 'partner');
    expect(href).toBe(`/organizations/${ORG}#tickets`);
    expect(orgTabFromHash(hashOf(href))).toBe('tickets');
    expect(orgTickets(ORG, 'system')).toBe(`/organizations/${ORG}#tickets`);
  });

  it('orgTickets goes to /tickets for organization scope', () => {
    expect(orgTickets(ORG, 'organization')).toBe('/tickets');
  });

  it('every producer returns null for a non-uuid id', () => {
    const bad = 'not-a-uuid';
    expect(siteDevicesTab({ id: bad, orgId: ORG })).toBeNull();
    expect(siteDevicesTab({ id: SITE, orgId: bad })).toBeNull();
    expect(siteAddDevice(bad)).toBeNull();
    expect(sitePoliciesTab(bad)).toBeNull();
    expect(siteOverviewTab(bad)).toBeNull();
    expect(siteRecordHref(bad, 'details')).toBeNull();
    expect(orgPolicies(bad)).toBeNull();
    expect(orgTickets(bad, 'partner')).toBeNull();
    expect(orgTickets(bad, 'organization')).toBeNull();
  });
});

describe('siteLinks — Discovery destinations (#14519)', () => {
  it('networkMap opens the network map on the site', () => {
    const href = networkMap(SITE);
    expect(href?.startsWith('/discovery#topology/site/')).toBe(true);
    const hash = hashOf(href);
    expect(parseTopologyHash(hash)?.siteId).toBe(SITE);
    expect(parseDiscoveryHash(hash)).toEqual({ tab: 'topology', siteId: SITE });
  });

  it('discoveredAssets and networkChanges select their tab and the site', () => {
    expect(discoveredAssets(SITE)).toBe(`/discovery#assets/site/${SITE}`);
    expect(networkChanges(SITE)).toBe(`/discovery#changes/site/${SITE}`);
    expect(parseDiscoveryHash(hashOf(discoveredAssets(SITE)))).toEqual({ tab: 'assets', siteId: SITE });
    expect(parseDiscoveryHash(hashOf(networkChanges(SITE)))).toEqual({ tab: 'changes', siteId: SITE });
  });

  it('reload keeps the view: the hash the page keeps is the hash it was given', () => {
    for (const href of [discoveredAssets(SITE), networkChanges(SITE)]) {
      const hash = hashOf(href).slice(1);
      expect(formatDiscoveryHash(parseDiscoveryHash(hash))).toBe(hash);
    }
    expect(parseDiscoveryHash(formatDiscoveryHash(parseDiscoveryHash(hashOf(networkMap(SITE)))))).toEqual({ tab: 'topology', siteId: SITE });
  });

  it('every Discovery producer returns null for a non-uuid id', () => {
    expect(networkMap('not-a-uuid')).toBeNull();
    expect(discoveredAssets('not-a-uuid')).toBeNull();
    expect(networkChanges('not-a-uuid')).toBeNull();
  });
});

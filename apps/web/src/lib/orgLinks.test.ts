import { describe, expect, it } from 'vitest';
import { parseListHash } from '@/components/configurationPolicies/policyListQuery';
import { parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { parsePrintersHash } from '@/components/monitoring/printers/printersHash';
import { parseListHash as parseSharedListHash } from '@/components/shared/list/useListHashState';
import { parseTopologyHash } from '@/components/topology/topologyHash';
import { ORG_RECORD_TABS, tabFromHash } from '@/components/organizations/record/orgRecordTabs';
import { ticketFilterSupports, ticketListQuery } from '@/components/tickets/ticketFilterQuery';
import { invoiceFilterParams, invoiceFilterSupports } from '@/components/billing/invoiceListFilter';
import { statusOf } from '@/components/billing/shared/statusFilter';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import {
  activeContractsHash,
  awaitingCustomerTicketsHash,
  devicesInStateHash,
  openAlertsHash,
  overdueInvoicesHash,
} from './orgLinks';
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

/** What a list in the record's tab reads from a link. */
const inTab = (hash: string, hashPrefix: string) => parseSharedListHash(hash, { hashPrefix, knownTabs: ORG_RECORD_TABS });
const translate = (key: string) => key;

describe('links that open exactly the rows a number of the Overview counts', () => {
  it.each(['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const)(
    'the %s devices: the Devices tab, agents of that state',
    (state) => {
      const hash = devicesInStateHash(state);
      expect(tabFromHash(hash)).toBe('devices');
      expect(inTab(hash, 'devices')).toMatchObject({
        cls: 'agent',
        filter: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: state }] },
      });
    },
  );

  it('the tickets that wait for the customer: the Tickets tab, asked for the pending ones', () => {
    const hash = awaitingCustomerTicketsHash();
    expect(tabFromHash(hash)).toBe('tickets');
    const { filter } = inTab(hash, 'tickets');
    expect(ticketFilterSupports(translate, 'open')(filter!)).toEqual({ ok: true });
    const query = new URLSearchParams(
      ticketListQuery({ tab: 'open', filter, search: '', sort: 'triage', showMerged: false, siteId: undefined }),
    );
    expect(query.get('status')).toBe('pending');
  });

  it('the overdue invoices: the billing tab, asked for that status', () => {
    const hash = overdueInvoicesHash();
    expect(tabFromHash(hash)).toBe('billing');
    const { filter } = inTab(hash, 'invoices');
    expect(invoiceFilterSupports('no')(filter!)).toEqual({ ok: true });
    expect(invoiceFilterParams(filter)).toEqual({ status: 'overdue' });
    expect(inTab(hash, 'contracts').filter).toBeNull();
  });

  it('the active contracts: the billing tab, asked for that status', () => {
    const hash = activeContractsHash();
    expect(tabFromHash(hash)).toBe('billing');
    expect(statusOf(inTab(hash, 'contracts').filter)).toBe('active');
    expect(inTab(hash, 'invoices').filter).toBeNull();
  });

  it('the open alerts: active and acknowledged, of the severities asked for', () => {
    const conditions = (hash: string) => parseAlertsHash(hash).filter?.conditions;
    const open = { field: 'status', operator: 'in', value: ['active', 'acknowledged'] };
    expect(conditions(openAlertsHash())).toEqual([open]);
    expect(conditions(openAlertsHash(['high']))).toEqual([open, { field: 'severity', operator: 'equals', value: 'high' }]);
    expect(conditions(openAlertsHash(['medium', 'low', 'info']))).toEqual([
      open,
      { field: 'severity', operator: 'in', value: ['medium', 'low', 'info'] },
    ]);
  });
});

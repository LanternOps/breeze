// Every filter field a shared-list page offers reads as a label (#13852): the
// field's own label comes from a locale key the page names, and each enum value
// has a label. The filter controls show those labels in the "Add filter" menu,
// the chip and its value, rather than looking the field up again under their
// own locale keys (which only the device catalog has).
import '@/lib/i18n';

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import i18n from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';

import { accountingMappingFilterFields } from '../integrations/AccountingMappingList';
import { pax8CompanyFilterFields } from '../integrations/Pax8CompanyList';
import { pax8SubscriptionFilterFields } from '../integrations/Pax8SubscriptionList';
import { runFilterFields } from '../aiAgents/runFilterCatalog';
import { alertFilterFields } from '../alerts/alertFilterCatalog';
import { alertGroupFilterFields } from '../alerts/alertGroupFilter';
import { jobFilterFields } from '../automations/AutomationList';
import { backupJobFilterFields } from '../backup/backupJobFilterCatalog';
import { hypervVmFilterFields } from '../backup/hypervVmFilter';
import { recoveryTokenFilterFields } from '../backup/recoveryTokenFilter';
import { instanceFilterFields } from '../backup/mssqlInstances';
import { vaultFilterFields } from '../backup/vaultRows';
import { slaEventFilterFields } from '../backup/slaEventFilter';
import { packageCatalogFilterFields } from '../admin/packageCatalogFilter';
import { patchAdvisoryFilterFields } from '../admin/patchAdvisoryFilter';
import { monitorDeviceFilterFields } from '../monitoring/monitorDeviceFilter';
import { monitorFilterFields } from '../monitoring/monitorFilterCatalog';
import { networkCheckFilterFields } from '../monitors/networkCheckFilter';
import { peripheralEventFilterFields } from '../peripherals/peripheralEvents';
import { peripheralPolicyFilterFields } from '../peripherals/peripheralPolicyFilter';
import { snmpTemplateFilterFields } from '../snmp/SNMPTemplateList';
import { ruleFilterFields } from '../monitoring/ruleListFilter';
import { applicationDeviceFilterFields } from '../software/softwareDeviceList';
import { policyFilterFields } from '../software/softwarePolicyFilter';
import { fleetFindingFilterFields } from '../fleet/findingFilterCatalog';
import { flowFilterFields } from '../flows/flowFilterCatalog';
import { recommendationFilterFields } from '../security/recommendationFilter';
import { ruleSetFilterFields } from '../security/detectionRules/ruleSetFilter';
import { edrFilterFields } from '../security/edr/edrFilter';
import { threatFilterFields } from '../security/threatFilterCatalog';
import { findingFilterFields } from '../security/threats/findingFilters';
import { NOT_REPORTED_CONDITION } from '../security/securityDeviceList';
import { discoveryJobFilterFields, discoveryProfileFilterFields, networkChangeFilterFields } from '../discovery/discoveryFilterFields';
import { networkAssetFilterFields } from '../networkAssets/networkAssetFilters';
import { printerFilterFields } from '../networkAssets/printerFilters';
import { invoiceFilterFields } from '../billing/invoiceListFilter';
import { quoteFilterFields } from '../billing/quotes/quoteColumns';
import { catalogItemFilterFields } from '../settings/CatalogItemsTab';
import { deliverableFilterFields } from '../deliverables/DeliverableTable';
import { trustAccessFilterFields } from '../trustCenter/TrustAccessRequestList';
import { contractFilterFields } from '../contracts/contractColumns';
import { onedriveFilterFields } from '../onedrive/onedriveDeviceList';
import { organizationFilterFields } from '../organizations/board/organizationFilterCatalog';
import { vendorUpdatesFilterFields } from '../patches/vendorUpdatesList';
import { patchFilterFields } from '../patches/patchDeviceList';
import { patchOperationFilterFields } from '../patches/patchHistory';
import { patchJobResultFilterFields } from '../patches/patchJobResults';
import { patchJobFilterFields } from '../patches/PatchJobsList';
import { patchListFilterFields } from '../patches/patchListFilterCatalog';
import { factFamilyLabel } from './facts';
import { factFilterFields } from './facts/factRequest';
import { SECURITY_FACT_COLUMNS } from './facts/security';
import { postureFilterFields } from './fleetPostureList';
import { apiKeyFilterFields } from '../settings/ApiKeyList';
import { tenantVariableFilterFields } from '../settings/TenantVariablesPage';
import { psaConnectionFilterFields } from '../psa/PsaConnectionList';
import { psaTicketFilterFields } from '../psa/PsaTicketList';
import { scriptFilterFields } from '../scripts/scriptFilterCatalog';
import { softwareRemovalFilterFields } from '../software/removal/removalColumn';
import { softwareTitleFilterFields } from '../software/titles/titleFilterCatalog';
import { ticketFilterFields } from '../tickets/ticketFilterCatalog';
import { connectionFilterFields } from './DeviceNetworkConnections';
import { DeviceFilterToolbar, type DeviceFilterToolbarProps } from './DeviceFilterToolbar';
import { summarizeCondition } from './FilterValueEditor';
import { PageFilterFieldsContext } from './pageFilterFields';
import { useDeviceFilterFields } from './useDeviceFilterFields';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
}));

const bar = (props: Partial<DeviceFilterToolbarProps>) => (
  <DeviceFilterToolbar value={null} onChange={vi.fn()} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} {...props} />
);

type Factory = (t: never) => FilterFieldDefinition[];

/** The security facts as the security pages offer them, whatever the server says about facts (#15690). */
const securityFactFilterFields: Factory = (t) =>
  factFilterFields('security', { answer: null, own: 'security' }, SECURITY_FACT_COLUMNS.filterLabels(t), factFamilyLabel('security', t));

/**
 * Every page's filter fields, with the namespace the page translates them in.
 * A new page's factory is added here (the scan below fails until it is).
 */
const FACTORIES: Record<string, { factory: Factory; ns: string }> = {
  accountingMappingFilterFields: { factory: (t) => accountingMappingFilterFields(t, 'QuickBooks'), ns: 'integrations' },
  alertGroupFilterFields: { factory: alertGroupFilterFields, ns: 'alerts' },
  apiKeyFilterFields: { factory: apiKeyFilterFields, ns: 'settings' },
  alertFilterFields: { factory: alertFilterFields, ns: 'alerts' },
  backupJobFilterFields: { factory: backupJobFilterFields, ns: 'backup' },
  hypervVmFilterFields: { factory: hypervVmFilterFields, ns: 'backup' },
  recoveryTokenFilterFields: { factory: recoveryTokenFilterFields, ns: 'backup' },
  instanceFilterFields: { factory: instanceFilterFields, ns: 'backup' },
  vaultFilterFields: { factory: vaultFilterFields, ns: 'backup' },
  slaEventFilterFields: { factory: slaEventFilterFields, ns: 'backup' },
  packageCatalogFilterFields: { factory: packageCatalogFilterFields, ns: 'admin' },
  patchAdvisoryFilterFields: { factory: patchAdvisoryFilterFields, ns: 'admin' },
  catalogItemFilterFields: { factory: catalogItemFilterFields, ns: 'settings' },
  connectionFilterFields: { factory: (t) => connectionFilterFields(t), ns: 'devices' },
  deliverableFilterFields: { factory: deliverableFilterFields, ns: 'deliverables' },
  trustAccessFilterFields: { factory: trustAccessFilterFields, ns: 'organizations' },
  monitorDeviceFilterFields: { factory: monitorDeviceFilterFields, ns: 'monitoring' },
  monitorFilterFields: { factory: monitorFilterFields, ns: 'monitoring' },
  networkCheckFilterFields: { factory: networkCheckFilterFields as Factory, ns: 'common' },
  peripheralEventFilterFields: { factory: (t) => peripheralEventFilterFields(t, null), ns: 'peripherals' },
  peripheralPolicyFilterFields: { factory: peripheralPolicyFilterFields, ns: 'peripherals' },
  snmpTemplateFilterFields: { factory: snmpTemplateFilterFields, ns: 'common' },
  ruleFilterFields: { factory: ruleFilterFields, ns: 'monitoring' },
  jobFilterFields: { factory: jobFilterFields, ns: 'scripts' },
  applicationDeviceFilterFields: { factory: applicationDeviceFilterFields, ns: 'policies' },
  policyFilterFields: { factory: policyFilterFields, ns: 'policies' },
  ticketFilterFields: { factory: ticketFilterFields, ns: 'tickets' },
  fleetFindingFilterFields: { factory: fleetFindingFilterFields, ns: 'common' },
  flowFilterFields: { factory: flowFilterFields, ns: 'flows' },
  recommendationFilterFields: { factory: recommendationFilterFields, ns: 'security' },
  securityFactFilterFields: { factory: securityFactFilterFields, ns: 'factsSecurity' },
  ruleSetFilterFields: { factory: ruleSetFilterFields, ns: 'security' },
  edrFilterFields: { factory: edrFilterFields, ns: 'security' },
  threatFilterFields: { factory: threatFilterFields, ns: 'security' },
  findingFilterFields: { factory: findingFilterFields as Factory, ns: 'threatFilters' },
  networkAssetFilterFields: {
    factory: (t) => networkAssetFilterFields(t, {
      organizations: [{ id: 'o1', name: 'Acme' }],
      sites: [{ id: 's1', name: 'Lab', orgName: 'Acme' }],
      profiles: [{ id: 'p1', name: 'Weekly scan', count: 2 }],
      networks: [{ cidr: '192.0.2.0/24', orgName: 'Acme' }],
    }, null),
    ns: 'networkAssets',
  },
  discoveryProfileFilterFields: {
    factory: (t) => discoveryProfileFilterFields(t, { profileNames: { p1: 'Weekly scan' }, profileNamesState: 'known', askedProfile: 'gone' }),
    ns: 'discovery',
  },
  discoveryJobFilterFields: {
    factory: (t) => discoveryJobFilterFields(t, {
      profileNames: { p1: 'Weekly scan' }, profileNamesState: 'known', askedProfile: 'gone', subnets: ['192.0.2.0/24'],
    }),
    ns: 'discovery',
  },
  networkChangeFilterFields: {
    factory: (t) => networkChangeFilterFields(t, {
      profileNames: { p1: 'Weekly scan' }, profileNamesState: 'known', askedProfile: 'gone', baseline: { id: 'b1', subnet: null },
    }),
    ns: 'discovery',
  },
  printerFilterFields: {
    factory: (t) => printerFilterFields(t, {
      organizations: [{ id: 'o1', name: 'Acme' }],
      sites: [{ id: 's1', name: 'Lab', orgName: 'Acme' }],
    }, null),
    ns: 'networkAssets',
  },
  invoiceFilterFields: { factory: invoiceFilterFields, ns: 'billing' },
  quoteFilterFields: { factory: quoteFilterFields, ns: 'billing' },
  contractFilterFields: { factory: contractFilterFields, ns: 'billing' },
  onedriveFilterFields: { factory: onedriveFilterFields, ns: 'common' },
  organizationFilterFields: { factory: organizationFilterFields, ns: 'organizations' },
  vendorUpdatesFilterFields: { factory: vendorUpdatesFilterFields, ns: 'patches' },
  pax8CompanyFilterFields: { factory: pax8CompanyFilterFields, ns: 'integrations' },
  pax8SubscriptionFilterFields: { factory: pax8SubscriptionFilterFields, ns: 'integrations' },
  patchFilterFields: { factory: patchFilterFields, ns: 'patches' },
  patchJobFilterFields: { factory: patchJobFilterFields, ns: 'patches' },
  patchJobResultFilterFields: { factory: patchJobResultFilterFields, ns: 'patches' },
  patchListFilterFields: { factory: patchListFilterFields, ns: 'patches' },
  patchOperationFilterFields: { factory: patchOperationFilterFields, ns: 'patches' },
  postureFilterFields: { factory: postureFilterFields, ns: 'devices' },
  psaConnectionFilterFields: { factory: psaConnectionFilterFields as Factory, ns: 'common' },
  psaTicketFilterFields: { factory: psaTicketFilterFields as Factory, ns: 'common' },
  runFilterFields: { factory: runFilterFields, ns: 'settings' },
  scriptFilterFields: { factory: scriptFilterFields, ns: 'scripts' },
  tenantVariableFilterFields: { factory: tenantVariableFilterFields, ns: 'settings' },
  softwareRemovalFilterFields: { factory: softwareRemovalFilterFields, ns: 'policies' },
  softwareTitleFilterFields: { factory: softwareTitleFilterFields, ns: 'policies' },
};

/** Hooks that give a filter bar its fields, as a preset's does; each is checked by its own test below. */
const FIELD_HOOKS: Record<string, unknown> = { useDeviceFilterFields };

/**
 * What a `<FilterBar>` in this source is given that cannot be checked here: its
 * fields must be a name, set from a listed factory (`useMemo(() => xFilterFields(t), …)`,
 * which may take more than `t`) or a listed hook. A bar with the search alone says so
 * with an empty list, which has no label to check.
 */
function uncheckedBarFields(source: string): string[] {
  return [...source.matchAll(/<FilterBar(?=\s)/g)].flatMap((m) => {
    const name = /\sfields=\{([^}]*)\}/.exec(source.slice(m.index))?.[1]!.trim() ?? 'no fields';
    if (name === '[]') return [];
    if (!/^\w+$/.test(name)) return [name];
    const set = new RegExp(`const ${name}(?::[^=]+)? = (?:useMemo(?:<[^(]*>)?\\(\\s*\\(\\)\\s*=>\\s*(\\w+)\\(t[,)]|(\\w+)\\(\\))`).exec(source);
    const known = set && ((set[1] && set[1] in FACTORIES) || (set[2] && set[2] in FIELD_HOOKS));
    return known ? [] : [name];
  });
}

/** Calls the factory with English, recording each key it names that has no English text. */
function build({ factory, ns }: { factory: Factory; ns: string }): { fields: FilterFieldDefinition[]; missing: string[] } {
  const missing: string[] = [];
  const t = ((key: string, options?: Record<string, unknown>) => {
    if (!i18n.exists(key, { lng: 'en', ns })) missing.push(key);
    return i18n.t(key, { lng: 'en', ns, ...options });
  }) as never;
  return { fields: factory(t), missing };
}

describe.each(Object.entries(FACTORIES))('%s', (_name, entry) => {
  const { fields, missing } = build(entry);

  it('names only locale keys that exist', () => {
    expect(missing).toEqual([]);
  });

  it.each(fields.map((f) => [f.key, f] as const))('%s has a label and a label for each value', (_key, field) => {
    expect(field.label.trim()).not.toBe('');
    expect(field.label).not.toBe(field.key);
    for (const value of field.enumValues ?? []) {
      expect(field.enumLabels?.[value]?.trim(), `${field.key} = ${value}`).toBeTruthy();
    }
  });
});

describe('every page builds its filter fields from a listed factory', () => {
  const root = join(__dirname, '..', '..');
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) sources.push(path);
    }
  };
  walk(root);

  it('each exported *FilterFields factory is listed', () => {
    const exported = sources.flatMap((path) =>
      Array.from(readFileSync(path, 'utf8').matchAll(/export function (\w+FilterFields)\(t\b/g), (m) => m[1]!),
    );
    expect(exported.length).toBeGreaterThan(0);
    expect(exported.filter((name) => !(name in FACTORIES))).toEqual([]);
  });

  /**
   * Shared parts that hand on the fields their caller gave them; they are no
   * page and name no field themselves. One exact expression per file, so any
   * other inline use there still fails, and no page belongs here.
   */
  const HANDED_ON: Record<string, string> = {
    // The shared filter bar's Advanced editor: the page's `fields` that its source supports, copied from a readonly list.
    'components/shared/filter/AdvancedFilter.tsx': '[...lookup.offered]',
    // The rule editor: the fields its caller offers at one row, or all of the caller's.
    'components/filters/ConditionGroup.tsx': 'fieldsAt?.([...path, index], condition) ?? filterFields',
  };

  it('each list is handed its filter fields by name, never inline', () => {
    const offenders: string[] = [];
    const handedOn: string[] = [];
    for (const path of sources) {
      const file = relative(root, path);
      for (const m of readFileSync(path, 'utf8').matchAll(/filterFields=\{([^}]*)\}/g)) {
        if (/^\s*\w+\s*$/.test(m[1]!)) continue;
        if (HANDED_ON[file] === m[1]!.trim()) handedOn.push(file);
        else offenders.push(`${file}: ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
    // Each exception is still in use, once.
    expect(handedOn.sort()).toEqual(Object.keys(HANDED_ON).sort());
  });

  it('each page computes its filterFields from a listed factory, not inline', () => {
    const offenders: string[] = [];
    for (const path of sources) {
      for (const m of readFileSync(path, 'utf8').matchAll(/const filterFields = useMemo\(([^;]*)/g)) {
        const call = /^\s*\(\)\s*=>\s*(\w+)\(t\)/.exec(m[1]!);
        if (!call || !(call[1]! in FACTORIES)) offenders.push(relative(root, path));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('each filter bar is given its fields by a listed factory or hook', () => {
    let bars = 0;
    const offenders: string[] = [];
    for (const path of sources) {
      // The bar's own test helper is no page.
      if (relative(root, path) === 'components/shared/filter/testHost.tsx') continue;
      const source = readFileSync(path, 'utf8');
      bars += [...source.matchAll(/<FilterBar\s/g)].length;
      offenders.push(...uncheckedBarFields(source).map((name) => `${relative(root, path)}: ${name}`));
    }
    expect(bars).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it.each([
    ['fields it does not name', '<FilterBar state={s} {...rest} />'],
    ['inline fields', '<FilterBar state={s} fields={[{ key: "x", label: "x" }]} testId="b" />'],
    ['a list made on the page', 'const fields = [{ key: "x", label: "x" }];\n<FilterBar state={s}\n  fields={fields} />'],
    ['a factory that is not listed', 'const fields = useMemo(() => unlistedFilterFields(t), [t]);\n<FilterBar fields={fields} />'],
    ['a factory that is not listed, with choices', 'const fields = useMemo(() => unlistedFilterFields(t, choices), [t]);\n<FilterBar fields={fields} />'],
    ['a hook that is not listed', 'const fields = useTicketFilterFields();\n<FilterBar fields={fields} />'],
  ])('refuses a bar with %s', (_case, source) => {
    expect(uncheckedBarFields(source)).toHaveLength(1);
  });

  it('takes a bar with the search alone', () => {
    expect(uncheckedBarFields('<FilterBar state={s} fields={[]} testId="b" />')).toEqual([]);
  });

  it('takes a bar with a listed factory or hook', () => {
    expect(uncheckedBarFields('const fields = useMemo(() => patchFilterFields(t), [t]);\n<FilterBar state={s} fields={fields} />')).toEqual([]);
    expect(uncheckedBarFields('const fields = useMemo(() => networkAssetFilterFields(t, choices, filter), [t]);\n<FilterBar state={s} fields={fields} />')).toEqual([]);
    expect(uncheckedBarFields('const fields = useDeviceFilterFields();\n<FilterBar state={s} fields={fields} />')).toEqual([]);
  });

  it('a listed factory that names a field without a label is found', () => {
    const factory = ((t: (key: string) => string) => [
      { key: 'ticket.stage', label: t('patchComplianceView.fields.noSuchField'), category: 'ticket', type: 'string', operators: ['equals'] },
    ]) as unknown as Factory;
    expect(build({ factory, ns: 'patches' }).missing).toEqual(['patchComplianceView.fields.noSuchField']);
  });
});

describe('useDeviceFilterFields', () => {
  it('gives every field of the catalog, and the page’s, a label and a category in words', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pageFields = build(FACTORIES.patchFilterFields!).fields;
    const { result } = renderHook(() => useDeviceFilterFields(), {
      wrapper: ({ children }) => <PageFilterFieldsContext.Provider value={pageFields}>{children}</PageFilterFieldsContext.Provider>,
    });
    expect(result.current.length).toBeGreaterThan(pageFields.length);
    for (const field of result.current) {
      expect(field.label.trim(), field.key).not.toBe('');
      expect(field.label, field.key).not.toBe(field.key);
      expect(field.categoryLabel, field.key).toBeTruthy();
      expect(field.categoryLabel, field.key).not.toBe(field.category);
    }
    expect(warn.mock.calls.filter(([msg]) => String(msg).startsWith('[i18n] missing key'))).toEqual([]);
    warn.mockRestore();
  });
});

describe('the filter controls show a page field by its own label', () => {
  const firewall = build(FACTORIES.securityFactFilterFields!).fields.find((f) => f.key === 'securityStatus.firewallEnabled');
  const method = build(FACTORIES.securityFactFilterFields!).fields.find((f) => f.key === 'securityStatus.encryptionMethod')!;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());
  // Each test file gets its own i18n module, and nothing above looks up these
  // controls' keys, so the handler's once-per-key report is not used up yet.
  const missingKeyWarnings = () => warn.mock.calls.filter(([msg]: unknown[]) => String(msg).startsWith('[i18n] missing key'));

  it('the Add filter menu names the field without a missing key', () => {
    render(
      <PageFilterFieldsContext.Provider value={[firewall!]}>
        {bar({})}
      </PageFilterFieldsContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.getByTestId('filter-add-field-securityStatus.firewallEnabled')).toHaveTextContent('Firewall');
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('the chip and its editor name the field and the value by their labels', () => {
    render(
      <PageFilterFieldsContext.Provider value={[method]}>
        {bar({ value: { operator: 'AND', conditions: [{ field: method.key, operator: 'equals', value: 'bitlocker' }] } })}
      </PageFilterFieldsContext.Provider>,
    );
    expect(screen.getByTestId(`filter-chip-${method.key}`)).toHaveTextContent('Encryption method is BitLocker');
    fireEvent.click(screen.getByTestId(`filter-chip-${method.key}`));
    expect(screen.getByRole('dialog')).toHaveTextContent(/^Encryption method/);
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('a list of values reads as their labels', () => {
    expect(summarizeCondition(method, { field: method.key, operator: 'in', value: ['bitlocker', 'filevault'] }))
      .toBe('Encryption method is any of BitLocker, FileVault');
  });
});

// #13852: every security page offers "Not reported", a quick filter on the
// projection's `reported` field; the chip and the field read as labels.
describe('the Not reported filter reads as labels on every security page', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());
  const missingKeyWarnings = () => warn.mock.calls.filter(([msg]: unknown[]) => String(msg).startsWith('[i18n] missing key'));

  it('the security facts have the reported field, by its label', () => {
    const field = build(FACTORIES.securityFactFilterFields!).fields.find((f) => f.key === NOT_REPORTED_CONDITION.field)!;
    expect(field).toMatchObject({ type: 'boolean', label: 'Security report' });
  });

  it('the Not reported chip reads as the field\'s label and a yes/no value', () => {
    const field = build(FACTORIES.securityFactFilterFields!).fields.find((f) => f.key === NOT_REPORTED_CONDITION.field)!;
    render(
      <PageFilterFieldsContext.Provider value={[field]}>
        {bar({ value: { operator: 'AND', conditions: [NOT_REPORTED_CONDITION] } })}
      </PageFilterFieldsContext.Provider>,
    );
    expect(screen.getByTestId(`filter-chip-${field.key}`)).toHaveTextContent('Security report is No');
    expect(summarizeCondition(field, { ...NOT_REPORTED_CONDITION, value: true })).toBe('Security report is Yes');
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('the quick filter\'s label and the field\'s label are translated in every locale', () => {
    const locales = join(__dirname, '..', '..', 'locales');
    const all = readdirSync(locales).filter((name) => statSync(join(locales, name)).isDirectory());
    expect(all).toHaveLength(8);
    for (const locale of all) {
      const security = JSON.parse(readFileSync(join(locales, locale, 'security.json'), 'utf8')) as {
        securityDeviceList?: { notReported?: string };
      };
      expect(security.securityDeviceList?.notReported?.trim(), `${locale} notReported`).toBeTruthy();
      const facts = JSON.parse(readFileSync(join(locales, locale, 'factsSecurity.json'), 'utf8')) as { fields?: { reported?: string } };
      expect(facts.fields?.reported?.trim(), `${locale} reported`).toBeTruthy();
    }
    expect(i18n.t('security:securityDeviceList.notReported', { lng: 'en' })).toBe('Not reported');
  });
});

// Every filter field a shared-list page offers reads as a label (#13852): the
// field's own label comes from a locale key the page names, and each enum value
// has a label. The filter controls show those labels in the "Add filter" menu,
// the chip and its value, rather than looking the field up again under their
// own locale keys (which only the device catalog has).
import '@/lib/i18n';

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';

import { encryptionFilterFields } from '../security/EncryptionPage';
import { firewallFilterFields } from '../security/FirewallPage';
import { passwordPolicyFilterFields } from '../security/PasswordPolicyPage';
import { antivirusFilterFields } from '../security/antivirusDeviceList';
import { NOT_REPORTED_CONDITION } from '../security/securityDeviceList';
import { onedriveFilterFields } from '../onedrive/onedriveDeviceList';
import { vendorUpdatesFilterFields } from '../patches/vendorUpdatesList';
import { patchFilterFields } from '../patches/patchDeviceList';
import { postureFilterFields } from './fleetPostureList';
import { softwareRemovalFilterFields } from '../software/removal/removalColumn';
import { FilterAddDropdown } from './FilterAddDropdown';
import { Chip } from './FilterChipBar';
import { summarizeCondition } from './FilterValueEditor';
import { PageFilterFieldsContext } from './pageFilterFields';

type Factory = (t: never) => FilterFieldDefinition[];

/**
 * Every page's filter fields, with the namespace the page translates them in.
 * A new page's factory is added here (the scan below fails until it is).
 */
const FACTORIES: Record<string, { factory: Factory; ns: string }> = {
  encryptionFilterFields: { factory: encryptionFilterFields, ns: 'security' },
  firewallFilterFields: { factory: firewallFilterFields, ns: 'security' },
  passwordPolicyFilterFields: { factory: passwordPolicyFilterFields, ns: 'security' },
  antivirusFilterFields: { factory: antivirusFilterFields, ns: 'security' },
  onedriveFilterFields: { factory: onedriveFilterFields, ns: 'common' },
  vendorUpdatesFilterFields: { factory: vendorUpdatesFilterFields, ns: 'patches' },
  patchFilterFields: { factory: patchFilterFields, ns: 'patches' },
  postureFilterFields: { factory: postureFilterFields, ns: 'devices' },
  softwareRemovalFilterFields: { factory: softwareRemovalFilterFields, ns: 'policies' },
};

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
});

describe('the filter controls show a page field by its own label', () => {
  const [firewall] = build(FACTORIES.firewallFilterFields!).fields;
  const method = build(FACTORIES.encryptionFilterFields!).fields.find((f) => f.key === 'securityStatus.encryptionMethod')!;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());
  // Each test file gets its own i18n module, and nothing above looks up these
  // controls' keys, so the handler's once-per-key report is not used up yet.
  const missingKeyWarnings = () => warn.mock.calls.filter(([msg]: unknown[]) => String(msg).startsWith('[i18n] missing key'));

  it('the Add filter menu names the field without a missing key', () => {
    render(
      <PageFilterFieldsContext.Provider value={[firewall!]}>
        <FilterAddDropdown onSelect={vi.fn()} />
      </PageFilterFieldsContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('filter-add-button'));
    expect(screen.getByTestId('filter-add-field-securityStatus.firewallEnabled')).toHaveTextContent('Firewall');
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('the chip and its editor name the field and the value by their labels', () => {
    render(
      <PageFilterFieldsContext.Provider value={[method]}>
        <Chip condition={{ field: method.key, operator: 'equals', value: 'bitlocker' }} onChange={vi.fn()} onRemove={vi.fn()} defaultOpen />
      </PageFilterFieldsContext.Provider>,
    );
    expect(screen.getByTestId(`filter-chip-${method.key}`)).toHaveTextContent('Method is BitLocker');
    expect(screen.getByRole('dialog')).toHaveTextContent(/^Method/);
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('a list of values reads as their labels', () => {
    expect(summarizeCondition(method, { field: method.key, operator: 'in', value: ['bitlocker', 'filevault'] }))
      .toBe('Method is any of BitLocker, FileVault');
  });
});

// #13852: every security page offers "Not reported", a quick filter on the
// projection's `reported` field; the chip and the field read as labels.
describe('the Not reported filter reads as labels on every security page', () => {
  const SECURITY = ['encryptionFilterFields', 'firewallFilterFields', 'passwordPolicyFilterFields', 'antivirusFilterFields'];
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());
  const missingKeyWarnings = () => warn.mock.calls.filter(([msg]: unknown[]) => String(msg).startsWith('[i18n] missing key'));

  it.each(SECURITY)('%s ends with the reported field, by its label', (name) => {
    const field = build(FACTORIES[name]!).fields.at(-1)!;
    expect(field).toMatchObject({ key: NOT_REPORTED_CONDITION.field, type: 'boolean', label: 'Security report received' });
  });

  it('the Not reported chip reads as the field\'s label and a yes/no value', () => {
    const field = build(FACTORIES.firewallFilterFields!).fields.find((f) => f.key === NOT_REPORTED_CONDITION.field)!;
    render(
      <PageFilterFieldsContext.Provider value={[field]}>
        <Chip condition={NOT_REPORTED_CONDITION} onChange={vi.fn()} onRemove={vi.fn()} />
      </PageFilterFieldsContext.Provider>,
    );
    expect(screen.getByTestId(`filter-chip-${field.key}`)).toHaveTextContent('Security report received is No');
    expect(summarizeCondition(field, { ...NOT_REPORTED_CONDITION, value: true })).toBe('Security report received is Yes');
    expect(missingKeyWarnings()).toEqual([]);
  });

  it('the quick filter\'s label and the field\'s label are translated in every locale', () => {
    const locales = join(__dirname, '..', '..', 'locales');
    const all = readdirSync(locales).filter((name) => statSync(join(locales, name)).isDirectory());
    expect(all).toHaveLength(8);
    for (const locale of all) {
      const security = JSON.parse(readFileSync(join(locales, locale, 'security.json'), 'utf8')) as {
        securityDeviceList?: { notReported?: string; securityReport?: string };
      };
      expect(security.securityDeviceList?.notReported?.trim(), `${locale} notReported`).toBeTruthy();
      expect(security.securityDeviceList?.securityReport?.trim(), `${locale} securityReport`).toBeTruthy();
    }
    expect(i18n.t('security:securityDeviceList.notReported', { lng: 'en' })).toBe('Not reported');
  });
});

import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { checkNetworkAssetFilter, NETWORK_ASSET_FILTER_RULES, type FilterCondition } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { fieldLookup, fieldsToAdd } from '../shared/filter/fieldLookup';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { parseListHash } from '../shared/list/useListHashState';
import { PRINTERS_TABS } from '../monitoring/printers/printersHash';
import { PRINTER_LEGACY_KEYS, PRINTER_LEGACY_SORTS } from './legacyPrinterKeys';
import { printerFields, printerSupports } from './printerFilters';

const t = i18n.t as unknown as TFunction;
const SITE = 'cccccccc-0000-4000-8000-000000000003';
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const group = (...conditions: FilterCondition[]) => ({ operator: 'AND' as const, conditions });

describe('printerFields', () => {
  const one = printerFields(t, { organizations: null, sites: [{ id: SITE, name: 'HQ' }] });
  const all = printerFields(t, { organizations: [{ id: ORG, name: 'Contoso' }], sites: [{ id: SITE, name: 'HQ', orgName: 'Contoso' }] });

  it('offers the organization only with several', () => {
    expect(one.map((f) => f.key)).toEqual(['printerState', 'runsOutWithinDays', 'site', 'model']);
    expect(all.map((f) => f.key)).toEqual(['printerState', 'runsOutWithinDays', 'organization', 'site', 'model']);
    expect(all.find((f) => f.key === 'site')!.enumLabels).toEqual({ [SITE]: 'HQ, Contoso' });
  });

  it('has the operators and values of the rules, and the bar offers each', () => {
    for (const field of all) expect(new Set(field.operators)).toEqual(new Set(NETWORK_ASSET_FILTER_RULES[field.key as 'site'].operators));
    const offered = fieldsToAdd(fieldLookup(all), null, printerSupports);
    expect(offered.map((f) => [f.key, f.operators, f.enumValues])).toEqual(all.map((f) => [f.key, f.operators, f.enumValues]));
    for (const { key, operators, enumValues } of all) {
      for (const operator of operators) {
        for (const value of enumValues ?? [key === 'model' ? 'a' : 14]) {
          const held = operator === 'in' || operator === 'notIn' ? [value] : value;
          expect(checkNetworkAssetFilter(group(where(key, operator, held)), 'printers'), `${key} ${operator}`).toBeNull();
        }
      }
    }
  });

  it('names the states', () => {
    expect(one[0]!.enumLabels).toEqual({
      critical: 'Critical', low: 'Low', not_reporting: 'Not reporting', no_supply_data: 'No supply data', ok: 'OK', not_monitored: 'Not monitored',
    });
    expect(one.map((f) => f.label)).toEqual(['Printer state', 'Runs out within (days)', 'Site', 'Model']);
  });
});

describe('printerSupports', () => {
  it('refuses a field, operator or value it does not know, and names the place', () => {
    expect(printerSupports(group(where('printerState', 'equals', 'low'), where('runsOutWithinDays', 'lessThanOrEquals', 14)))).toEqual({ ok: true });
    for (const bad of [where('hostname', 'contains', 'a'), where('type', 'equals', 'nas'), where('model', 'equals', 'a'), where('printerState', 'equals', 'bogus'), where('runsOutWithinDays', 'lessThanOrEquals', -1)]) {
      expect(printerSupports(group(where('printerState', 'equals', 'low'), bad))).toMatchObject({ ok: false, unsupported: [{ path: [1] }] });
    }
  });
});

describe('old addresses of Printers', () => {
  it.each<[string, object | undefined | null]>([
    ['all', undefined],
    ['', undefined],
    ['monitored', where('printerState', 'notEquals', 'not_monitored')],
    ['attention', where('printerState', 'in', ['critical', 'low'])],
    ['runs_out_soon', where('runsOutWithinDays', 'lessThanOrEquals', 14)],
    ['not_reporting', where('printerState', 'equals', 'not_reporting')],
    ['not_monitored', where('printerState', 'equals', 'not_monitored')],
    ['bogus', null],
    // A state of the new field was never one of the old key.
    ['critical', null],
    ['toString', null],
  ])('state=%s', (state, expected) => {
    const now = PRINTER_LEGACY_KEYS.state!([state]);
    expect(now).toEqual(expected);
    if (now) expect(printerSupports(group(now as FilterCondition))).toEqual({ ok: true });
  });

  it('the tab, the site and the period stay', () => {
    const next = translateLegacyFilterKeys(`#usage&site=${SITE}&state=attention&q=hp&period=last90`, { knownTabs: PRINTERS_TABS, legacyKeys: PRINTER_LEGACY_KEYS });
    expect(next).toMatch(new RegExp(`^#usage&site=${SITE}&q=hp&period=last90&filters=`));
    expect(parseListHash(next, { knownTabs: PRINTERS_TABS }).filter).toEqual(group(where('printerState', 'in', ['critical', 'low'])));
  });

  it('the sorts', () => {
    expect(PRINTER_LEGACY_SORTS).toEqual({
      printer: 'name', org: 'organization', site: 'site', lowest: 'lowest', runsOut: 'runsOut', pages: 'pages', lastReading: 'lastReading',
    });
    expect(PRINTER_LEGACY_SORTS.bogus).toBeUndefined();
  });
});

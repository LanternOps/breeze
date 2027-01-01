import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import {
  checkNetworkAssetFilter,
  MAX_LIST_FILTER_CONDITIONS,
  NETWORK_ASSET_FILTER_RULES,
  type FilterCondition,
  type FilterConditionGroup,
  type FilterFieldDefinition,
} from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { defaultFilterValue } from '../filters/defaultFilterValue';
import { fieldLookup, fieldsToAdd } from '../shared/filter/fieldLookup';
import {
  networkAssetFields,
  networkAssetFilterSupports,
  networkAssetQuickFilters,
  withHeldChoices,
  type NetworkAssetFilterChoices,
} from './networkAssetFilters';

const t = i18n.t as unknown as TFunction;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ORG_A, ORG_B, SITE, PROFILE, GONE] = [id(1), id(2), id(3), id(4), id(99)] as [string, string, string, string, string];

const ONE_ORG: NetworkAssetFilterChoices = {
  organizations: null,
  sites: [{ id: SITE, name: 'HQ' }],
  profiles: [{ id: PROFILE, name: 'Office', count: 12 }],
  networks: [{ cidr: '10.0.0.0/24' }],
};
const ALL_ORGS: NetworkAssetFilterChoices = {
  organizations: [{ id: ORG_A, name: 'Contoso' }, { id: ORG_B, name: 'Fabrikam' }],
  sites: [{ id: SITE, name: 'HQ', orgName: 'Contoso' }],
  profiles: null,
  networks: [
    { cidr: '10.0.0.0/24', orgName: 'Contoso' },
    { cidr: '10.0.0.0/24', orgName: 'Fabrikam' },
    { cidr: '10.9.0.0/16', orgName: 'Fabrikam' },
  ],
};
const where = (field: string, operator: string, value: unknown = '') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const byKey = (fields: FilterFieldDefinition[]) => Object.fromEntries(fields.map((f) => [f.key, f]));

/** Every value the field's own inputs can hold for the operator. */
function valuesOf(field: FilterFieldDefinition, operator: FilterFieldDefinition['operators'][number]): unknown[] {
  if (operator === 'in' || operator === 'notIn') return [...field.enumValues!.map((v) => [v]), field.enumValues];
  if (field.enumValues) return field.enumValues;
  if (field.type === 'boolean') return [true, false];
  if (field.type === 'datetime' && !operator.endsWith('Last')) return ['2026-12-01', '2026-12-01T10:00:00.000Z'];
  if (field.type === 'string') return ['a'];
  return [defaultFilterValue(field, operator)];
}

describe('networkAssetFields', () => {
  it.each([['one organization', ONE_ORG], ['all organizations', ALL_ORGS]])('%s: each field and operator is one the API takes', (_name, choices) => {
    const fields = networkAssetFields(t, choices);
    for (const field of fields) {
      expect(new Set(field.operators)).toEqual(new Set(NETWORK_ASSET_FILTER_RULES[field.key as 'site'].operators));
      for (const operator of field.operators) {
        for (const value of valuesOf(field, operator)) {
          expect(checkNetworkAssetFilter(and(where(field.key, operator, value)), 'api'), `${field.key} ${operator}`).toBeNull();
        }
      }
    }
  });

  it('holds every field of the API but the ones the organizations rule out', () => {
    const all = Object.entries(NETWORK_ASSET_FILTER_RULES).filter(([, rule]) => rule.where !== 'printers').map(([key]) => key);
    const keys = (choices: NetworkAssetFilterChoices) => networkAssetFields(t, choices).map((f) => f.key).sort();
    expect(keys(ONE_ORG)).toEqual(all.filter((key) => key !== 'organization').sort());
    expect(keys(ALL_ORGS)).toEqual(all.filter((key) => key !== 'profile').sort());
  });

  it('is offered whole by the bar, which asks `supports` with a sample value', () => {
    for (const choices of [ONE_ORG, ALL_ORGS]) {
      const fields = networkAssetFields(t, choices);
      const offered = fieldsToAdd(fieldLookup(fields), null, networkAssetFilterSupports('api'));
      expect(offered.map((f) => [f.key, f.operators, f.enumValues])).toEqual(fields.map((f) => [f.key, f.operators, f.enumValues]));
    }
  });

  it('offers network also when nothing was scanned', () => {
    const fields = networkAssetFields(t, { ...ONE_ORG, networks: [] });
    expect(byKey(fields).network!.enumValues).toEqual(['none', 'outside']);
    expect(fieldsToAdd(fieldLookup(fields), null, networkAssetFilterSupports('api')).some((f) => f.key === 'network')).toBe(true);
  });

  it('waits for a choice: no value is taken for the person', () => {
    for (const field of networkAssetFields(t, ONE_ORG).filter((f) => f.type === 'enum')) expect(field.operators[0], field.key).toBe('in');
  });

  it('names what it offers, with the customer beside a name that repeats', () => {
    const one = byKey(networkAssetFields(t, ONE_ORG));
    const all = byKey(networkAssetFields(t, ALL_ORGS));
    expect(one.site!.enumLabels).toEqual({ [SITE]: 'HQ' });
    expect(all.site!.enumLabels).toEqual({ [SITE]: 'HQ, Contoso' });
    expect(one.profile!.enumLabels).toEqual({ [PROFILE]: 'Office: 12' });
    expect(one.network!.enumLabels).toEqual({ '10.0.0.0/24': '10.0.0.0/24', none: 'No address', outside: 'Outside the scanned networks' });
    // One range of two customers is one choice and finds the assets of both.
    expect(all.network!.enumValues).toEqual(['10.0.0.0/24', '10.9.0.0/16', 'none', 'outside']);
    expect(all.network!.enumLabels).toMatchObject({ '10.0.0.0/24': '10.0.0.0/24', '10.9.0.0/16': '10.9.0.0/16, Fabrikam' });
    expect(one.type!.enumLabels!.access_point).toBe('Access Point');
    expect(one.collection!.enumLabels!.no_agent).toBe('No agent at the site');
  });

  it('has a text for every field, group and value', () => {
    for (const field of [...networkAssetFields(t, ONE_ORG), ...networkAssetFields(t, ALL_ORGS)]) {
      const texts = [field.label, field.categoryLabel!, ...Object.values(field.enumLabels ?? {})];
      for (const text of texts) expect(text).not.toMatch(/^[a-zA-Z]+[:.][a-zA-Z.]+$/);
      if (field.enumValues) expect(Object.keys(field.enumLabels!).sort()).toEqual([...field.enumValues].sort());
    }
  });

  it('an asset has several tags, so two of them are two conditions', () => {
    expect(byKey(networkAssetFields(t, ONE_ORG)).tags!.severalValues).toBe(true);
  });
});

describe('networkAssetQuickFilters', () => {
  it('are filters the API takes, and names of their own', () => {
    const chips = networkAssetQuickFilters(t);
    expect(chips.map((c) => c.label)).toEqual(['Outside the scanned networks', 'No address', 'Linked to a device']);
    for (const chip of chips) expect(checkNetworkAssetFilter(and(chip.condition), 'api')).toBeNull();
  });
});

describe('withHeldChoices', () => {
  const fields = networkAssetFields(t, ONE_ORG);
  const profileOf = (filter: FilterConditionGroup | null, state?: 'loading' | 'known' | 'failed') =>
    byKey(withHeldChoices(t, fields, filter, state)).profile!;

  it('keeps what the filter names as a choice, at any depth, so that it can be taken out', () => {
    const held = profileOf(and(where('type', 'in', ['nas']), or(where('profile', 'in', [GONE, PROFILE]), where('site', 'equals', SITE))));
    expect(held.enumValues).toEqual([GONE, PROFILE]);
    expect(held.enumLabels).toEqual({ [GONE]: 'Unknown profile', [PROFILE]: 'Office: 12' });
  });

  it('an id written in capitals is the same one, under the name it has', () => {
    const upper = 'ABCDEFAB-0000-4000-8000-000000000001';
    const [field] = withHeldChoices(t, networkAssetFields(t, { ...ONE_ORG, sites: [{ id: upper.toLowerCase(), name: 'Lab' }] }).filter((f) => f.key === 'site'), and(where('site', 'equals', upper)));
    expect(field!.enumValues).toEqual([upper]);
    expect(field!.enumLabels![upper]).toBe('Lab');
  });

  it('says "unknown" only of a list that was read', () => {
    const gone = and(where('profile', 'equals', GONE));
    expect(profileOf(gone).enumLabels![GONE]).toBe('Unknown profile');
    expect(profileOf(gone, 'loading').enumLabels![GONE]).toBe('Loading…');
    expect(profileOf(gone, 'failed').enumLabels![GONE]).toBe('Profile name not available');
  });

  it('leaves the fields as they are without such a condition', () => {
    expect(withHeldChoices(t, fields, null)).toEqual(fields);
    expect(withHeldChoices(t, fields, and(where('type', 'equals', 'nas'), where('site', 'equals', '')))).toEqual(fields);
  });
});

const NOT_HERE = 'This list cannot be filtered by that.';
const TOO_LARGE = 'This filter has too many conditions or is nested too deeply';

describe('networkAssetFilterSupports', () => {
  const supports = networkAssetFilterSupports('api');
  const unsupported = (group: FilterConditionGroup) => {
    const answer = supports(group);
    return answer.ok ? [] : answer.unsupported;
  };

  it('takes what the rules take', () => {
    expect(supports(and(where('type', 'equals', 'nas'), or(where('linked', 'equals', true), where('tags', 'isEmpty'))))).toEqual({ ok: true });
  });

  it('names every refusal with its place and a translated reason', () => {
    expect(
      unsupported(and(
        where('type', 'equals', 'toaster'),
        where('type', 'equals', 'nas'),
        or(where('network', 'in', ['10.0.0.0/24', '10.0.0.0/99']), where('hostname', 'contains', 'a')),
        where('site', 'in', []),
      )),
    ).toEqual([
      { path: [0], reason: NOT_HERE },
      { path: [2, 0], reason: '"10.0.0.0/99": not a valid CIDR range or IP address' },
      { path: [2, 1], reason: NOT_HERE },
      { path: [3], reason: 'This condition has no value' },
    ]);
  });

  it('refuses the other side\'s fields', () => {
    expect(supports(and(where('printerState', 'equals', 'low'))).ok).toBe(false);
    expect(networkAssetFilterSupports('printers')(and(where('type', 'equals', 'nas'))).ok).toBe(false);
  });

  it('refuses a filter that is larger than the API reads', () => {
    const many = (n: number) => and(...Array.from({ length: n }, () => where('manufacturer', 'contains', 'a')));
    expect(supports(many(MAX_LIST_FILTER_CONDITIONS))).toEqual({ ok: true });
    expect(unsupported(many(MAX_LIST_FILTER_CONDITIONS + 1))).toEqual([{ path: [MAX_LIST_FILTER_CONDITIONS], reason: TOO_LARGE }]);
    const leaf = where('type', 'equals', 'nas');
    expect(unsupported(and(or(and(or(leaf)))))).toEqual([{ path: [0, 0, 0], reason: TOO_LARGE }]);
    expect(unsupported(and(where('type', 'in', Array(501).fill('nas'))))).toEqual([{ path: [0], reason: TOO_LARGE }]);
    // 300 ids are few enough by number, but longer than the 8,000 characters of the parameter.
    expect(supports(and(where('site', 'in', Array(100).fill(SITE))))).toEqual({ ok: true });
    expect(unsupported(and(where('site', 'in', Array(300).fill(SITE))))).toEqual([{ path: [], reason: TOO_LARGE }]);
  });

  it.each(['api', 'printers'] as const)('refuses an empty group inside the filter, not an empty filter (%s)', (side) => {
    expect(networkAssetFilterSupports(side)(and())).toEqual({ ok: true });
    expect(networkAssetFilterSupports(side)(and(or()))).toEqual({ ok: false, unsupported: [{ path: [0], reason: 'Filter cannot be read' }] });
  });

  it('a network with an operator it does not take is not called a bad range', () => {
    expect(unsupported(and(where('network', 'notEquals', '10.0.0.0/24')))).toEqual([{ path: [0], reason: NOT_HERE }]);
  });
});

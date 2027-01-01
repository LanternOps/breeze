import { describe, expect, it } from 'vitest';
import { DEVICE_FACT_FAMILIES, DEVICE_FACTS, DEVICE_LIST_SECURITY_STATUS_SORT_KEYS, type DeviceFactsAnswer, type DeviceListQuery, type FilterCondition } from '@breeze/shared';
import { factFilterFields, factInRules, filterNeedsUnnamedFact, supportsFacts, withFactInclude, type FactOffer } from './factRequest';
import { familyOfField, familyOfSort, pageFieldOf, pageFieldsOf } from './pageFields';

// The five fields of the security report that are no shared facts (#15690).
// Every check holds whether or not `DEVICE_FACTS` defines them too.

const IS = ['equals', 'notEquals'];
const CHOICE = [...IS, 'in', 'notIn'];
const COUNT = [...IS, 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'];
const EXPECTED = [
  { key: 'securityStatus.encryptionStatus', type: 'enum', operators: CHOICE, values: ['encrypted', 'partial', 'unencrypted', 'unknown'] },
  { key: 'securityStatus.encryptionMethod', type: 'enum', operators: CHOICE, values: ['bitlocker', 'filevault', 'luks', 'zfs', 'none', 'unknown'] },
  { key: 'securityStatus.passwordPolicyCompliant', type: 'boolean', operators: [...IS, 'isNull', 'isNotNull'] },
  // No "is unknown": the release before refuses it on an account count.
  { key: 'securityStatus.localAccounts', type: 'number', operators: COUNT },
  { key: 'securityStatus.adminAccounts', type: 'number', operators: COUNT },
];
const KEYS = EXPECTED.map(({ key }) => key);
const FIREWALL = 'securityStatus.firewallEnabled';

const offer = (families: DeviceFactsAnswer['families']): FactOffer => ({
  answer: { families, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false } },
});
const OPEN = offer({ security: { list: true, group: true } });
const NONE: FactOffer = { answer: null };
const is = (field: string): FilterCondition => ({ field, operator: 'equals', value: true });
const and = (field: string) => ({ operator: 'AND' as const, conditions: [is(field)] });

describe('the page fields of the security report', () => {
  it('are these five, with the operators every server takes', () => {
    expect(pageFieldsOf('security')).toEqual(EXPECTED);
    for (const family of DEVICE_FACT_FAMILIES) if (family !== 'security') expect(pageFieldsOf(family)).toEqual([]);
    expect(pageFieldOf(FIREWALL)).toBeUndefined();
    for (const key of KEYS) expect(DEVICE_LIST_SECURITY_STATUS_SORT_KEYS as readonly string[], key).toContain(key);
  });

  it('are offered by the web\'s definition, after the facts, once each', () => {
    const facts = DEVICE_FACTS.security.fields.map(({ key }) => key).filter((key) => !KEYS.includes(key));
    const labels = Object.fromEntries([...facts, ...KEYS].map((key) => [key, { label: key }]));
    const fields = factFilterFields('security', OPEN, labels, 'Security');
    expect(fields.map(({ key }) => key)).toEqual([...facts, ...KEYS]);
    for (const { key, type, operators, values } of EXPECTED) {
      const field = fields.find((entry) => entry.key === key)!;
      expect(field).toMatchObject({ type, operators });
      expect(field.enumValues, key).toEqual(values);
      expect(field, key).not.toHaveProperty('inRules');
    }
    expect(fields.find(({ key }) => key === FIREWALL)).toMatchObject({ inRules: true });
  });

  it.each(KEYS)('%s needs the projection in a filter and in a sort, and is in no group rule', (key) => {
    expect([familyOfField(key), familyOfSort(key)]).toEqual(['security', 'security']);
    const query: DeviceListQuery = { scope: {}, class: 'agent', page: 1, pageSize: 50 };
    const asked = (over: Partial<DeviceListQuery>, by = OPEN) => withFactInclude({ ...query, ...over }, { page: new Set(), columnFamilies: [], offer: by });
    const include = [{ name: 'securityStatus', args: {} }];
    expect(asked({ filter: and(key) }).include).toEqual(include);
    expect(asked({ sort: { key, dir: 'asc' } as DeviceListQuery['sort'] })).toMatchObject({ include, sort: { key } });
    // Without the projection the server refuses the sort, so it is not sent.
    expect(asked({ sort: { key, dir: 'asc' } as DeviceListQuery['sort'] }, NONE)).toEqual(query);

    expect([factInRules(is(key), OPEN), factInRules(is(FIREWALL), OPEN)]).toEqual([false, true]);
  });

  it.each(KEYS)('a filter by %s holds a list whose server names no facts, unless the page reads the projection', (key) => {
    const check = (page: string[]) => supportsFacts(and(key), { page: new Set(page), offer: NONE, unknown: (field) => `unknown ${field}`, full: 'full' });
    expect(check([])).toEqual({ ok: false, unsupported: [{ path: [0], reason: `unknown ${key}` }] });
    expect(check(['securityStatus'])).toEqual({ ok: true });
    expect([filterNeedsUnnamedFact(and(key), NONE), filterNeedsUnnamedFact(and(key), OPEN)]).toEqual([true, false]);
  });

  it('any other key is no page field and needs no projection', () => {
    for (const key of ['patch.failed', 'constructor', 'hostname']) {
      expect([pageFieldOf(key), familyOfField(key), familyOfSort(key)], key).toEqual([undefined, undefined, undefined]);
    }
    // The server sorts by it from the same projection, so only its sort needs one.
    expect([pageFieldOf('securityStatus.riskLevel'), familyOfField('securityStatus.riskLevel'), familyOfSort('securityStatus.riskLevel')])
      .toEqual([undefined, undefined, 'security']);
  });
});

describe('familyOfSort', () => {
  it("finds every key of each family's list, and no other", () => {
    for (const family of DEVICE_FACT_FAMILIES) {
      for (const key of DEVICE_FACTS[family].sortKeys) expect(familyOfSort(key), key).toBe(family);
    }
    for (const key of [undefined, 'hostname', 'patch.pending', 'custom.cost_center', 'onedrive.reported']) expect(familyOfSort(key), key).toBeUndefined();
  });
});

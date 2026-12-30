import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, deviceFactField, type FilterConditionGroup, type FilterOperator } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { providerCatalog } from '../../routes/security/schemas';
import { DeviceListQueryError } from '../deviceListQuery/errors';
import { compileDeviceListFilter, validateDeviceListFilter } from '../deviceListQuery/filter';
import { compileDeviceListProjections } from '../deviceListQuery/projections/compile';
import { FilterValueError } from '../filterSqlBase';
import { deviceFactRead } from './index';
import { securityFacts, securityListFields } from './security';

const FACTS = DEVICE_FACTS.security.fields;
const COMPILERS = { ...securityFacts.compilers, ...securityListFields.compilers };
const IS = ['equals', 'notEquals'];
const KNOWN = ['isNull', 'isNotNull'];
const NUMBER = [...IS, 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'];
/** The page fields on the report's JSON: what each takes, and a value of it. */
const LIST_FIELDS: Array<[string, string[], unknown]> = [
  ['securityStatus.encryptionStatus', [...IS, 'in', 'notIn'], 'partial'],
  ['securityStatus.encryptionMethod', [...IS, 'in', 'notIn'], 'bitlocker'],
  ['securityStatus.passwordPolicyCompliant', [...IS, ...KNOWN], true],
  ['securityStatus.localAccounts', [...NUMBER, ...KNOWN], 3],
  ['securityStatus.adminAccounts', [...NUMBER, ...KNOWN], 3],
];
/** Every field compiled here, with the operators it is to take. */
const ALL_FIELDS: Array<[string, readonly string[]]> = [...FACTS.map(({ key, operators }) => [key, operators] as [string, readonly string[]]),
  ...LIST_FIELDS.map(([key, operators]) => [key, operators] as [string, readonly string[]])];
const dialect = new PgDialect();
const render = (part: SQL) => dialect.sqlToQuery(part);
const compile = (key: string, operator: string, value?: unknown) =>
  render(COMPILERS[`securityStatus.${key}`]!.compile(operator, value));

/** Every operator of the filter contract. */
const OPERATORS = [
  'equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'below', 'atLeast', 'contains', 'notContains', 'startsWith', 'endsWith',
  'matches', 'in', 'notIn', 'hasAny', 'hasAll', 'isEmpty', 'isNotEmpty', 'isNull', 'isNotNull', 'before', 'after', 'between', 'withinLast', 'notWithinLast',
] as const satisfies readonly FilterOperator[];

/** A value `operator` takes for the fact, were the fact to take the operator. */
function sample(key: string, operator: string): unknown {
  const fact = deviceFactField(key);
  const one = fact ? { boolean: true, number: 3, string: 'text', enum: fact.values?.[0], datetime: '2026-12-01' }[fact.type]
    : LIST_FIELDS.find(([field]) => field === key)![2];
  return ['in', 'notIn', 'hasAny', 'hasAll'].includes(operator) ? [one] : one;
}

describe('the security facts', () => {
  it('has one compiler per shared fact, and no other', () => {
    expect(Object.keys(securityFacts.compilers).sort()).toEqual(FACTS.map(({ key }) => key).sort());
  });

  it('the five page fields on the report\'s JSON are no facts', () => {
    expect(Object.keys(securityListFields.compilers).sort()).toEqual(LIST_FIELDS.map(([key]) => key).sort());
    for (const [key] of LIST_FIELDS) expect(deviceFactField(key), key).toBeUndefined();
    expect(Object.values(securityFacts.compilers).some(({ sharedRead }) => sharedRead)).toBe(false);
    expect(deviceFactRead('security')).toBeUndefined();
  });

  it('takes exactly the operators of the shared definition, and a page field its own', () => {
    for (const [key, operators] of ALL_FIELDS) {
      const taken = OPERATORS.filter((operator) => {
        try {
          COMPILERS[key]!.compile(operator, sample(key, operator));
          return true;
        } catch (error) {
          expect(error, `${key} ${operator}`).toBeInstanceOf(FilterValueError);
          return false;
        }
      });
      expect([...taken].sort(), key).toEqual([...operators].sort());
    }
  });

  it('a list takes and refuses the same conditions on a fact with the projection and without it, whatever the operator', () => {
    const projection = compileDeviceListProjections([{ name: 'securityStatus' }]);
    const answer = (condition: { field: string; operator: string; value?: unknown }, included: boolean) => {
      const { filterFields, filterReads } = included ? projection : compileDeviceListProjections(undefined);
      try {
        const filter = validateDeviceListFilter({ operator: 'AND', conditions: [condition] } as FilterConditionGroup, new Set(filterFields.keys()));
        return render(compileDeviceListFilter(filter, filterFields, filterReads));
      } catch (error) {
        expect(error, `${condition.field} ${condition.operator}`).toBeInstanceOf(DeviceListQueryError);
        return 'refused';
      }
    };
    for (const [key, operators] of ALL_FIELDS) {
      const fact = deviceFactField(key) !== undefined;
      for (const operator of OPERATORS) {
        const condition = { field: key, operator, value: sample(key, operator) };
        const [without, included] = [answer(condition, false), answer(condition, true)];
        expect(included !== 'refused', `${key} ${operator}`).toBe(operators.includes(operator));
        // A page field needs its projection, whatever the operator.
        expect(without, `${key} ${operator}`).toEqual(fact ? included : 'refused');
      }
    }
  });

  it('provider values equal providerCatalog', () => {
    expect([...deviceFactField('securityStatus.provider')!.values!].sort()).toEqual(Object.keys(providerCatalog).sort());
    for (const id of Object.keys(providerCatalog)) expect(() => compile('provider', 'equals', id), id).not.toThrow();
    for (const other of ['Microsoft Defender', 'constructor', '']) expect(() => compile('provider', 'equals', other), other).toThrow(FilterValueError);
  });

  it('the encryption state takes its four words only', () => {
    for (const word of ['encrypted', 'partial', 'unencrypted', 'unknown']) expect(() => compile('encryptionStatus', 'equals', word), word).not.toThrow();
    expect(() => compile('encryptionStatus', 'in', ['encrypted', 'encripted'])).toThrow(new FilterValueError('securityStatus.encryptionStatus takes one of: encrypted, partial, unencrypted, unknown'));
  });

  it('a choice takes its shared values only', () => {
    for (const { key, type, values } of FACTS.filter((field) => field.type === 'enum')) {
      for (const value of values!) expect(() => securityFacts.compilers[key]!.compile('in', [value]), `${key} ${type} ${value}`).not.toThrow();
      expect(() => securityFacts.compilers[key]!.compile('in', [values![0], 'other-word']), key).toThrow(FilterValueError);
    }
  });

  it('account counts take is unknown', () => {
    for (const [key, column] of [['localAccounts', 'local_accounts'], ['adminAccounts', 'admin_accounts']] as const) {
      const read = `list_filter_security_status`;
      // `reported` keeps a device without a report out of both.
      expect(compile(key, 'isNull').sql).toBe(`(${read}.reported AND (${read}.${column} IS NULL)) IS TRUE`);
      expect(compile(key, 'isNotNull').sql).toBe(`(${read}.reported AND (${read}.${column} IS NOT NULL)) IS TRUE`);
    }
    // Stored as 0 where a report has no count, so it is never unknown.
    expect(() => compile('threatsDetected', 'isNull')).toThrow(FilterValueError);
  });

  it('"is not" a count leaves out an unknown one, and "is not" a yes/no or a word keeps it', () => {
    expect(compile('adminAccounts', 'notEquals', 3).sql).toContain('.admin_accounts <> $1');
    expect(compile('firewallEnabled', 'notEquals', true).sql).toContain('firewall_enabled IS NOT TRUE');
    expect(compile('encryptionMethod', 'notEquals', 'luks').sql).toContain('.encryption_method IS DISTINCT FROM $1');
  });

  it('the encryption method is compared as it is written, whatever word an old link holds', () => {
    expect(compile('encryptionMethod', 'equals', 'BitLocker').params).toEqual(['BitLocker']);
    expect(compile('encryptionMethod', 'in', ['luks2', 'x'.repeat(100)]).params).toEqual(['luks2', 'x'.repeat(100)]);
  });

  it('refuses a text with a NUL character, which no stored value can hold', () => {
    for (const [operator, value] of [['equals', '\u0000'], ['notEquals', 'luks\u0000'], ['in', ['luks', 'a\u0000b']], ['notIn', ['\u0000']]] as const) {
      expect(() => compile('encryptionMethod', operator, value), operator).toThrow(new FilterValueError('securityStatus.encryptionMethod takes text without a NUL character'));
    }
  });

  it('every read is of the listed device and its organization', () => {
    const device = (alias: string) => `${alias}.device_id = "devices"."id" AND ${alias}.org_id = "devices"."org_id"`;
    for (const [key, operators] of ALL_FIELDS) {
      const { compile: build, sharedRead } = COMPILERS[key]!;
      for (const operator of operators) {
        const text = render(build(operator, sample(key, operator))).sql.replace(/\s+/g, ' ');
        if (sharedRead) expect(text, `${key} ${operator}`).not.toMatch(/SELECT/);
        else expect(text, `${key} ${operator}`).toContain(device(key === 'securityStatus.recoveryKeyEscrowed' ? 'k' : 'sf'));
      }
    }
    expect(render(securityListFields.read()).sql).toContain(device('sf'));
  });

  it('the shared read is one object, whoever asks for it', () => {
    expect(securityListFields.read()).toBe(securityListFields.read());
  });
});

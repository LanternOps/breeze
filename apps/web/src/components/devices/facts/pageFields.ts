/**
 * Filter fields and sorts of a family's projection that are no device facts
 * (#15690): made from the report's JSON, so a request may use one only when it
 * names the projection, and no device group's rule can hold one. The columns
 * are the family's like any other. The list is the web's own and wins over
 * `DEVICE_FACTS`, whether or not a key is defined there too.
 */
import { deviceFactFamilyOf, deviceFactField, type DeviceFactFamily, type DeviceFactField, type FilterOperator } from '@breeze/shared';

export interface FactPageField {
  /** `<projection>.<value>`, also its sort key. Links and saved columns name it: it never changes. */
  key: string;
  type: DeviceFactField['type'];
  /** Only those that every server with the projection takes. */
  operators: readonly FilterOperator[];
  /** The choices offered; enum only. */
  values?: readonly string[];
}

const IS = ['equals', 'notEquals'] as const satisfies readonly FilterOperator[];
const CHOICE = [...IS, 'in', 'notIn'] as const satisfies readonly FilterOperator[];
/**
 * Without "is unknown" and "is known" (`isNull`, `isNotNull`): the server that
 * takes the five out of the facts accepts them on an account count, the
 * release before it answers 400.
 */
const COUNT = [...IS, 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'] as const satisfies readonly FilterOperator[];

const PAGE_FIELDS: Partial<Record<DeviceFactFamily, readonly FactPageField[]>> = {
  security: [
    { key: 'securityStatus.encryptionStatus', type: 'enum', operators: CHOICE, values: ['encrypted', 'partial', 'unencrypted', 'unknown'] },
    // An agent reports the first four; the server adds `none` (unencrypted) and `unknown`. Compared as written, with any text.
    { key: 'securityStatus.encryptionMethod', type: 'enum', operators: CHOICE, values: ['bitlocker', 'filevault', 'luks', 'zfs', 'none', 'unknown'] },
    { key: 'securityStatus.passwordPolicyCompliant', type: 'boolean', operators: [...IS, 'isNull', 'isNotNull'] },
    { key: 'securityStatus.localAccounts', type: 'number', operators: COUNT },
    { key: 'securityStatus.adminAccounts', type: 'number', operators: COUNT },
  ],
};

const BY_KEY: ReadonlyMap<string, { field: FactPageField; family: DeviceFactFamily }> = new Map(
  (Object.keys(PAGE_FIELDS) as DeviceFactFamily[]).flatMap((family) => (PAGE_FIELDS[family] ?? []).map((field) => [field.key, { field, family }] as const)),
);

export const pageFieldsOf = (family: DeviceFactFamily): readonly FactPageField[] => PAGE_FIELDS[family] ?? [];

/** The page field with this key; undefined for a fact and for any other field. */
export const pageFieldOf = (key: string): FactPageField | undefined => BY_KEY.get(key)?.field;

/** The family whose projection a filter on this field needs: a fact's or a page field's. */
export const familyOfField = (key: string): DeviceFactFamily | undefined => BY_KEY.get(key)?.family ?? deviceFactFamilyOf(key);

/** The family whose projection this sort needs. */
export const familyOfSort = (key: string | undefined): DeviceFactFamily | undefined =>
  key !== undefined && (pageFieldOf(key) || deviceFactField(key)?.sortKey === key) ? familyOfField(key) : undefined;

import type { FilterOperator } from '../types/filters';

/** The operator sets the facts are made of. */
export const FACT_IS = ['equals', 'notEquals'] as const satisfies readonly FilterOperator[];
/** "Is unknown" and "is known": the device sent a report, without or with this value. */
export const FACT_KNOWN = ['isNull', 'isNotNull'] as const satisfies readonly FilterOperator[];
export const FACT_ENUM = [...FACT_IS, 'in', 'notIn'] as const satisfies readonly FilterOperator[];
export const FACT_NUMBER = [
  ...FACT_IS, 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals',
] as const satisfies readonly FilterOperator[];

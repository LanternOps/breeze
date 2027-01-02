/**
 * The building blocks of policyPredicateDifferential.integration.test.ts:
 * the two-partner fixture's shape, the fixed row identifiers and the
 * description of one target table with the statements run on it.
 */
export type Tenant = 'A' | 'B' | 'C';
export type Role = 'keep' | 'move' | 'update' | 'delete' | 'insert';
export type Kind = 'read' | 'insert' | 'update' | 'delete' | 'upsert';
export type Row = Record<string, unknown>;

export interface Tenants {
  partner1: string;
  partner2: string;
  org: Record<Tenant, string>;
  site: Record<Tenant, string>;
  device: Record<Tenant, string>;
}

// Fixed identifiers: every row a run seeds or inserts has a pre-chosen id, so
// both runs produce the same ids.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function u(value: string): string {
  if (!UUID_RE.test(value)) throw new Error(`not a uuid: ${value}`);
  return `'${value}'::uuid`;
}

export function fixedId(table: number, n: number): string {
  return `00000000-0000-4000-8000-${String(table).padStart(4, '0')}${String(n).padStart(8, '0')}`;
}

const ROLE_OFFSET: Record<Role, number> = { keep: 1, move: 2, update: 3, delete: 4, insert: 5 };
export const TENANT_OFFSET: Record<Tenant, number> = { A: 0, B: 10, C: 20 };

export function rowId(table: number, tenant: Tenant, role: Role): string {
  return fixedId(table, TENANT_OFFSET[tenant] + ROLE_OFFSET[role]);
}

export interface Step {
  name: string;
  kind: Kind;
  // Several statements run in one savepoint; the row counts add up.
  sql: string | string[];
  // SQLSTATEs other than 42501 the step may end with in both forms.
  allowed?: string[];
  // Record the statement's outcome, then roll the statement back.
  undo?: boolean;
  // Run with triggers off (foreign keys included) and roll back, so that the
  // outcome is the policies' alone.
  policyOnly?: boolean;
  // The step reaches rows that belong to a partner and to no organization.
  partnerWide?: boolean;
}

export interface Target {
  table: string;
  no: number;
  // The column that identifies a row; `id` when absent.
  key?: string;
  cols: string;
  // Rows the generic reads return; every row when absent.
  readWhere?: string;
  // Policies on the table that call the org-access helper.
  policies: number;
  id(tenant: Tenant, role: Role): string;
  tenantOf(row: Row, t: Tenants): Tenant | 'other';
  // SQL for the organization of row x, for a table with no org_id column.
  orgOf?: string;
  // The owner's rows for the run, inserted inside the run's transaction.
  seed(t: Tenants): string[];
  insert(t: Tenants, id: string, tenant: Tenant): string;
  moveSet(t: Tenants, to: Tenant): string;
  // A trigger refuses every move of a row: the move steps are policy-only.
  immovable?: boolean;
  inPlaceSet: string;
  extra?(t: Tenants): Step[];
  // Replaces the generic script for a table whose tenant column is its key.
  steps?(t: Tenants): Step[];
}

export const ORG_TENANT = (row: Row, t: Tenants): Tenant | 'other' =>
  row.org_id === t.org.A ? 'A' : row.org_id === t.org.B ? 'B' : row.org_id === t.org.C ? 'C' : 'other';

export const SEEDED: Array<[Tenant, Role]> = [['A', 'keep'], ['A', 'move'], ['A', 'update'], ['A', 'delete'],
  ['B', 'keep'], ['B', 'move'], ['B', 'update'], ['B', 'delete']];

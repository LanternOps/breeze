import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

import { orgStatusEnum, orgTypeEnum } from '../db/schema';
import {
  alertEligibleDeviceCondition,
  alertEligibleOrgCondition,
  isAlertEligibleDeviceRow,
  isAlertEligibleOrg,
} from './alertSweepEligibility';

/**
 * The alert sweeps select devices with SQL conditions and the evaluator
 * re-checks one device with a row predicate. Both come from
 * `alertSweepEligibility.ts`; this suite proves they give the same answer for
 * every org status, org type and ephemeral flag, and that the sweeps carry no
 * filter of their own.
 */
const dialect = new PgDialect();

type Row = { orgStatus: string; orgType: string; isEphemeral: boolean };

const COLUMN_VALUE: Record<string, (row: Row) => unknown> = {
  '"organizations"."status"': (row) => row.orgStatus,
  '"organizations"."type"': (row) => row.orgType,
  '"devices"."is_ephemeral"': (row) => row.isEphemeral,
};

const HOLDING_ORG_SUBQUERY = /^not exists \(select 1 from organizations parked_org where parked_org\.id = "devices"\."org_id" and parked_org\.type = '([a-z_]+)'\)$/i;

/**
 * Evaluate a rendered conjunction of `column = $n`, `column <> $n` and the
 * holding-org subquery against one row. Any other clause fails the test, so a
 * new kind of clause has to be taught here before it can ship.
 */
function evaluateRendered(condition: ReturnType<typeof alertEligibleOrgCondition>, row: Row): boolean {
  const { sql: text, params } = dialect.sqlToQuery(condition);
  const body = text.replace(/^\((.*)\)$/s, '$1');
  const clauses = body.split(/\s+and\s+(?![^(]*\))/i).map((clause) => clause.trim().replace(/^\((.*)\)$/s, '$1'));
  return clauses.every((clause) => {
    const holding = HOLDING_ORG_SUBQUERY.exec(clause);
    if (holding) return row.orgType !== holding[1];
    const match = /^("[a-z_]+"\."[a-z_]+") (=|<>) \$(\d+)$/.exec(clause);
    if (!match) throw new Error(`clause this test cannot evaluate: ${clause}`);
    const [, column, operator, index] = match as unknown as [string, string, string, string];
    const read = COLUMN_VALUE[column];
    if (!read) throw new Error(`column this test does not know: ${column}`);
    const expected = params[Number(index) - 1];
    return operator === '=' ? read(row) === expected : read(row) !== expected;
  });
}

const ROWS: Row[] = orgStatusEnum.enumValues.flatMap((orgStatus) => (
  orgTypeEnum.enumValues.flatMap((orgType) => [false, true].map((isEphemeral) => ({ orgStatus, orgType, isEphemeral })))
));

describe('alert evaluation eligibility has one definition', () => {
  it.each(ROWS)('sweep SQL and evaluator row check agree: %o', (row) => {
    const orgSql = evaluateRendered(alertEligibleOrgCondition(), row);
    const deviceSql = evaluateRendered(alertEligibleDeviceCondition(), row);
    const org = { status: row.orgStatus, type: row.orgType };

    expect(isAlertEligibleOrg(org)).toBe(orgSql);
    expect(isAlertEligibleDeviceRow(row)).toBe(orgSql && deviceSql);
  });

  it('admits exactly the active customer and internal orgs, non-ephemeral devices only', () => {
    const admitted = ROWS.filter((row) => isAlertEligibleDeviceRow(row));
    expect(admitted).toEqual([
      { orgStatus: 'active', orgType: 'customer', isEphemeral: false },
      { orgStatus: 'active', orgType: 'internal', isEphemeral: false },
    ]);
  });

  it.each([
    { file: 'jobs/alertWorker.ts', selectsDevices: true },
    { file: 'services/monitors/networkCheckAlertSweep.ts', selectsDevices: false },
    { file: 'services/monitors/diskRunway/orgSweep.ts', selectsDevices: true },
  ])('$file filters through the shared definition and keeps no copy', ({ file, selectsDevices }) => {
    const source = readFileSync(resolve(__dirname, '..', file), 'utf8');
    expect(source).toMatch(/\b(?:alertEligibleOrgCondition|isAlertEligibleOrg)\(/);
    expect(source).not.toMatch(/'quick_support'/);
    expect(source).not.toMatch(/organizations\.status,\s*'active'|status\b[^\n]*[!=]==\s*'active'/);
    expect(source).not.toMatch(/isUnassignedPoolOrgType\(|notHoldingOrgCondition\(/);
    if (selectsDevices) {
      expect(source).toMatch(/\balertEligibleDeviceCondition\(/);
      expect(source).not.toMatch(/eq\(devices\.isEphemeral, false\)|is_ephemeral = false/);
    }
  });
});

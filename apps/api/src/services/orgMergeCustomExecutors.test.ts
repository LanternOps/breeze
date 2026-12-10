/**
 * Mocked-DB unit tests for org-merge custom executors whose behavior depends
 * on row counts and compiled SQL predicates, rather than the pure SQL
 * builders covered in `orgMergeExecutors.test.ts` or the real-Postgres
 * behavior covered in
 * `__tests__/integration/orgMergeCustomExecutors.integration.test.ts`.
 *
 * Task 17 (A2-7, #4192) — "org merge must not carry graduated authority": a
 * repoint alone would hand the survivor org an `ai_agents.act_assets
 * .supervisedActionKeys` grant nobody on the survivor ever earned, while the
 * evidence that justified it stays on the merged-away loser shell
 * (`ai_agent_op_evidence` is `leave-for-erasure`, per `orgMergeRegistry.ts`).
 * `mergeAiAgents` must clear the loser's supervised keys BEFORE repointing.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executeMock = vi.fn();

vi.mock('../db', () => ({
  db: { execute: (...args: unknown[]) => executeMock(...args) },
}));

import { CUSTOM_EXECUTORS, CUSTOM_RESOLVE_EXECUTORS, CUSTOM_WOULD_DROP_COUNTS } from './orgMergeCustomExecutors';
import { getOrgMergePolicies } from './orgMergeRegistry';

const dialect = new PgDialect();
const L = '11111111-1111-1111-1111-111111111111';
const S = '22222222-2222-2222-2222-222222222222';

const mergeAiAgents = CUSTOM_EXECUTORS.ai_agents!;
const mergeReports = CUSTOM_EXECUTORS.reports!;
const mergeCustomFieldDefinitions = CUSTOM_EXECUTORS.custom_field_definitions!;

describe('CUSTOM_WOULD_DROP_COUNTS.reports — preview mirrors every dedupe pass (#7615)', () => {
  it('counts narrative, portal and Fleet Design collisions', () => {
    const { sql: text } = dialect.sqlToQuery(CUSTOM_WOULD_DROP_COUNTS.reports!(L, S));
    expect(text).toMatch(/source_ai_agent_schedule_id/i);
    expect(text).toMatch(/portal_self_service\s*=\s*true/i);
    expect(text).toMatch(/t\.type\s*=\s*'ai_fleet_design'/i);
    expect(text).toMatch(/s\.type\s*=\s*'ai_fleet_design'/i);
  });
});

describe('mergeReports — dedupes portal self-service definitions and recipients', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('restricts portal collisions to flagged definitions and dedupes recipients before repointing them', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // series: removes promoted
      .mockResolvedValueOnce({ rowCount: 0 }) // series: duplicate overrides dropped
      .mockResolvedValueOnce({ rowCount: 0 }) // series: overrides re-homed
      .mockResolvedValueOnce({ rowCount: 0 }) // series: colliding child archived
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative duplicate delete
      .mockResolvedValueOnce({ rowCount: 1 }) // portal report_runs re-home
      .mockResolvedValueOnce({ rowCount: 1 }) // portal evidence re-point
      .mockResolvedValueOnce({ rowCount: 1 }) // portal auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 1 }) // colliding recipient delete
      .mockResolvedValueOnce({ rowCount: 1 }) // non-colliding recipient re-home
      .mockResolvedValueOnce({ rowCount: 1 }) // portal duplicate delete
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design duplicate delete
      .mockResolvedValueOnce({ rowCount: 2 }); // remaining reports repoint

    const outcome = await mergeReports(L, S);

    expect(outcome).toMatchObject({ moved: 2, dropped: 1 });
    expect(executeMock).toHaveBeenCalledTimes(23);

    const reportRunSql = dialect.sqlToQuery(executeMock.mock.calls[10]![0] as SQL).sql;
    const evidenceSql = dialect.sqlToQuery(executeMock.mock.calls[11]![0] as SQL).sql;
    const autoEvidenceSql = dialect.sqlToQuery(executeMock.mock.calls[12]![0] as SQL).sql;
    const recipientDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[13]![0] as SQL).sql;
    const recipientRepointSql = dialect.sqlToQuery(executeMock.mock.calls[14]![0] as SQL).sql;
    const reportDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[15]![0] as SQL).sql;

    for (const statement of [
      reportRunSql,
      evidenceSql,
      autoEvidenceSql,
      recipientDeleteSql,
      recipientRepointSql,
      reportDeleteSql,
    ]) {
      expect(statement).toMatch(/t\.portal_self_service\s*=\s*true/i);
      expect(statement).toMatch(/s\.portal_self_service\s*=\s*true/i);
    }
    // #7443: evidence and the auto-evidence binding move BEFORE the duplicate
    // definition is deleted (its FKs CASCADE / SET NULL on that delete).
    expect(evidenceSql).toMatch(/update "?service_deliverable_evidence"?/i);
    expect(evidenceSql).toMatch(/set report_id = s\.id/i);
    expect(autoEvidenceSql).toMatch(/update "?service_deliverables"?/i);
    expect(autoEvidenceSql).toMatch(/set auto_evidence_report_id = s\.id/i);
    expect(reportDeleteSql).toMatch(/delete from "?reports"?/i);
    expect(recipientDeleteSql).toMatch(/delete from "?report_schedule_recipients"?/i);
    expect(recipientDeleteSql).toMatch(/contact_id/i);
    expect(recipientRepointSql).toMatch(/update "?report_schedule_recipients"?/i);
    expect(outcome.notes.join('\n')).toMatch(/report_schedule_recipients: 1 deduplicated, 1 re-homed/);
    expect(outcome.notes.join('\n')).toMatch(/service_deliverable_evidence: 1 re-pointed/);
    expect(outcome.notes.join('\n')).toMatch(/service_deliverables auto-evidence: 1 re-bound/);
  });

  it('dedupes and re-homes narrative recipients before deleting the duplicate definition', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // series: removes promoted
      .mockResolvedValueOnce({ rowCount: 0 }) // series: duplicate overrides dropped
      .mockResolvedValueOnce({ rowCount: 0 }) // series: overrides re-homed
      .mockResolvedValueOnce({ rowCount: 0 }) // series: colliding child archived
      .mockResolvedValueOnce({ rowCount: 1 }) // narrative report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 1 }) // colliding narrative recipient delete
      .mockResolvedValueOnce({ rowCount: 2 }) // remaining narrative recipients re-home
      .mockResolvedValueOnce({ rowCount: 1 }) // narrative duplicate delete
      .mockResolvedValueOnce({ rowCount: 0 }) // portal report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // portal evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // portal auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // portal recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // portal recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // portal duplicate delete
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design duplicate delete
      .mockResolvedValueOnce({ rowCount: 3 }); // remaining reports repoint

    const outcome = await mergeReports(L, S);

    expect(executeMock).toHaveBeenCalledTimes(23);
    const evidenceSql = dialect.sqlToQuery(executeMock.mock.calls[5]![0] as SQL).sql;
    const autoEvidenceSql = dialect.sqlToQuery(executeMock.mock.calls[6]![0] as SQL).sql;
    const recipientDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[7]![0] as SQL).sql;
    const recipientRepointSql = dialect.sqlToQuery(executeMock.mock.calls[8]![0] as SQL).sql;
    const reportDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[9]![0] as SQL).sql;

    expect(evidenceSql).toMatch(/update "?service_deliverable_evidence"?/i);
    expect(evidenceSql).toMatch(/source_ai_agent_schedule_id/i);
    expect(autoEvidenceSql).toMatch(/update "?service_deliverables"?/i);
    expect(autoEvidenceSql).toMatch(/source_ai_agent_schedule_id/i);

    expect(recipientDeleteSql).toMatch(/delete from "?report_schedule_recipients"?/i);
    expect(recipientDeleteSql).toMatch(/source_ai_agent_schedule_id/i);
    expect(recipientDeleteSql).toMatch(/contact_id/i);
    expect(recipientRepointSql).toMatch(/update "?report_schedule_recipients"?/i);
    expect(recipientRepointSql).toMatch(/source_ai_agent_schedule_id/i);
    expect(reportDeleteSql).toMatch(/delete from "?reports"?/i);
    expect(outcome).toMatchObject({ moved: 3, dropped: 1 });
    expect(outcome.notes.join('\n')).toMatch(
      /report_schedule_recipients: 1 deduplicated, 2 re-homed/,
    );
  });

  it('dedupes ai_fleet_design definitions by type when both orgs have one', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // series: removes promoted
      .mockResolvedValueOnce({ rowCount: 0 }) // series: duplicate overrides dropped
      .mockResolvedValueOnce({ rowCount: 0 }) // series: overrides re-homed
      .mockResolvedValueOnce({ rowCount: 0 }) // series: colliding child archived
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // narrative duplicate delete
      .mockResolvedValueOnce({ rowCount: 0 }) // portal report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // portal evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // portal auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 0 }) // portal recipient delete
      .mockResolvedValueOnce({ rowCount: 0 }) // portal recipient re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // portal duplicate delete
      .mockResolvedValueOnce({ rowCount: 1 }) // fleet-design report_runs re-home
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design evidence re-point
      .mockResolvedValueOnce({ rowCount: 0 }) // fleet-design auto-evidence re-bind
      .mockResolvedValueOnce({ rowCount: 1 }) // fleet-design colliding recipient delete
      .mockResolvedValueOnce({ rowCount: 1 }) // fleet-design non-colliding recipient re-home
      .mockResolvedValueOnce({ rowCount: 1 }) // fleet-design duplicate delete
      .mockResolvedValueOnce({ rowCount: 2 }); // remaining reports repoint

    const outcome = await mergeReports(L, S);

    expect(outcome).toMatchObject({ moved: 2, dropped: 1 });
    expect(executeMock).toHaveBeenCalledTimes(23);

    const reportRunSql = dialect.sqlToQuery(executeMock.mock.calls[16]![0] as SQL).sql;
    const evidenceSql = dialect.sqlToQuery(executeMock.mock.calls[17]![0] as SQL).sql;
    const autoEvidenceSql = dialect.sqlToQuery(executeMock.mock.calls[18]![0] as SQL).sql;
    const recipientDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[19]![0] as SQL).sql;
    const recipientRepointSql = dialect.sqlToQuery(executeMock.mock.calls[20]![0] as SQL).sql;
    const reportDeleteSql = dialect.sqlToQuery(executeMock.mock.calls[21]![0] as SQL).sql;

    expect(evidenceSql).toMatch(/update "?service_deliverable_evidence"?/i);
    expect(autoEvidenceSql).toMatch(/update "?service_deliverables"?/i);
    for (const statement of [
      reportRunSql,
      evidenceSql,
      autoEvidenceSql,
      recipientDeleteSql,
      recipientRepointSql,
      reportDeleteSql,
    ]) {
      expect(statement).toMatch(/t\.type\s*=\s*'ai_fleet_design'/i);
      expect(statement).toMatch(/s\.type\s*=\s*'ai_fleet_design'/i);
    }
    expect(recipientDeleteSql).toMatch(/delete from "?report_schedule_recipients"?/i);
    expect(recipientDeleteSql).toMatch(/contact_id/i);
    expect(recipientRepointSql).toMatch(/update "?report_schedule_recipients"?/i);
    expect(reportDeleteSql).toMatch(/delete from "?reports"?/i);
    expect(outcome.notes.join('\n')).toMatch(/Fleet Design/);
    expect(outcome.notes.join('\n')).toMatch(/report_schedule_recipients: 1 deduplicated, 1 re-homed/);
  });
});

describe('mergeAiAgents — clears graduated supervised keys before repointing (#4192 Task 17)', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('clears supervised keys on loser agents that had them and reports the count in a note', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // disable-collision UPDATE — no collisions
      .mockResolvedValueOnce({ rowCount: 1 }) // clear-supervised-keys UPDATE — one agent had keys
      .mockResolvedValueOnce({ rowCount: 2 }); // buildRepoint UPDATE — both loser agents move

    const outcome = await mergeAiAgents(L, S);

    expect(outcome.moved).toBe(2);
    expect(outcome.dropped).toBe(0);
    expect(outcome.notes.join('\n')).toMatch(
      /ai_agents: cleared graduated supervised action keys on 1 agent\(s\) from the merged-away org — a survivor org must re-earn them \(evidence is leave-for-erasure\)/,
    );
    expect(executeMock).toHaveBeenCalledTimes(3);
  });

  it('produces no clear-keys note when no loser agent had supervised keys', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 0 }) // nothing to clear
      .mockResolvedValueOnce({ rowCount: 1 });

    const outcome = await mergeAiAgents(L, S);

    expect(outcome.notes).toEqual([]);
  });

  it('leaves the disable-collision note unchanged and independent of the clear-keys note', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 1 }) // one collision disabled
      .mockResolvedValueOnce({ rowCount: 1 }) // one agent had keys cleared
      .mockResolvedValueOnce({ rowCount: 2 });

    const outcome = await mergeAiAgents(L, S);

    expect(outcome.notes).toHaveLength(2);
    expect(outcome.notes.join('\n')).toMatch(/ai_agents: disabled 1 agent/);
    expect(outcome.notes.join('\n')).toMatch(/ai_agents: cleared graduated supervised action keys on 1 agent/);
  });

  it('scopes the clear-keys UPDATE to the loser org only — partner-wide rows (org_id IS NULL) are never touched', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 0 });

    await mergeAiAgents(L, S);

    // Call order: [0] disable-collision, [1] clear-supervised-keys, [2] buildRepoint.
    const clearKeysStatement = executeMock.mock.calls[1]?.[0] as SQL;
    const compiled = dialect.sqlToQuery(clearKeysStatement);

    // Pin the exact write shape — a wrong jsonb_set path, a wrong replacement
    // value, or a missing/relocated array-length guard must fail this test
    // even though it would still satisfy a loose `/supervisedActionKeys/`
    // match.
    expect(compiled.sql).toMatch(/jsonb_set\(coalesce\(act_assets,\s*'\{\}'::jsonb\)/);
    expect(compiled.sql).toMatch(/'\{supervisedActionKeys\}',\s*'\[\]'::jsonb\)/);
    expect(compiled.sql).toMatch(/jsonb_array_length\(coalesce\(act_assets\s*->\s*'supervisedActionKeys',\s*'\[\]'::jsonb\)\)\s*>\s*0/);
    expect(compiled.sql).toMatch(/org_id\s*=\s*\$1::uuid/);
    expect(compiled.params[0]).toBe(L);
    // The predicate must be an equality on the loser org, never an
    // `org_id IS NULL` branch that would reach partner-wide rows.
    expect(compiled.sql).not.toMatch(/org_id\s+is\s+null/i);
    expect(compiled.sql).not.toMatch(/partner_id/i);
  });

  it('clears keys on an agent the SAME call just disabled — the clear-keys UPDATE carries no disabled_at predicate', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 1 }) // disable-collision — this agent gets disabled
      .mockResolvedValueOnce({ rowCount: 1 }) // clear-supervised-keys — the SAME agent, disabled or not
      .mockResolvedValueOnce({ rowCount: 2 });

    const outcome = await mergeAiAgents(L, S);

    // Both the disable-count and the clear-count are 1 for what is, in the
    // real-Postgres case this models, the SAME row: a disabled agent's
    // graduated keys must still be cleared before the repoint, or the
    // survivor inherits an authority nobody on the survivor earned.
    expect(outcome.notes.join('\n')).toMatch(/disabled 1 agent/);
    expect(outcome.notes.join('\n')).toMatch(/cleared graduated supervised action keys on 1 agent/);

    const clearKeysStatement = executeMock.mock.calls[1]?.[0] as SQL;
    const compiled = dialect.sqlToQuery(clearKeysStatement);
    expect(compiled.sql).not.toMatch(/disabled_at/i);
  });
});

describe('mergeCustomFieldDefinitions — reconciles duplicate field_key instead of 23505 (#3257 W02)', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('re-homes stored values onto the survivor definition BEFORE deleting the loser (#3257 W05)', async () => {
    // The single most important ordering in this executor. `definition_id` is
    // `ON DELETE CASCADE`, so a dedupe DELETE that ran first would destroy every
    // value stored under the loser's definition. W05 registered
    // device_custom_field_values in CUSTOM_FIELD_DEFINITION_CHILDREN precisely
    // so `rehomeChildrenThenDelete` moves them first.
    executeMock
      .mockResolvedValueOnce({ rowCount: 4 })  // child re-home UPDATE
      .mockResolvedValueOnce({ rowCount: 1 })  // dedupe DELETE
      .mockResolvedValueOnce({ rowCount: 2 }); // buildRepoint UPDATE

    const outcome = await mergeCustomFieldDefinitions(L, S);

    const rehomeSql = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL).sql;
    expect(rehomeSql).toMatch(/update "?device_custom_field_values"?/i);
    expect(rehomeSql).toMatch(/"?definition_id"?\s*=\s*s\."?id"?/i);
    const deleteSqlOrder = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL).sql;
    expect(deleteSqlOrder).toMatch(/delete from "?custom_field_definitions"?/i);

    expect(outcome.notes.join('\n')).toMatch(/re-homed its stored values/);
    expect(outcome.notes.join('\n')).toMatch(/device_custom_field_values: 4/);
  });

  it('drops a loser definition whose field_key already exists under the survivor, and repoints the rest', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 })  // child re-home UPDATE (#3257 W05)
      .mockResolvedValueOnce({ rowCount: 1 })  // dedupe DELETE
      .mockResolvedValueOnce({ rowCount: 2 }); // buildRepoint UPDATE

    const outcome = await mergeCustomFieldDefinitions(L, S);

    expect(outcome).toMatchObject({ moved: 2, dropped: 1 });
    expect(executeMock).toHaveBeenCalledTimes(3);

    const deleteSql = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL).sql;
    expect(deleteSql).toMatch(/delete from "?custom_field_definitions"?/i);
    expect(deleteSql).toMatch(/field_key/i);

    const repointSql = dialect.sqlToQuery(executeMock.mock.calls[2]![0] as SQL).sql;
    expect(repointSql).toMatch(/update "?custom_field_definitions"?/i);

    expect(outcome.notes.join('\n')).toMatch(/custom_field_definitions: dropped 1 duplicate/);
  });

  it('produces no note when the two orgs share no field_key', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // child re-home — nothing to move
      .mockResolvedValueOnce({ rowCount: 0 }) // nothing collides
      .mockResolvedValueOnce({ rowCount: 3 });

    const outcome = await mergeCustomFieldDefinitions(L, S);

    expect(outcome).toMatchObject({ moved: 3, dropped: 0 });
    expect(outcome.notes).toEqual([]);
  });

  /**
   * The DELETE must be targeted by org_id on BOTH sides. custom_field_definitions
   * is dual-axis (#2135): a partner-wide definition has org_id NULL and belongs
   * to every org under the partner. An org merge that reached those rows would
   * delete a definition shared across the partner's whole book of business
   * because two of its orgs happened to merge.
   */
  it('never targets partner-wide rows — the collision predicate is org_id-equality on both sides', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // child re-home (#3257 W05)
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 0 });

    await mergeCustomFieldDefinitions(L, S);

    const compiled = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL);
    expect(compiled.sql).toMatch(/t\.org_id\s*=\s*\$\d+::uuid/i);
    expect(compiled.sql).toMatch(/s\.org_id\s*=\s*\$\d+::uuid/i);
    expect(compiled.sql).not.toMatch(/org_id\s+is\s+null/i);
    expect(compiled.sql).not.toMatch(/partner_id/i);
    expect(compiled.params).toContain(L);
    expect(compiled.params).toContain(S);
  });

  /**
   * Uniqueness is per-owner, so the dedupe key is field_key ALONE. Widening it
   * (e.g. to (field_key, type)) would leave two same-keyed definitions of
   * different types under the survivor and re-introduce the 23505 the
   * custom_field_definitions_org_key_uq index raises.
   */
  it('dedupes on field_key alone, not on type or name', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 }) // child re-home (#3257 W05)
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 0 });

    await mergeCustomFieldDefinitions(L, S);

    const compiled = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL);
    expect(compiled.sql).toMatch(/s\.field_key\s*=\s*t\.field_key/i);
    expect(compiled.sql).not.toMatch(/\btype\b/i);
    expect(compiled.sql).not.toMatch(/s\.name\s*=\s*t\.name/i);
  });
});
describe('m365 tenant sync merge disposition', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('classifies all seven tables, deleting snapshots and preserving history', () => {
    const policies = getOrgMergePolicies();
    for (const table of [
      'm365_sync_state', 'm365_users', 'm365_intune_devices',
      'm365_ca_policies', 'm365_license_skus',
    ]) {
      expect(policies.get(table)?.kind, `${table} must be custom`).toBe('custom');
      expect(CUSTOM_EXECUTORS[table], `${table} needs a move half`).toBeDefined();
      expect(CUSTOM_RESOLVE_EXECUTORS[table], `${table} needs a resolve half`).toBeDefined();
      expect(CUSTOM_WOULD_DROP_COUNTS[table], `${table} must be visible in the preview`).toBeDefined();
    }
    expect(policies.get('m365_secure_score_snapshots')).toEqual({
      kind: 'repoint-dedupe', key: ['score_date'],
    });
    expect(policies.get('m365_posture_rollups')).toEqual({
      kind: 'repoint-dedupe', key: ['rollup_date'],
    });
  });

  it('the resolve half deletes every loser-org row and the move half is a no-op', async () => {
    executeMock.mockResolvedValueOnce({ rowCount: 3 });

    const resolved = await CUSTOM_RESOLVE_EXECUTORS.m365_sync_state!(L, S);
    expect(resolved).toMatchObject({ moved: 0, dropped: 3 });

    const compiled = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    expect(compiled.sql).toMatch(/delete from "?m365_sync_state"?/i);
    expect(compiled.sql).toMatch(/org_id\s*=/i);
    // Assert on the BOUND param, not on the SQL text — the org id is a
    // placeholder in the compiled statement, so a text-only assertion would
    // pass against a statement that deletes the survivor's rows.
    expect(compiled.params).toContain(L);

    const moved = await CUSTOM_EXECUTORS.m365_sync_state!(L, S);
    expect(moved).toEqual({ moved: 0, dropped: 0, notes: [] });
    expect(executeMock, 'the move half must issue no SQL').toHaveBeenCalledTimes(1);
  });
});

describe('moveAiRunArtifacts — split disposition by anchor (execution-plane W01)', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('re-points ONLY session-anchored rows, leaving run-anchored evidence with the loser shell', async () => {
    executeMock.mockResolvedValueOnce({ rowCount: 4 });

    const outcome = await CUSTOM_EXECUTORS.ai_run_artifacts!(L, S);

    expect(outcome).toMatchObject({ moved: 4, dropped: 0 });
    expect(executeMock, 'exactly one statement — the scoped repoint').toHaveBeenCalledTimes(1);

    const compiled = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    expect(compiled.sql).toMatch(/update\s+ai_run_artifacts/i);
    // The anchor split IS the fix: without this predicate the statement would
    // also drag run-anchored rows off their immutable ai_agent_runs org and
    // 23503 the whole merge at COMMIT.
    expect(compiled.sql).toMatch(/run_id\s+is\s+null/i);
    expect(compiled.sql).not.toMatch(/run_id\s+is\s+not\s+null/i);
    // Bound params, not SQL text: a text-only assertion would pass against a
    // statement that moved rows the wrong way.
    expect(compiled.params).toContain(L);
    expect(compiled.params).toContain(S);
    // Survivor is the value being written, loser the row filter.
    expect(compiled.params.indexOf(S)).toBeLessThan(compiled.params.indexOf(L));
  });

  it('is registered as a custom policy, not leave-for-erasure', () => {
    expect(getOrgMergePolicies().get('ai_run_artifacts')?.kind).toBe('custom');
  });
});

// ============================================================================
// #5022 W01 Task 14 — script_executions detaches its AI origin on merge.
//
// It was a plain `repoint`. It still repoints org_id, but a merged execution
// must not keep pointing at an `ai_agent_runs` row: runs are
// `leave-for-erasure` (org_id is trigger-immutable), so the run stays with the
// loser shell and dies with it while the execution moves to the survivor.
//
// `ai_session_id` is NOT actually at risk here — `ai_sessions` is itself in
// REPOINT_TABLES and follows — but it is nulled together with the run id so
// merge and device-move behave identically and "the fact survives, the pointer
// does not" is ONE rule, not two. Do not "simplify" it back.
// ============================================================================
describe('script_executions merge policy detaches AI origin pointers (#5022 W01)', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('is classified custom, with a registered move executor', () => {
    const policies = getOrgMergePolicies();

    expect(policies.get('script_executions')).toMatchObject({ kind: 'custom' });
    expect(CUSTOM_EXECUTORS.script_executions).toBeTypeOf('function');
  });

  it('repoints org_id AND nulls both origin pointers in one statement', async () => {
    executeMock.mockResolvedValueOnce({ rowCount: 3 });

    const result = await CUSTOM_EXECUTORS.script_executions!(L, S);

    expect(executeMock).toHaveBeenCalledTimes(1);
    const sqlText = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(sqlText).toMatch(/UPDATE script_executions/);
    expect(sqlText).toMatch(/set org_id =|SET org_id =/i);
    expect(sqlText).toMatch(/ai_session_id = NULL/i);
    expect(sqlText).toMatch(/ai_agent_run_id = NULL/i);
    // ai_initiator_kind is RETAINED.
    expect(sqlText).not.toMatch(/ai_initiator_kind\s*=\s*NULL/i);
    expect(result.moved).toBe(3);
    expect(result.dropped).toBe(0);
  });

  it('is NOT listed as an executor that never writes org_id — it does write it', () => {
    // Guards against a copy-paste into CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID
    // in orgMergeRegistry.integration.test.ts, which would suppress the
    // assertion that this executor re-tenants its rows at all.
    const src = readFileSync(
      fileURLToPath(new URL('./orgMergeCustomExecutors.ts', import.meta.url)),
      'utf8',
    ).replace(/\s+/g, ' ');

    expect(src).toMatch(/UPDATE script_executions SET org_id =/);
    expect(src).toMatch(/ai_agent_run_id = NULL/);
  });
});

/**
 * Tool catalog (#5215 / #5216). `tool_sources_org_slug_uq (org_id, slug)
 * WHERE org_id IS NOT NULL` means two orgs may each own a source with the same
 * slug; a plain repoint would violate it and abort the whole merge. Dropping
 * the loser's registration instead would silently remove a working integration
 * (and its enabled tools) with no signal, so the executor RENAMES on collision.
 * The rename has to carry into `tool_source_tools.qualified_name`, which
 * embeds the slug — otherwise the resolver would keep advertising a name that
 * no longer splits back to a real source.
 */
describe('mergeToolSources / mergeToolSourceTools', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('classifies both tables as custom with registered move executors', () => {
    const policies = getOrgMergePolicies();

    expect(policies.get('tool_sources')).toMatchObject({ kind: 'custom' });
    expect(policies.get('tool_source_tools')).toMatchObject({ kind: 'custom' });
    expect(CUSTOM_EXECUTORS.tool_sources).toBeTypeOf('function');
    expect(CUSTOM_EXECUTORS.tool_source_tools).toBeTypeOf('function');
  });

  it('renames a colliding slug, rewrites the child qualified names, then repoints', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 1 }) // slug rename
      .mockResolvedValueOnce({ rowCount: 4 }) // qualified_name rewrite
      .mockResolvedValueOnce({ rowCount: 2 }); // repoint

    const result = await CUSTOM_EXECUTORS.tool_sources!(L, S);

    expect(executeMock).toHaveBeenCalledTimes(3);
    const renameSql = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(renameSql).toMatch(/UPDATE tool_sources/i);
    // Only on an actual collision under the survivor.
    expect(renameSql).toMatch(/EXISTS/i);
    // The suffix must stay inside tool_sources_slug_chk (^[a-z][a-z0-9]{1,23}$):
    // no underscore, no hyphen, and capped at 24 characters.
    expect(renameSql).not.toMatch(/\|\|\s*'_/);
    expect(renameSql).toMatch(/left\(/i);

    const qualifiedSql = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(qualifiedSql).toMatch(/UPDATE tool_source_tools/i);
    expect(qualifiedSql).toMatch(/qualified_name/i);
    expect(qualifiedSql).toMatch(/name_not_addressable/);

    const repointSql = dialect.sqlToQuery(executeMock.mock.calls[2]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(repointSql).toMatch(/UPDATE "?tool_sources"? SET org_id =/i);

    expect(result.moved).toBe(2);
    expect(result.dropped).toBe(0);
    expect(result.notes.join(' ')).toMatch(/renamed 1/);
  });

  it('emits no note when nothing collided', async () => {
    executeMock
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 5 });

    const result = await CUSTOM_EXECUTORS.tool_sources!(L, S);

    expect(result.moved).toBe(5);
    expect(result.notes).toEqual([]);
  });

  it('repoints tool_source_tools org_id so the owner guard still matches the parent', async () => {
    executeMock.mockResolvedValueOnce({ rowCount: 7 });

    const result = await CUSTOM_EXECUTORS.tool_source_tools!(L, S);

    expect(executeMock).toHaveBeenCalledTimes(1);
    const sqlText = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(sqlText).toMatch(/UPDATE tool_source_tools/i);
    expect(sqlText).toMatch(/SET org_id =/i);
    expect(result.moved).toBe(7);
    expect(result.dropped).toBe(0);
  });
});

/**
 * Tool Catalog W03 (#5218). `flows_org_slug_uq (org_id, slug)` lets two orgs
 * each own a flow with the same slug, so a plain repoint would abort the
 * merge on 23505 and a dedupe-DELETE would silently destroy a draft. The
 * resolve half renames the loser's colliding flows `<slug>_m<n>` and rewrites
 * step tool references to loser tool sources that `mergeToolSources` will
 * rename in the move phase (quorum risk 1) — resolve runs for every table
 * before move runs for any, so this cannot depend on walk order.
 */
describe('resolveFlows / mergeFlows', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  const LOSER_HEX3 = L.replace(/-/g, '').slice(0, 3);
  const def = (tools: string[]) => ({
    version: 1,
    name: 'x',
    trigger: { type: 'manual' },
    inputs: [],
    steps: tools.map((tool, i) => ({ id: `s${i}`, tool, input: {} })),
  });
  const updates = () =>
    executeMock.mock.calls
      .map((c) => dialect.sqlToQuery(c[0] as SQL))
      .filter((q) => /^\s*UPDATE flows/i.test(q.sql));
  /**
   * The run-cancellation half runs first and unconditionally (#5219 A3):
   * call 0 flags every active loser run, call 1 cancels the parked ones.
   */
  const mockRunPhase = (active = 0, cancelled = 0) =>
    executeMock
      .mockResolvedValueOnce({ count: active }) // cancel_requested_at on every active run
      .mockResolvedValueOnce([{ n: cancelled }]); // parked runs ended cancelled

  it('classifies flows as custom with both a resolve and a move half', () => {
    expect(getOrgMergePolicies().get('flows')).toMatchObject({ kind: 'custom' });
    expect(CUSTOM_RESOLVE_EXECUTORS.flows).toBeTypeOf('function');
    expect(CUSTOM_EXECUTORS.flows).toBeTypeOf('function');
  });

  it('rewrites nothing when the loser has no flows or runs', async () => {
    mockRunPhase();
    executeMock.mockResolvedValueOnce([]);
    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);
    expect(executeMock).toHaveBeenCalledTimes(3);
    expect(updates()).toHaveLength(0);
    expect(out).toEqual({ moved: 0, dropped: 0, notes: [] });
  });

  it('renames a colliding slug to _m1, retrying past a taken _m1, and leaves non-colliders alone', async () => {
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([
        { id: 'f1', slug: 'disk_cleanup', definition: def(['get_device_details']) },
        { id: 'f2', slug: 'patch_report', definition: def(['wait']) },
      ])
      .mockResolvedValueOnce([{ slug: 'disk_cleanup' }, { slug: 'disk_cleanup_m1' }]) // survivor + partner-wide slugs
      .mockResolvedValueOnce([]) // no colliding tool sources
      .mockResolvedValue({ count: 1 });

    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const ups = updates();
    expect(ups).toHaveLength(1);
    expect(ups[0]!.params).toContain('disk_cleanup_m2');
    expect(ups[0]!.params).toContain('f1');
    expect(out.dropped).toBe(0);
    expect(out.notes.join(' ')).toMatch(/renamed 1/);
  });

  it('cuts a 48-char base so the result fits, strips a trailing _, and never forms __', async () => {
    const long = 'a'.repeat(44) + '_bcd'; // 48 chars; cut at 45 ends in '_'
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([{ id: 'f1', slug: long, definition: def(['wait']) }])
      .mockResolvedValueOnce([{ slug: long }])
      .mockResolvedValueOnce([])
      .mockResolvedValue({ count: 1 });

    await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const slug = updates()[0]!.params.find((p) => typeof p === 'string' && p.endsWith('_m1')) as string;
    expect(slug).toBe('a'.repeat(44) + '_m1');
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug).not.toContain('__');
    expect(slug).toMatch(/^[a-z][a-z0-9_]{1,47}$/);
  });

  it('rewrites step tools naming a renamed loser source and bumps definition_version', async () => {
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([
        { id: 'f1', slug: 'asset_sync', definition: def(['hudu__get_asset', 'halo__create_ticket', 'wait']) },
      ])
      .mockResolvedValueOnce([]) // no flow slug collision
      .mockResolvedValueOnce([{ old_slug: 'hudu', new_slug: `hudum${LOSER_HEX3}` }])
      .mockResolvedValue({ count: 1 });

    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    // The rename map query mirrors mergeToolSources' suffix expression.
    const mapSql = dialect.sqlToQuery(executeMock.mock.calls[4]![0] as SQL).sql.replace(/\s+/g, ' ');
    expect(mapSql).toMatch(/FROM tool_sources/i);
    expect(mapSql).toMatch(/left\(/i);

    const ups = updates();
    expect(ups).toHaveLength(1);
    expect(ups[0]!.sql).toMatch(/definition_version = definition_version \+ 1/);
    const written = JSON.parse(ups[0]!.params.find((p) => typeof p === 'string' && p.startsWith('{')) as string);
    expect(written.steps.map((s: { tool: string }) => s.tool)).toEqual([
      `hudum${LOSER_HEX3}__get_asset`,
      'halo__create_ticket',
      'wait',
    ]);
    expect(out.notes.join(' ')).toMatch(/rewrote/);
  });

  // --- #5219 A3: enabled flows, runs and publications -----------------------

  it('pauses an enabled flow whose step tool it rewrites (org_merged) in the same statement, keeping its publication pointer', async () => {
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([
        { id: 'f1', slug: 'asset_sync', status: 'enabled', definition: def(['hudu__get_asset']) },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ old_slug: 'hudu', new_slug: `hudum${LOSER_HEX3}` }])
      .mockResolvedValue({ count: 1 });

    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const ups = updates();
    expect(ups).toHaveLength(1);
    const text = ups[0]!.sql.replace(/\s+/g, ' ');
    // The pause rides on the statement that rewrites the definition: the live
    // publication still names the old qualified tool, so it must be re-enabled.
    expect(text).toMatch(/definition = /);
    expect(text).toMatch(/status = 'paused'/);
    expect(text).toMatch(/paused_reason = 'org_merged'/);
    // flows_enabled_publication_chk: a paused flow keeps enabled_publication_seq.
    expect(text).not.toMatch(/enabled_publication_seq/);
    expect(out.notes.join(' ')).toMatch(/paused 1 enabled flow\(s\).*org_merged/);
  });

  it('leaves an enabled flow enabled when nothing in it is rewritten (a slug rename alone is not drift)', async () => {
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([
        { id: 'f1', slug: 'disk_cleanup', status: 'enabled', definition: def(['hudu__get_asset']) },
        { id: 'f2', slug: 'patch_report', status: 'enabled', definition: def(['get_device_details']) },
      ])
      .mockResolvedValueOnce([{ slug: 'disk_cleanup' }]) // f1 slug collides
      .mockResolvedValueOnce([]) // no colliding tool sources
      .mockResolvedValue({ count: 1 });

    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const ups = updates();
    expect(ups).toHaveLength(1); // f1 renamed; f2 untouched
    expect(ups[0]!.sql).not.toMatch(/paused/);
    expect(ups[0]!.params).not.toContain('org_merged');
    expect(out.notes.join(' ')).not.toMatch(/paused/);
  });

  it('never pauses a draft (flows_enabled_publication_chk) or re-reasons an already paused flow', async () => {
    mockRunPhase();
    executeMock
      .mockResolvedValueOnce([
        { id: 'f1', slug: 'a_draft', status: 'draft', definition: def(['hudu__get_asset']) },
        { id: 'f2', slug: 'a_paused', status: 'paused', definition: def(['hudu__get_asset']) },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ old_slug: 'hudu', new_slug: `hudum${LOSER_HEX3}` }])
      .mockResolvedValue({ count: 1 });

    await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const ups = updates();
    expect(ups).toHaveLength(2);
    for (const up of ups) {
      expect(up.sql).toMatch(/definition = /);
      expect(up.sql).not.toMatch(/paused/);
    }
  });

  it('flags every active loser run cancel_requested_at, ends parked runs cancelled org_merged, and never cancels under a live lease', async () => {
    mockRunPhase(5, 3);
    executeMock.mockResolvedValueOnce([]); // no loser org flows

    const out = await CUSTOM_RESOLVE_EXECUTORS.flows!(L, S);

    const flag = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    const flagSql = flag.sql.replace(/\s+/g, ' ');
    expect(flagSql).toMatch(/^ ?UPDATE flow_runs SET cancel_requested_at = COALESCE\(cancel_requested_at, now\(\)\)/);
    expect(flagSql).toMatch(/status IN \('queued', 'running', 'waiting', 'awaiting_approval'\)/);
    expect(flagSql).not.toMatch(/status = 'cancelled'/);
    expect(flag.params).toEqual([L]);

    const cancel = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL);
    const cancelSql = cancel.sql.replace(/\s+/g, ' ');
    expect(cancelSql).toMatch(/UPDATE flow_runs SET status = 'cancelled'/);
    expect(cancelSql).toMatch(/error_code = 'org_merged'/);
    expect(cancelSql).toMatch(/cancel_requested_at = COALESCE\(cancel_requested_at, now\(\)\)/);
    // flow_runs_finished_chk / flow_runs_waiting_chk / flow_runs_lease_pair_chk.
    expect(cancelSql).toMatch(/finished_at = now\(\)/);
    expect(cancelSql).toMatch(/wake_at = NULL/);
    expect(cancelSql).toMatch(/lease_token = NULL/);
    expect(cancelSql).toMatch(/lease_expires_at = NULL/);
    // Parked states only — a running run is never written cancelled — and
    // only when no live lease is held (a resuming slice owns it otherwise).
    expect(cancelSql).toMatch(/status IN \('queued', 'waiting', 'awaiting_approval'\)/);
    expect(cancelSql).not.toMatch(/'running'\s*[,)]/);
    expect(cancelSql).toMatch(/lease_expires_at IS NULL OR lease_expires_at <= now\(\)/);
    // The parked step of a cancelled awaiting_approval run is closed with it.
    expect(cancelSql).toMatch(/UPDATE flow_run_steps/);
    expect(cancelSql).toMatch(/status = 'awaiting_approval'/);
    expect(cancel.params).toEqual([L]);

    // Runs are leave-for-erasure: nothing here moves an org_id.
    for (const call of executeMock.mock.calls.slice(0, 2)) {
      const q = dialect.sqlToQuery(call[0] as SQL);
      expect(q.sql).not.toMatch(/SET org_id|org_id = .*survivor/i);
      expect(q.params).not.toContain(S);
    }

    const notes = out.notes.join(' ');
    expect(notes).toMatch(/cancelled 3 parked run\(s\)/);
    expect(notes).toMatch(/2 running run\(s\).*next checkpoint/);
    expect(out).toMatchObject({ moved: 0, dropped: 0 });
  });

  it('flow_versions repoint with their flow (generic repoint, partner-wide rows untouched); runs and steps stay for erasure', () => {
    const policies = getOrgMergePolicies();
    expect(policies.get('flow_versions')).toMatchObject({ kind: 'repoint' });
    // The generic repoint is `UPDATE flow_versions SET org_id = S WHERE org_id = L`
    // (buildRepoint): every loser-org publication is a publication of a loser-org
    // flow (flow_versions_owner_guard_trg, DEFERRED), and an org_id NULL
    // partner-wide row never matches.
    expect(CUSTOM_EXECUTORS.flow_versions).toBeUndefined();
    expect(policies.get('flow_runs')).toMatchObject({ kind: 'leave-for-erasure' });
    expect(policies.get('flow_run_steps')).toMatchObject({ kind: 'leave-for-erasure' });
    const flowsPolicy = policies.get('flows');
    expect(flowsPolicy?.kind === 'custom' ? flowsPolicy.note : '').toMatch(/org_merged/);
  });

  it('move half repoints org_id only (partner-wide rows have org_id NULL and are untouched)', async () => {
    executeMock.mockResolvedValueOnce({ count: 3 });
    const out = await CUSTOM_EXECUTORS.flows!(L, S);
    const text = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL).sql;
    expect(text).toMatch(/UPDATE "flows" SET org_id =/);
    expect(text).toMatch(/WHERE org_id =/);
    expect(out).toEqual({ moved: 3, dropped: 0, notes: [] });
  });
});

describe('mergeInstallerBootstrapTokens — the loser\'s unredeemed installer tokens expire, never carry over', () => {
  afterEach(() => {
    executeMock.mockReset();
  });

  it('is a custom merge policy, not a plain repoint', () => {
    expect(getOrgMergePolicies().get('installer_bootstrap_tokens')?.kind).toBe('custom');
  });

  it('expires the loser\'s unexpired tokens BEFORE repointing, keyed on the loser only', async () => {
    const mergeTokens = CUSTOM_EXECUTORS.installer_bootstrap_tokens;
    expect(mergeTokens).toBeTypeOf('function');
    executeMock
      .mockResolvedValueOnce({ rowCount: 2 }) // expire
      .mockResolvedValueOnce({ rowCount: 5 }); // repoint

    const outcome = await mergeTokens!(L, S);

    expect(outcome).toMatchObject({ moved: 5, dropped: 0 });
    expect(outcome.notes?.join(' ')).toMatch(/installer_bootstrap_tokens: expired 2/);
    const expireQuery = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    const repointQuery = dialect.sqlToQuery(executeMock.mock.calls[1]![0] as SQL);
    expect(expireQuery.sql).toMatch(/update\s+installer_bootstrap_tokens/i);
    expect(expireQuery.sql).toMatch(/set\s+expires_at\s*=/i);
    // Exhausted tokens too: a cancelled install refunds a slot.
    expect(expireQuery.sql).not.toMatch(/consumed_count/i);
    expect(expireQuery.sql).toMatch(/expires_at\s*>\s*now\(\)/i);
    expect(expireQuery.params).toContain(L);
    expect(expireQuery.params).not.toContain(S);
    expect(repointQuery.sql).toMatch(/update\s+"?installer_bootstrap_tokens"?/i);
  });

  it('reports the expiry in the merge preview with the executor\'s predicate', async () => {
    const { CUSTOM_WOULD_REVOKE_COUNTS } = await import('./orgMergeCustomExecutors');
    const count = CUSTOM_WOULD_REVOKE_COUNTS.installer_bootstrap_tokens;
    expect(count).toBeTypeOf('function');
    const { sql: text, params } = dialect.sqlToQuery(count!(L));
    expect(text).toMatch(/from\s+installer_bootstrap_tokens/i);
    expect(text).not.toMatch(/consumed_count/i);
    expect(text).toMatch(/expires_at\s*>\s*now\(\)/i);
    expect(params).toContain(L);
  });
});

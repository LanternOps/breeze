import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { deleteDeviceCascade, type DeviceDeletionTx } from './deviceDeletion';

const sentry = { captureMessage: vi.fn() };
// The service reports through the `services/sentry` WRAPPER (init guard +
// scrubEvent), not raw `@sentry/node`, so that is what has to be mocked —
// mocking the raw SDK here would silently intercept nothing.
vi.mock('./sentry', () => ({
  captureMessage: (...a: unknown[]) => sentry.captureMessage(...a),
}));

// The fix-memory side of the cascade (#7278) is unit-tested in
// fixMemory/store.test.ts; here it only has to run in THIS transaction, at the
// right point. The stand-in records a marker statement through the same tx.
const fixMemoryStore = vi.hoisted(() => ({
  deleteDeviceFixOutcomes: vi.fn(async (tx: { execute(q: unknown): Promise<unknown> }, deviceId: string) => {
    await tx.execute(`__FIX_OUTCOMES_DELETE_AND_STALE_MARK__:${deviceId}`);
    return { deleted: 0, identitiesMarked: 0 };
  }),
}));
vi.mock('./fixMemory/store', () => fixMemoryStore);

// The row locks are proven on real Postgres, in
// softwareDeploymentDeviceExit.integration.test.ts.
const deviceExit = vi.hoisted(() => ({ lockRowsOfDevice: vi.fn(async (..._args: unknown[]) => []) }));
vi.mock('./softwareDeploymentDeviceExit', () => deviceExit);

/**
 * Captures the SQL this cascade issues, in order, so the lock-ordering
 * regression is testable without a database. Follows the `ops` pattern from
 * the #3739 fix (BREEZE-1S).
 *
 * What this CANNOT prove, and deliberately does not claim: that Postgres
 * actually acquired a row lock, that RLS did not filter the row, or that two
 * concurrent transactions serialize. Those need two real connections and belong
 * in an integration test. What it does prove is the ordering contract — that
 * the lock statement is issued before any child table is touched — which is the
 * part a refactor can silently break.
 */
/**
 * A result shaped the way THIS driver actually returns one.
 *
 * The api runs on drizzle-orm/postgres-js (`db/index.ts`), whose `execute()`
 * resolves to an array-like carrying `.count`. It has no `.rowCount` and no
 * `.rows`. An earlier revision of this mock returned `{ rowCount, rows: [] }` —
 * the node-postgres shape — so the code, the mock and the assertions all agreed
 * with each other and were all wrong about the driver, hiding a read that
 * returned 0 on every call. Keep this faithful: if the mock lies, the test
 * cannot see the bug it exists to catch.
 */
function pgResult(rowCount: number): unknown {
  const rows: Record<string, unknown>[] = Array.from({ length: rowCount }, () => ({
    id: 'device-1',
  }));
  Object.defineProperty(rows, 'count', { value: rowCount, enumerable: false });
  return rows;
}

function captureTx(lockedRowCount = 1) {
  const statements: string[] = [];
  const tx: DeviceDeletionTx = {
    select: vi.fn(),
    execute: vi.fn().mockImplementation((query: unknown) => {
      const text = JSON.stringify(query);
      statements.push(text);
      if (text.includes('FROM device_network_isolations')) return Promise.resolve([]);
      if (text.includes('SELECT component_key FROM device_hardware_components')) {
        return Promise.resolve([]);
      }
      if (text.includes('FOR UPDATE')) {
        return Promise.resolve(pgResult(lockedRowCount));
      }
      // The tighten statement reads pg_settings (milliseconds, as an integer)
      // and applies the bound in the SAME statement — postgres-js returns a row
      // array carrying a non-enumerable `.count`.
      if (text.includes('pg_settings')) {
        const row: Record<string, unknown>[] = [{ prior_ms: '7000' }];
        Object.defineProperty(row, 'count', { value: 1, enumerable: false });
        return Promise.resolve(row);
      }
      return Promise.resolve(pgResult(0));
    }),
    delete: vi.fn().mockImplementation(() => {
      statements.push('__DELETE_DEVICES_ROW__');
      return { where: vi.fn().mockResolvedValue(undefined) };
    }),
  };
  return { tx, statements };
}

describe('deleteDeviceCascade lock ordering', () => {
  it('deletes time status once before the device through the central cascade', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    const matches = statements.filter((s) => s.includes('device_time_status'));
    expect(matches).toHaveLength(1);
    expect(statements.indexOf(matches[0]!)).toBeLessThan(
      statements.indexOf('__DELETE_DEVICES_ROW__'),
    );
    expect(statements.findIndex((s) => s.includes('FOR UPDATE'))).toBeLessThan(
      statements.indexOf(matches[0]!),
    );
  });
  it("removes only the device's own device-level config policy assignments, before the device row (#12293)", async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    const matches = statements.filter((s) => s.includes('config_policy_assignments'));
    expect(matches).toHaveLength(1);
    const statement = matches[0]!;
    expect(statement).toContain('DELETE FROM config_policy_assignments');
    // Scoped to the device level: a group, site or org row must never match.
    expect(statement).toContain("level = 'device' AND target_id = ");
    expect(statement).toContain('"device-1"');
    expect(statements.findIndex((s) => s.includes('FOR UPDATE'))).toBeLessThan(statements.indexOf(statement));
    expect(statements.indexOf(statement)).toBeLessThan(statements.indexOf('__DELETE_DEVICES_ROW__'));
  });

  it('locks the software deployment rows after the device and before the commands go', async () => {
    const { tx, statements } = captureTx();
    deviceExit.lockRowsOfDevice.mockImplementationOnce(async () => { statements.push('__LOCK_ROWS__'); return []; });
    await deleteDeviceCascade(tx, 'device-1');
    expect(deviceExit.lockRowsOfDevice).toHaveBeenLastCalledWith(tx, 'device-1');
    const at = statements.indexOf('__LOCK_ROWS__');
    expect(at).toBeGreaterThan(statements.findIndex((s) => s.includes('FOR UPDATE')));
    expect(at).toBeLessThan(statements.findIndex((s) => s.includes('DELETE FROM')));
    expect(at).toBeLessThan(statements.findIndex((s) => s.includes('device_commands')));
  });

  it('locks the devices row BEFORE touching any child table (40P01, cf. #3739)', async () => {
    // FK constraints force children-before-parent for the DELETEs, so the
    // order cannot be inverted to match the rest of the codebase. Every other
    // writer spanning both levels takes the devices row first, so without an
    // explicit parent lock a permanent delete racing a re-enrollment of the
    // same device is a textbook AB-BA deadlock.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    // Guard against a vacuous order check: the cascade must actually have run
    // past the lock, otherwise "first statement" is trivially satisfied.
    expect(statements.length).toBeGreaterThan(5);
    expect(statements).toContain('__DELETE_DEVICES_ROW__');

    // NOTE ON WHAT THIS CAN AND CANNOT SEE: these assertions prove the ORDER in
    // which statements are emitted, nothing more. The mock has no connection,
    // transaction, savepoint or GUC semantics, so it would still pass if the
    // timeout were '3000s', if is_local were false, or if each statement ran on
    // a different pooled connection. Proving the bound actually fires needs two
    // real connections and belongs in an integration test.
    //
    // Emission order: ONE tighten-and-read statement, take the lock, put it
    // back — all before any child table is touched. This used to be four
    // statements; reading pg_settings and applying the bound now ride together,
    // which is what removes the client-side unit parsing.
    expect(statements[0]).toContain('pg_settings');
    expect(statements[0]).toContain('set_config');
    expect(statements[1]).toContain('FOR UPDATE');
    expect(statements[1]).toContain('devices');
    expect(statements[2]).toContain('set_config');
    expect(statements[2]).toContain('lock_timeout');

    // And nothing touches a child table ahead of it.
    const lockIndex = statements.findIndex((t) => t.includes('FOR UPDATE'));
    expect(lockIndex).toBe(1);
  });

  it('detaches topology using the locked stored scope after asset detachment and before binding deletion', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    const detach = statements.findIndex(statement => statement.includes('breeze_detach_topology_inventory_binding'));
    expect(detach).toBeGreaterThan(2); // Parent lock and timeout restore still precede it.
    expect(statements.filter(statement => statement.includes('breeze_detach_topology_inventory_binding'))).toHaveLength(1);
    expect(statements[detach]).toContain("'device', d.id, d.org_id, d.site_id");
    expect(statements[detach]).toContain('FROM devices d WHERE d.id = ');
    const assetDetach = statements.findIndex(statement => statement.includes('UPDATE') && statement.includes('discovered_assets') && statement.includes('linked_device_id') && !statement.includes('FOR UPDATE'));
    expect(assetDetach).toBeGreaterThan(2);
    expect(detach).toBeGreaterThan(assetDetach);
    const bindingDelete = statements.findIndex(statement => statement.includes('DELETE FROM') && statement.includes('topology_node_bindings'));
    expect(bindingDelete).toBeGreaterThan(detach); // Required registry entry remains as a no-op.
  });

  it('locks the discovered assets linking the device in ascending id, after the device and before the detach', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    const lock = statements.findIndex((s) => s.includes('SELECT id FROM discovered_assets WHERE linked_device_id = ')
      && s.includes(' ORDER BY id FOR UPDATE'));
    const detach = statements.findIndex((s) => s.includes('UPDATE') && s.includes('discovered_assets') && s.includes('linked_device_id')
      && !s.includes('FOR UPDATE'));
    expect(lock).toBeGreaterThan(1); // the device lock is statement 1
    expect(detach).toBeGreaterThan(lock);
  });

  it('restores the caller lock_timeout immediately after taking the lock', async () => {
    // set_config(..., true) is TRANSACTION-local, not statement-local, and both
    // callers run inside an outer transaction (withDbAccessContext) where a
    // nested db.transaction() is only a SAVEPOINT — releasing which does NOT
    // undo a SET LOCAL. Left in force, this function's 3s bound would govern
    // every child DELETE, the route's link-group dissolution, and every later
    // device in the reaper's pass. It must be handed back at once.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const restoreIndex = statements.findIndex(
      (t, i) => i > 1 && t.includes('set_config') && t.includes('lock_timeout')
    );
    expect(restoreIndex).toBe(2);
    // Restored to the caller's value, not blindly reset to a hardcoded default.
    expect(statements[restoreIndex]).toContain('7000ms');

    // Nothing that can block may sit between the lock and the restore.
    const firstChildWrite = statements.findIndex(
      (s) => s.includes('DELETE FROM') || s === '__DELETE_DEVICES_ROW__'
    );
    expect(firstChildWrite).toBeGreaterThan(restoreIndex);
  });

  it('stays bounded, reports, and skips the restore when the prior lock_timeout cannot be read', async () => {
    // This used to assert a throw, then briefly asserted an UNBOUNDED wait —
    // both wrong. Aborting kills a delete whose SELF_UNINSTALL already went out;
    // proceeding unbounded pins a pooled connection, which is the outage class
    // the bound exists to prevent. Applying the bound inside the SQL statement
    // makes the question moot: the timeout is ALREADY tightened by the time the
    // client tries to decode the prior value, so an unreadable result costs
    // only the restore — and skipping that leaves the STRICTER value in force.
    const statements: string[] = [];
    const tx: DeviceDeletionTx = {
      select: vi.fn(),
      execute: vi.fn().mockImplementation((query: unknown) => {
        const text = JSON.stringify(query);
        statements.push(text);
        if (text.includes('FROM device_network_isolations')) return Promise.resolve([]);
        if (text.includes('SELECT component_key FROM device_hardware_components')) {
          return Promise.resolve([]);
        }
        // A result the decoder genuinely cannot read: it is neither a
        // postgres-js array nor a node-postgres `{rows}`.
        //
        // This fixture used to BE `{ rows: [{ prior_ms: '7000' }] }`, chosen
        // when the decoder only understood arrays. It now understands `{rows}`
        // too — that shape carries the answer, and treating it as unreadable
        // made a parseable result fail — so simulating "unreadable" needs a
        // shape that really is.
        if (text.includes('pg_settings')) {
          return Promise.resolve({ unexpected: 'shape' });
        }
        if (text.includes('UPDATE alerts SET device_id = NULL')) {
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
        // Other statements stay in a readable node-postgres shape: the point
        // here is one undecodable prior value, not a broken driver.
        return Promise.resolve({ rows: [{ id: 'device-1' }], rowCount: 1 });
      }),
      delete: vi.fn().mockImplementation(() => {
        statements.push('__DELETE_DEVICES_ROW__');
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    };

    sentry.captureMessage.mockClear();
    await expect(deleteDeviceCascade(tx, 'device-1')).resolves.toEqual({ detachedTopologyAlerts: 0 });

    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(String(sentry.captureMessage.mock.calls[0]?.[0])).toContain('lock_timeout');
    // The bound WAS applied (it rides on the same statement), so each bounded
    // window (the parent-row lock and the fix-memory step, #7278) issued its one
    // tightening set_config and none afterwards to undo it.
    expect(statements.filter((t) => t.includes('set_config') && t.includes('lock_timeout')).length).toBe(2);
    expect(statements[0]).toContain('pg_settings');
    expect(statements.some((t) => t.includes('FOR UPDATE'))).toBe(true);
    expect(statements).toContain('__DELETE_DEVICES_ROW__');
  });

  it('does not widen a caller that already set a stricter lock_timeout', async () => {
    // The doc comment promises this function will not relax a tighter bound.
    // An unconditional set_config broke that promise: a caller holding 500ms
    // was silently relaxed to 3000ms for the REST of the outer transaction,
    // because SET LOCAL is transaction-scoped, not statement-scoped.
    const statements: string[] = [];
    const tx: DeviceDeletionTx = {
      select: vi.fn(),
      execute: vi.fn().mockImplementation((query: unknown) => {
        const text = JSON.stringify(query);
        statements.push(text);
        if (text.includes('FROM device_network_isolations')) return Promise.resolve([]);
        if (text.includes('SELECT component_key FROM device_hardware_components')) {
          return Promise.resolve([]);
        }
        if (text.includes('pg_settings')) {
          const row: Record<string, unknown>[] = [{ prior_ms: '500' }];
          Object.defineProperty(row, 'count', { value: 1, enumerable: false });
          return Promise.resolve(row);
        }
        const empty: Record<string, unknown>[] = [{ id: 'device-1' }];
        Object.defineProperty(empty, 'count', { value: 1, enumerable: false });
        return Promise.resolve(empty);
      }),
      delete: vi.fn().mockImplementation(() => {
        statements.push('__DELETE_DEVICES_ROW__');
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    };

    await deleteDeviceCascade(tx, 'device-1');

    // The SQL CASE keeps the caller's 500ms, and because nothing changed there
    // is no restore statement afterwards — one set_config per bounded window
    // (the parent-row lock and the fix-memory step, #7278), no restores.
    expect(statements.filter((t) => t.includes('set_config') && t.includes('lock_timeout')).length).toBe(2);

    // Assert the CONDITIONAL is actually in the generated SQL. The mock returns
    // prior_ms=500 whatever it is handed, so a count of set_config calls proves
    // nothing about never-widening: replacing the CASE with an unconditional
    // 3000ms assignment leaves every other assertion in this test green. The
    // decision is made by Postgres, so the only thing observable from here is
    // that the expression was sent.
    const tighten = statements.find((t) => t.includes('pg_settings'))!;
    expect(tighten, 'the never-widen CASE is not in the generated SQL').toContain('CASE WHEN');
    // Pin the COMPARISON, not just that a CASE exists. Flipping `>` to `<`
    // widens a stricter caller and left a `CASE WHEN`/`ELSE` check green: the
    // mock returns prior_ms=500 whatever SQL it is handed, so the direction of
    // the test is invisible from the JS side. Only the operator distinguishes
    // "keep the stricter value" from "replace it".
    expect(tighten, 'the tighten no longer keeps the caller when prior < bound')
      .toContain('prior.ms > ');
    expect(tighten).toContain('ELSE prior.ms END');
    // Still took the lock and still completed under the caller's own bound.
    expect(statements.some((t) => t.includes('FOR UPDATE'))).toBe(true);
    expect(statements).toContain('__DELETE_DEVICES_ROW__');
  });

  it('applies the bound when the caller\'s is looser, and restores exactly what was there', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    // captureTx reports 7000ms > 3000ms, so the bound genuinely tightens and
    // must be applied — then restored to the caller's ORIGINAL value, not to a
    // hard-coded default.
    const sets = statements.filter((t) => t.includes('set_config') && t.includes('lock_timeout'));
    // Two bounded windows, each tightened then restored: the parent-row lock
    // and the fix-memory identity locks (#7278).
    expect(sets.length).toBe(4);
    expect(sets[0]).toContain('3000');
    expect(sets[1]).toContain('7000ms');
    expect(sets[2]).toContain('3000');
    expect(sets[3]).toContain('7000ms');
  });

  it('deletes fix_outcomes through the fix-memory store, which stale-marks their aggregates, before the generic child deletes (#7278)', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    expect(fixMemoryStore.deleteDeviceFixOutcomes).toHaveBeenCalledWith(tx, 'device-1');
    const marker = statements.indexOf('"__FIX_OUTCOMES_DELETE_AND_STALE_MARK__:device-1"');
    expect(marker).toBeGreaterThan(statements.findIndex((s) => s.includes('FOR UPDATE')));
    // A bare DELETE would drop the proof without marking fix_memory stale; the
    // generic loop's statement must come after (and find nothing left).
    const generic = statements.findIndex((s) => s.includes('DELETE FROM') && s.includes('"fix_outcomes"'));
    expect(generic === -1 || generic > marker).toBe(true);
    expect(marker).toBeLessThan(statements.indexOf('__DELETE_DEVICES_ROW__'));
  });

  it('bounds the fix-memory identity-lock wait with lock_timeout and restores the caller value right after (#7278 review)', async () => {
    // The identity locks can queue behind a whole-partner rebuild while this
    // transaction holds the devices row; unbounded, that pins the connection
    // and every writer of the row. Bounded, it fails fast with a retryable 55P03.
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');
    const marker = statements.indexOf('"__FIX_OUTCOMES_DELETE_AND_STALE_MARK__:device-1"');
    const tightens = statements.map((s, i) => (s.includes('pg_settings') ? i : -1)).filter((i) => i >= 0);
    expect(tightens).toHaveLength(2); // the parent-row lock, then the fix-memory step
    expect(tightens[1]!).toBeLessThan(marker);
    expect(tightens[1]!).toBeGreaterThan(statements.findIndex((s) => s.includes('FOR UPDATE')));
    const restore = statements[marker + 1]!;
    expect(restore).toContain("set_config('lock_timeout'");
    expect(restore).toContain('7000ms');
  });

  it('deletes the devices row last, after the child tables', async () => {
    // The other half of the contract: the parent lock moves to the front, the
    // parent DELETE stays at the back. A change that "fixed" ordering by
    // moving the delete would violate the FKs.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    // Only the backup-fence disarm (#7982) follows it: the devices-row delete
    // itself FK-cascades into backup_snapshot_id_reservations, so the fence
    // must stay armed through it.
    expect(statements[statements.length - 2]).toBe('__DELETE_DEVICES_ROW__');
    expect(statements[statements.length - 1]).toContain('breeze.backup_erasure_org');
    expect(statements[statements.length - 1]).not.toContain('DELETE');
  });

  // #4371 fixup: agent_rollback_events and pam_actuation_results joined
  // peripheral_policy_delivery_events under the SAME guarded escalation —
  // all three have DELETE fully revoked from breeze_app (see
  // DEVICE_CASCADE_AUDIT_ADMIN_TABLES in deviceDeletion.ts).
  it.each([
    'peripheral_policy_delivery_events',
    'agent_rollback_events',
    'pam_actuation_results',
  ])('uses the guarded audit-retention role for append-only table %s', async (table) => {
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const rowDelete = statements.findIndex((statement) =>
      statement.includes(table) && statement.includes('DELETE FROM')
    );
    expect(rowDelete, `no DELETE statement found for ${table}`).toBeGreaterThan(0);
    expect(statements[rowDelete - 2]).toContain('SET LOCAL ROLE breeze_audit_admin');
    expect(statements[rowDelete - 1]).toContain('breeze.allow_audit_retention');
    expect(statements[rowDelete + 1]).toContain('RESET ROLE');
  });

  it('does NOT use the audit-admin escalation for ordinary device-cascade tables', async () => {
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    // automation_action_results and device_software_inventory_state keep
    // DELETE granted to breeze_app (only TRUNCATE was revoked, and nothing
    // deletes via TRUNCATE) — they must NOT be routed through the
    // escalation, or the escalation set has silently over-grown.
    for (const table of ['automation_action_results', 'device_software_inventory_state']) {
      const rowDelete = statements.findIndex((statement) =>
        statement.includes(table) && statement.includes('DELETE FROM')
      );
      expect(rowDelete, `no DELETE statement found for ${table}`).toBeGreaterThan(0);
      expect(statements[rowDelete - 1]).not.toContain('breeze_audit_admin');
      expect(statements[rowDelete - 1]).not.toContain('breeze.allow_audit_retention');
    }
  });
});


describe('deleteDeviceCascade backup storage fence (#7982)', () => {
  // Org erasure (#7980) keeps an erased org's backup objects by fencing every
  // backup source row it deletes: the BEFORE DELETE trigger
  // breeze_backup_erasure_fence_on_delete records a backup_erasure_targets row
  // whenever `breeze.backup_erasure_org` names the deleted row's org. Device
  // purge deletes the same rows (backup_snapshots, retirements, reservations,
  // and recovery media through recovery_tokens' ON DELETE CASCADE), so it must
  // arm the same trigger, or storage GC later sees the device's snapshot
  // prefixes as unowned orphans on a shared bucket and reclaims them.
  const isFenceSet = (t: string) => t.includes('set_config') && t.includes('breeze.backup_erasure_org');

  it('arms the fence for the device org after the parent lock and before any child row is deleted', async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');

    const lock = statements.findIndex((t) => t.includes('FOR UPDATE'));
    const arm = statements.findIndex((t) => isFenceSet(t) && t.includes('FROM devices'));
    const firstDelete = statements.findIndex((t) => t.includes('DELETE FROM') || t === '__DELETE_DEVICES_ROW__');
    const firstBackup = statements.findIndex((t) => t.includes('backup_snapshots'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(arm).toBeGreaterThan(lock);
    expect(firstDelete).toBeGreaterThan(arm);
    expect(firstBackup).toBeGreaterThan(arm);
    expect(statements[arm]).toContain('org_id');
  });

  it("puts the caller's fence context back once the device row is gone", async () => {
    const { tx, statements } = captureTx();
    await deleteDeviceCascade(tx, 'device-1');

    const deviceRow = statements.indexOf('__DELETE_DEVICES_ROW__');
    const sets = statements.map((t, i) => [t, i] as const).filter(([t]) => isFenceSet(t));
    expect(sets.length).toBe(2);
    expect(sets[1]![1]).toBeGreaterThan(deviceRow);
    // The prior value is read before arming, so an enclosing context is put
    // back as it was rather than cleared.
    const priorRead = statements.findIndex((t) => t.includes('current_setting') && t.includes('breeze.backup_erasure_org'));
    expect(priorRead).toBeGreaterThanOrEqual(0);
    expect(priorRead).toBeLessThan(sets[0]![1]);
  });
});

describe('deleteDeviceCascade link detach (#3952)', () => {
  /** The UPDATE this cascade issues for one linked_device_id table. */
  function detachStatementFor(statements: string[], table: string): string {
    const match = statements.filter(
      (s) => s.includes(table) && s.includes('linked_device_id') && !s.includes('FOR UPDATE')
    );
    // Exactly one, or the assertions below could be reading the wrong statement.
    expect(match, `expected one detach UPDATE for ${table}`).toHaveLength(1);
    return match[0]!;
  }

  it('clears link_source in the SAME statement that nulls discovered_assets.linked_device_id', async () => {
    // #3952 — `discovered_assets_link_source_requires_link` (migration
    // 2026-06-27-discovered-asset-link-source.sql) is
    // CHECK (link_source IS NULL OR linked_device_id IS NOT NULL). An
    // auto-linked asset therefore carries link_source='auto', and nulling
    // linked_device_id ALONE leaves "a source without a link" — Postgres
    // raises 23514 and the whole permanent-delete transaction rolls back as a
    // 500. Both columns must be cleared, and in one statement: a second
    // follow-up UPDATE would still leave the row constraint-violating at the
    // moment the first one is applied.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const detach = detachStatementFor(statements, 'discovered_assets');
    expect(detach).toContain('link_source');
  });

  it('does not invent a link_source column on the other linked table', async () => {
    // network_change_events also lives in DEVICE_LINKED_DEVICE_ID_TABLES but
    // has no link_source column, so a fix that blanket-appended the assignment
    // to every table in the loop would trade a 23514 for a 42703
    // (undefined_column) — a 500 either way. This is the assertion that
    // distinguishes "clear the columns this table actually has" from
    // "clear link_source everywhere".
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const detach = detachStatementFor(statements, 'network_change_events');
    expect(detach).not.toContain('link_source');
  });

  it('detaches manual_assets with linked_device_id alone (#4622)', async () => {
    // manual_assets joined DEVICE_LINKED_DEVICE_ID_TABLES in #4622. The rows
    // are hand-entered inventory (serial, asset tag, assigned contact, notes)
    // that must OUTLIVE the device, so the cascade detaches rather than
    // deletes — and it declares no link-conditional CHECK constraint, so it
    // has no DEVICE_LINK_DEPENDENT_COLUMNS entry and nothing else may be
    // cleared alongside. The loop is data-driven, so this is cheap insurance
    // that registration actually produces the statement.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const detach = detachStatementFor(statements, 'manual_assets');
    expect(detach).not.toContain('link_source');
    expect(
      statements.filter((s) => s.includes('manual_assets') && s.includes('delete')),
      'manual_assets must be DETACHED, never deleted, by a device cascade',
    ).toHaveLength(0);
  });
});

describe('deleteDeviceCascade EDR detection site snapshot (#8165, spec D14)', () => {
  it('snapshots last_site_id on linked EDR detections after the lock and before the device delete', async () => {
    // edr_detections.(breeze_device_id, org_id) -> devices(id, org_id) is
    // ON DELETE SET NULL (breeze_device_id), so the hard delete itself clears
    // the link. Without this snapshot the finding becomes a "never linked"
    // null-device row that every site-restricted technician in the org can
    // see — visibility widened as a side effect of a delete.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const snapshots = statements.filter((s) => s.includes('edr_detections'));
    expect(snapshots, 'expected exactly one edr_detections statement').toHaveLength(1);
    const snapshot = snapshots[0]!;
    expect(snapshot).toContain('last_site_id');
    expect(snapshot).toContain('SELECT site_id FROM devices WHERE id =');
    expect(snapshot).toContain('device_detached_at = COALESCE(device_detached_at, now())');
    // Snapshot only: the FK's column-list SET NULL clears the link itself.
    expect(snapshot).not.toContain('breeze_device_id = NULL');

    const lockIdx = statements.findIndex((s) => s.includes('FOR UPDATE'));
    const snapshotIdx = statements.indexOf(snapshot);
    const deleteIdx = statements.indexOf('__DELETE_DEVICES_ROW__');
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotIdx).toBeGreaterThan(lockIdx);
    expect(snapshotIdx).toBeLessThan(deleteIdx);
  });

  it('clears the EDR endpoint link together with device_match_source before the device delete', async () => {
    // The FK's SET NULL (breeze_device_id) alone would leave a 'manual'
    // provenance on an unlinked endpoint, which the matcher never re-matches.
    const { tx, statements } = captureTx();

    await deleteDeviceCascade(tx, 'device-1');

    const detaches = statements.filter((s) => s.includes('edr_endpoints'));
    expect(detaches).toHaveLength(1);
    expect(detaches[0]).toContain('breeze_device_id = NULL, device_match_source = NULL');
    expect(statements.indexOf(detaches[0]!)).toBeLessThan(statements.indexOf('__DELETE_DEVICES_ROW__'));
  });
});

describe('deleteDeviceCascade when the parent lock is not acquired', () => {
  it('reports rather than aborting when FOR UPDATE matches no row', async () => {
    // Zero rows means the device is already gone (a re-run, or two reapers
    // racing) or RLS filtered it. Deleting an absent device is legitimately
    // idempotent, so aborting would turn a harmless race into an error — but
    // the cascade below then runs under the OLD child-first ordering, which is
    // exactly the race the lock exists to close. It must be visible, not
    // silently assumed safe.
    sentry.captureMessage.mockClear();
    const { tx, statements } = captureTx(0);

    await expect(deleteDeviceCascade(tx, 'device-gone')).resolves.toEqual({ detachedTopologyAlerts: 0 });

    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(String(sentry.captureMessage.mock.calls[0]?.[0])).toContain('without holding');
    // Still idempotent: the cascade completed rather than throwing.
    expect(statements).toContain('__DELETE_DEVICES_ROW__');
  });

  it('stays quiet on the normal path where the row is locked', async () => {
    sentry.captureMessage.mockClear();
    const { tx } = captureTx(1);

    await deleteDeviceCascade(tx, 'device-1');

    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});


describe('deleteDeviceCascade topology alert history (#7269)', () => {
  it('detaches topology alerts before deleting device-owned alert children and returns the count', async () => {
    const { tx } = captureTx();
    const execute = tx.execute;
    const queries: { sql: string; params: unknown[] }[] = [];
    tx.execute = vi.fn(async (query: unknown) => {
      if (typeof query !== 'string') {
        const compiled = new PgDialect().sqlToQuery(query as SQL);
        queries.push(compiled);
        if (compiled.sql.startsWith('UPDATE alerts SET device_id = NULL')) return pgResult(2);
      }
      return execute(query);
    });

    await expect(deleteDeviceCascade(tx, 'device-1')).resolves.toEqual({ detachedTopologyAlerts: 2 });

    const detach = queries.findIndex(q => q.sql.startsWith('UPDATE alerts SET device_id = NULL'));
    expect(detach).toBeGreaterThan(queries.findIndex(q => q.sql.includes('FOR UPDATE')));
    expect(queries[detach]).toMatchObject({
      sql: "UPDATE alerts SET device_id = NULL WHERE owner_kind = 'topology_site' AND device_id = $1::uuid RETURNING id",
      params: ['device-1'],
    });
    // The generic alerts delete must also follow the detach, or the topology rows would go with the device.
    const alertsDelete = queries.findIndex(q => q.sql.startsWith('DELETE FROM "alerts" WHERE device_id ='));
    expect(alertsDelete).toBeGreaterThan(detach);
    for (const table of ['alert_notifications', 'alert_correlations', 'psa_ticket_mappings']) {
      const childDelete = queries.findIndex(q => q.sql.startsWith(`DELETE FROM ${table}`));
      expect(childDelete, table).toBeGreaterThan(detach);
      expect(queries[childDelete]?.sql, table).toContain("owner_kind = 'device'");
    }
    expect(queries.some(q => q.sql.startsWith('DELETE FROM alerts'))).toBe(false);
    expect(queries.some(q => q.sql.startsWith('DELETE FROM "alerts" WHERE device_id ='))).toBe(true);
  });

  it('detaches the device pointer on preserved PSA mappings before either device delete sweep', async () => {
    const { tx } = captureTx();
    const execute = tx.execute;
    const queries: { sql: string; params: unknown[] }[] = [];
    tx.execute = vi.fn(async (query: unknown) => {
      if (typeof query !== 'string') queries.push(new PgDialect().sqlToQuery(query as SQL));
      return execute(query);
    });
    await deleteDeviceCascade(tx, 'device-1');

    const detach = queries.findIndex(q => q.sql.startsWith('UPDATE psa_ticket_mappings SET device_id = NULL'));
    expect(detach).toBeGreaterThan(queries.findIndex(q => q.sql.includes('FOR UPDATE')));
    expect(queries[detach]?.sql).toContain("owner_kind = 'topology_site'");
    expect(queries[detach]?.sql).toContain('WHERE device_id =');
    expect(queries[detach]?.params).toContain('device-1');
    const deletes = queries.map((q, i) => /DELETE FROM "?psa_ticket_mappings/.test(q.sql) ? i : -1).filter(i => i >= 0);
    expect(deletes).toHaveLength(2);
    for (const index of deletes) expect(index).toBeGreaterThan(detach);
  });
});

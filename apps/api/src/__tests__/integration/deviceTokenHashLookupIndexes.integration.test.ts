/**
 * Device lookups by a presented token's hash are served by indexes.
 *
 * The agent certificate-renewal routes and every Breeze Helper route find the
 * device by hashing the presented bearer token and matching it against the
 * devices table, in system context, before any device is known
 * (services/deviceCredentialLookup.ts). Without an index on each hash column
 * that lookup walks the whole devices table on every request, including
 * requests that carry a token matching nothing.
 *
 * This suite asserts, on a real Postgres:
 *   1. each of the five partial indexes exists and is VALID (a failed
 *      CONCURRENTLY build leaves an INVALID index that `IF NOT EXISTS` would
 *      accept);
 *   2. the production query builders, planned as `breeze_app` in system scope,
 *      read devices through those indexes (one per arm of the `OR`, combined
 *      by a BitmapOr), both as a custom plan and as the generic plan a pooled
 *      prepared statement settles on.
 *
 * The EXPLAINs run through `explainAsBreezeApp`, i.e. with
 * `enable_seqscan = off`: a planner-capability check. A `Seq Scan on devices`
 * left in the plan means no index can serve one of the arms.
 */
import './setup';
import { getTestDb } from './setup';

import { beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import { sql } from 'drizzle-orm';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { explainAsBreezeApp } from './explainAsBreezeApp';
import {
  agentBearerDeviceLookup,
  helperBearerDeviceLookup,
} from '../../services/deviceCredentialLookup';

const AGENT_INDEXES = ['devices_agent_token_hash_idx', 'devices_previous_token_hash_idx'] as const;
const HELPER_INDEXES = [
  'devices_helper_token_hash_idx',
  'devices_previous_helper_token_hash_idx',
  'devices_pending_helper_token_hash_idx',
] as const;

const COLUMN_BY_INDEX: Record<string, string> = {
  devices_agent_token_hash_idx: 'agent_token_hash',
  devices_previous_token_hash_idx: 'previous_token_hash',
  devices_helper_token_hash_idx: 'helper_token_hash',
  devices_previous_helper_token_hash_idx: 'previous_helper_token_hash',
  devices_pending_helper_token_hash_idx: 'pending_helper_token_hash',
};

const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');
const unknownTokenHash = () => hashOf(`brz_${randomBytes(32).toString('hex')}`);

describe('device token-hash lookup indexes', () => {
  let orgId: string;

  // The shared harness TRUNCATEs core tenant tables before every test.
  beforeEach(async () => {
    const admin = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    orgId = org.id;
    const site = await createSite({ orgId });
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push((await createDevice({ orgId, siteId: site!.id })).id);
    // Every device holds current credentials; a quarter also hold a previous
    // or staged one, the way rotation leaves them.
    await admin.execute(sql`
      UPDATE devices
         SET agent_token_hash = encode(sha256(('a' || id::text)::bytea), 'hex'),
             helper_token_hash = encode(sha256(('h' || id::text)::bytea), 'hex'),
             previous_token_hash = CASE WHEN random() < 0.25
               THEN encode(sha256(('pa' || id::text)::bytea), 'hex') END,
             previous_helper_token_hash = CASE WHEN random() < 0.25
               THEN encode(sha256(('ph' || id::text)::bytea), 'hex') END,
             pending_helper_token_hash = CASE WHEN random() < 0.25
               THEN encode(sha256(('nh' || id::text)::bytea), 'hex') END
       WHERE org_id = ${orgId}`);
    await admin.execute(sql`ANALYZE devices`);
  });

  it.each([...AGENT_INDEXES, ...HELPER_INDEXES])('%s exists, is valid and is a partial btree on its column', async (name) => {
    const rows = await getTestDb().execute<{ indisvalid: boolean; indexdef: string }>(sql`
      SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.devices'::regclass
         AND c.relname = ${name}`);
    const row = Array.from(rows)[0];
    expect(row, `${name} is missing`).toBeDefined();
    expect(row!.indisvalid).toBe(true);
    const column = COLUMN_BY_INDEX[name]!;
    expect(row!.indexdef).toContain(`USING btree (${column})`);
    expect(row!.indexdef).toContain(`WHERE (${column} IS NOT NULL)`);
  });

  for (const forceGenericPlan of [false, true]) {
    const planKind = forceGenericPlan ? 'generic' : 'custom';

    it(`the agent bearer lookup reads devices through both agent hash indexes (${planKind} plan)`, async () => {
      const result = await explainAsBreezeApp({
        orgId,
        scope: 'system',
        forceGenericPlan,
        sql: agentBearerDeviceLookup(unknownTokenHash()),
      });
      for (const name of AGENT_INDEXES) expect(result.usesIndex(name), result.plan).toBe(true);
      expect(result.plan).not.toMatch(/Seq Scan on devices/);
    });

    it(`the helper bearer lookup reads devices through all three helper hash indexes (${planKind} plan)`, async () => {
      const result = await explainAsBreezeApp({
        orgId,
        scope: 'system',
        forceGenericPlan,
        sql: helperBearerDeviceLookup(unknownTokenHash()),
      });
      for (const name of HELPER_INDEXES) expect(result.usesIndex(name), result.plan).toBe(true);
      expect(result.plan).not.toMatch(/Seq Scan on devices/);
    });
  }

  it('the lookups still find the device by each of its hashes', async () => {
    const [row] = Array.from(await getTestDb().execute<{
      id: string; agent_token_hash: string; helper_token_hash: string;
    }>(sql`SELECT id, agent_token_hash, helper_token_hash FROM devices WHERE org_id = ${orgId} LIMIT 1`));
    const { withSystemDbAccessContext } = await import('../../db');
    const [agentHit] = await withSystemDbAccessContext(() => agentBearerDeviceLookup(row!.agent_token_hash));
    const [helperHit] = await withSystemDbAccessContext(() => helperBearerDeviceLookup(row!.helper_token_hash));
    const [miss] = await withSystemDbAccessContext(() => agentBearerDeviceLookup(unknownTokenHash()));
    expect(agentHit?.id).toBe(row!.id);
    expect(helperHit?.id).toBe(row!.id);
    expect(miss).toBeUndefined();
  });
});

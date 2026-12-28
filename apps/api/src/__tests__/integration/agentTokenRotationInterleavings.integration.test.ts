/**
 * Two token rotations of one device at once, against real Postgres + Redis,
 * through the real agent router and its request transaction.
 *
 * The two orders:
 *   1. both requests read the device row before either writes. A held row
 *      lock parks both at the staging write, so both have passed the read;
 *      once the lock is released one write lands and the other, re-checked
 *      against the committed row, matches nothing;
 *   2. one rotation commits before the other reads; the second is refused on
 *      its read.
 * In both, exactly one new credential set is staged, the confirm promotes it,
 * the new token authenticates and nothing is left staged.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentTokenRotationInterleavings.integration.test.ts
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import postgres from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createOrganization, createPartner, createSite } from './db-utils';
import { devices } from '../../db/schema';
import { agentRoutes } from '../../routes/agents/index';

const MOUNT = '/api/v1/agents';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

interface Seeded {
  id: string;
  agentId: string;
  agentToken: string;
}

let orgId: string;
let siteId: string;

beforeEach(async () => {
  const partner = await createPartner({ status: 'active' });
  const org = await createOrganization({ partnerId: partner.id, status: 'active' });
  const site = await createSite({ orgId: org.id });
  orgId = org.id;
  siteId = site.id;
});

async function seedAgent(): Promise<Seeded> {
  const suffix = randomUUID().slice(0, 8);
  const agentToken = `brz_rotation_agent_${suffix}`;
  const agentId = `rotation-${suffix}`;
  const [row] = await getTestDb().insert(devices).values({
    orgId,
    siteId,
    agentId,
    hostname: `rotation-${suffix}`,
    agentTokenHash: digest(agentToken),
    watchdogTokenHash: digest(`brz_rotation_watchdog_${suffix}`),
    helperTokenHash: digest(`brz_rotation_helper_${suffix}`),
    // Thirty days old: a rotation is due and the interval is long past.
    tokenIssuedAt: new Date(Date.now() - 30 * 24 * 3_600_000),
    status: 'online',
    osType: 'linux',
    osVersion: 'test',
    architecture: 'x64',
    agentVersion: '0.70.0',
  }).returning({ id: devices.id });
  return { id: row!.id, agentId, agentToken };
}

function buildAgentApp(): Hono {
  const app = new Hono();
  app.route(MOUNT, agentRoutes);
  return app;
}

function post(app: Hono, path: string, token: string): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  }));
}

async function credentialRow(id: string) {
  const [row] = await getTestDb().select({
    agentTokenHash: devices.agentTokenHash,
    pendingTokenHash: devices.pendingTokenHash,
    pendingTokenExpiresAt: devices.pendingTokenExpiresAt,
  }).from(devices).where(eq(devices.id, id));
  return row!;
}

/** Confirms the winner's set and checks the end state both orders share. */
async function expectOneSetPromoted(app: Hono, seeded: Seeded, winnerToken: string) {
  // Exactly one set is staged: the winner's.
  const staged = await credentialRow(seeded.id);
  expect(staged.agentTokenHash).toBe(digest(seeded.agentToken));
  expect(staged.pendingTokenHash).toBe(digest(winnerToken));

  const confirm = await post(app, `${MOUNT}/${seeded.agentId}/rotate-token/confirm`, winnerToken);
  expect(confirm.status, await confirm.clone().text()).toBe(200);
  expect(await confirm.json()).toMatchObject({ confirmed: true, confirmedAt: expect.any(String) });

  const promoted = await credentialRow(seeded.id);
  expect(promoted).toEqual({ agentTokenHash: digest(winnerToken), pendingTokenHash: null, pendingTokenExpiresAt: null });

  // The new token authenticates as the current credential.
  const again = await post(app, `${MOUNT}/${seeded.agentId}/rotate-token/confirm`, winnerToken);
  expect(again.status, await again.clone().text()).toBe(200);
  expect(await again.json()).toEqual({ confirmed: true, alreadyCurrent: true });
}

describe('two rotations of one device at once', () => {
  let holder: ReturnType<typeof postgres> | null = null;

  afterEach(async () => {
    await holder?.end({ timeout: 5 });
    holder = null;
  });

  it('both read before either writes: one stages, the other gets the retryable conflict', async () => {
    const seeded = await seedAgent();
    const app = buildAgentApp();

    // A competing session holds the device row, so both staging writes wait
    // on it after their reads.
    holder = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
    const conn = await holder.reserve();
    await conn`BEGIN`;
    await conn`SELECT id FROM devices WHERE id = ${seeded.id} FOR UPDATE`;
    const [holderRow] = await conn<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const holderPid = holderRow!.pid;

    const first = post(app, `${MOUNT}/${seeded.agentId}/rotate-token`, seeded.agentToken);
    const second = post(app, `${MOUNT}/${seeded.agentId}/rotate-token`, seeded.agentToken);

    // Both requests are parked at the staging write, which they reach only
    // after the read that applies the interval. The first waits on the held
    // row; the second queues behind the first for the same row, so it is
    // blocked by the first waiter rather than by the holder.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const rows = await getTestDb().execute<{ waiting: number; onHolder: number }>(sql`
        SELECT count(*)::int AS waiting,
               count(*) FILTER (WHERE ${holderPid}::int = ANY(pg_catalog.pg_blocking_pids(pid)))::int AS "onHolder"
        FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND cardinality(pg_catalog.pg_blocking_pids(pid)) > 0
          AND query ILIKE 'update "devices"%pending_token_hash%'`);
      const { waiting = 0, onHolder = 0 } = rows[0] ?? {};
      if (waiting >= 2 && onHolder >= 1) break;
      if (Date.now() > deadline) throw new Error(`staging writes waiting: ${waiting}, on the held row: ${onHolder}`);
      await new Promise((r) => setTimeout(r, 20));
    }

    await conn`COMMIT`;
    conn.release();

    const responses = await Promise.all([first, second]);
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<Record<string, unknown>>));
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses, JSON.stringify(bodies)).toEqual([200, 409]);

    const winner = bodies[responses.findIndex((r) => r.status === 200)]!;
    const loser = bodies[responses.findIndex((r) => r.status === 409)]!;
    expect(loser).toEqual({
      error: 'Token rotation conflict; re-authenticate with the current token',
      code: 'rotation_stale_current',
    });
    expect(typeof winner.authToken).toBe('string');

    await expectOneSetPromoted(app, seeded, winner.authToken as string);
  }, 60_000);

  it('one commits before the other reads: the second is refused for the interval', async () => {
    const seeded = await seedAgent();
    const app = buildAgentApp();

    const first = await post(app, `${MOUNT}/${seeded.agentId}/rotate-token`, seeded.agentToken);
    expect(first.status, await first.clone().text()).toBe(200);
    const winner = (await first.json()) as { authToken: string };

    const second = await post(app, `${MOUNT}/${seeded.agentId}/rotate-token`, seeded.agentToken);
    expect(second.status, await second.clone().text()).toBe(429);
    const retryAfter = Number(second.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(300);
    expect(await second.json()).toEqual({ error: 'Token rotated too recently; retry later', retryAfterSeconds: retryAfter });

    await expectOneSetPromoted(app, seeded, winner.authToken);
  }, 60_000);
});

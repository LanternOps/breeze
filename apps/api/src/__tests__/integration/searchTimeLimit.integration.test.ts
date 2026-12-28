/**
 * GET /search: the optional reads (serial numbers and addresses, flows) have a
 * time limit of their own. A real lock makes them wait past it, so the failure
 * is Postgres's on the request's own transaction.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchTimeLimit.integration.test.ts
 */
import './setup';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { db } from '../../db';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { deviceHardware, flows } from '../../db/schema';
import { createDevice, createIntegrationTestClient, type IntegrationTestClient } from './db-utils';

const DEFINITION = { schemaVersion: 1, name: 'Seeded', trigger: { kind: 'manual' }, steps: [] };

/** The statement limit of the request before and after the search, read on its own transaction. */
let limits: string[] = [];
async function readLimit() {
  const [row] = (await db.execute(sql`SELECT current_setting('statement_timeout') AS v`)) as unknown as Array<{ v: string }>;
  limits.push(row!.v);
}

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.use('*', async (_c, next) => {
    await readLimit();
    await next();
    await readLimit();
  });
  app.route('/search', searchRoutes);
  return app;
}

type Body = { results: Array<{ type: string; title: string; orgName?: string | null }>; incomplete?: string[] };

/** Runs one search while another connection holds the tables, so that reading them waits. */
async function searchWhileLocked(client: IntegrationTestClient, tables: string[], query: string): Promise<Body> {
  return getTestDb().transaction(async (tx) => {
    for (const table of tables) await tx.execute(sql.raw(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`));
    const res = await client.get(`/search?${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as Body;
  });
}

async function seeded(): Promise<IntegrationTestClient> {
  const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
  const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
  await createDevice({ ...at, hostname: 'reception' });
  const { id } = await createDevice({ ...at, hostname: 'pc-7' });
  await getTestDb().insert(deviceHardware).values({ deviceId: id, orgId: at.orgId, serialNumber: 'RECEPTION-1' });
  await getTestDb().insert(flows).values({ orgId: at.orgId, slug: 'reception', name: 'Reception flow', definition: DEFINITION, effectiveTier: 1 });
  limits = [];
  return client;
}

const QUERY = 'q=reception&deviceFields=identifiers&include=flows';

describe('GET /search: an optional read that runs into its time limit', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('returns everything, says nothing is missing and puts the statement limit back when all is read', async () => {
    const client = await seeded();
    const res = await client.get(`/search?${QUERY}`);
    const body = (await res.json()) as Body;
    expect(body.results.map((r) => r.title)).toEqual(['reception', 'pc-7', 'Reception flow']);
    expect(body).not.toHaveProperty('incomplete');
    expect(limits[0]).toBe(limits[1]);
  });

  it.each([
    ['identifiers', ['device_hardware'], ['identifiers'], ['reception', 'Reception flow']],
    ['flows', ['flows'], ['flows'], ['reception', 'pc-7']],
    ['both', ['device_hardware', 'flows'], ['identifiers', 'flows'], ['reception']],
  ])('returns the rest and says what is missing (%s)', async (_name, tables, incomplete, titles) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await seeded();
    const body = await searchWhileLocked(client, tables, QUERY);
    expect(body.results.map((r) => r.title)).toEqual(titles);
    expect(body.incomplete).toEqual(incomplete);
    // Read after the cancelled statement, on the same transaction.
    expect(body.results[0]!.orgName).toBe(client.env.organization.name);
    expect(limits).toHaveLength(2);
    expect(limits[0]).toBe(limits[1]);
    // The next request finds everything again.
    const next = (await (await client.get(`/search?${QUERY}`)).json()) as Body;
    expect(next.results).toHaveLength(3);
  });
});

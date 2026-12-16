/**
 * #14247: the connection-budget read against a real Postgres, on a side client
 * (max 1, its own application_name) — never the request pool.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { readConnectionBudget, type SideClientRunner } from '../../db/connectionBudget';

describe('connection budget read (real Postgres)', () => {
  it('returns a positive max_connections, an integer backend count and a finite ratio', async () => {
    const url = process.env.DATABASE_URL_APP ?? process.env.DATABASE_URL;
    expect(url).toBeTruthy();
    const run: SideClientRunner = async (fn) => {
      const sql = postgres(url!, {
        max: 1,
        connection: { application_name: 'breeze-pool-health-probe' },
      });
      try {
        return await fn(sql);
      } finally {
        await sql.end({ timeout: 5 });
      }
    };

    const reading = await readConnectionBudget(run);

    expect(reading.maxConnections).toBeGreaterThan(0);
    expect(Number.isInteger(reading.backends)).toBe(true);
    expect(reading.backends).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(reading.ratio)).toBe(true);
    expect(reading.ratio).toBe(reading.backends / reading.maxConnections);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static check of 2027-02-15-100000-device-token-hash-indexes.sql.
 *
 * An interrupted CREATE INDEX CONCURRENTLY leaves an INVALID index that
 * `IF NOT EXISTS` accepts. Before each build the file drops that index when,
 * and only when, it exists and is not valid, under a bounded lock wait, so a
 * re-run rebuilds it instead of failing on every boot. Same shape as
 * 2027-02-15-100800-discovered-assets-linked-device-idx.sql. The behaviour
 * against Postgres is covered by replaying the file with an INVALID index in
 * place; this pins the statement order.
 */
const MIGRATION = '2027-02-15-100000-device-token-hash-indexes.sql';
const source = readFileSync(join(__dirname, '../../migrations', MIGRATION), 'utf8');
const withoutComments = source.replace(/--[^\n]*/g, '');

const INDEXES = [
  'devices_agent_token_hash_idx',
  'devices_previous_token_hash_idx',
  'devices_helper_token_hash_idx',
  'devices_previous_helper_token_hash_idx',
  'devices_pending_helper_token_hash_idx',
] as const;

/** Top-level statements, keeping each `DO $$ … $$;` block whole. */
function statements(sql: string): string[] {
  const out: string[] = [];
  let rest = sql;
  while (rest.trim()) {
    rest = rest.replace(/^\s+/, '');
    const end = rest.startsWith('DO $$') ? rest.indexOf('$$;', 5) + 3 : rest.indexOf(';') + 1;
    if (end <= 0) { out.push(rest); break; }
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return out;
}

const parsed = statements(withoutComments);

describe(MIGRATION, () => {
  it('runs outside a transaction so each concurrent build is its own statement', () => {
    expect(source.split('\n')[0]).toBe('-- @no-transaction');
  });

  it.each(INDEXES)('drops an INVALID %s, and only an invalid one, right before building it', (name) => {
    const build = parsed.findIndex((s) => new RegExp(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name}\\b`).test(s));
    expect(build).toBeGreaterThan(0);
    const drop = parsed[build - 1]!;
    expect(drop.startsWith('DO $$')).toBe(true);
    expect(drop).toMatch(new RegExp(`c\\.relname = '${name}'`));
    expect(drop).toMatch(/i\.indrelid = 'public\.devices'::regclass/);
    expect(drop).toMatch(/AND NOT i\.indisvalid/);
    expect(drop).toMatch(/set_config\('lock_timeout', '5s', true\)/);
    expect(drop).toMatch(new RegExp(`DROP INDEX public\\.${name};`));
    expect(drop.indexOf("set_config('lock_timeout'")).toBeLessThan(drop.indexOf('DROP INDEX'));
  });

  it('still fails loudly when an index ends INVALID after its build', () => {
    const last = parsed[parsed.length - 1]!;
    expect(last).toMatch(/AND NOT i\.indisvalid/);
    expect(last).toMatch(/RAISE EXCEPTION/);
    for (const name of INDEXES) expect(last).toContain(`'${name}'`);
  });
});

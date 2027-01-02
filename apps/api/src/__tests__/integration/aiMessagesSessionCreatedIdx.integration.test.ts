/** #13042: the migration that puts ai_messages_session_created_idx in the place of the index on the session alone. */
import './setup';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { splitSqlStatements } from '../../db/autoMigrate';
import { createMigratedScratchDatabase, type ScratchDatabase } from './policyPredicateScratchDatabase';

const NEW = 'ai_messages_session_created_idx';
const OLD = 'ai_messages_session_id_idx';
const statements = splitSqlStatements(readFileSync(path.join(__dirname, '../../../migrations/2027-03-05-176000-ai-messages-session-created-idx.sql'), 'utf8'));

let scratch: ScratchDatabase;
let owner: Sql;
const migrate = async () => {
  for (const statement of statements) await owner.unsafe(statement);
};
/** The two indexes that exist, and whether each is valid. */
const indexes = async () => Object.fromEntries((await owner<{ name: string; valid: boolean }[]>`
  SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname IN (${NEW}, ${OLD})`).map((r) => [r.name, r.valid]));

beforeAll(async () => {
  scratch = await createMigratedScratchDatabase('breeze_test_ai_msg_idx');
  owner = scratch.owner;
}, 600_000);
afterAll(async () => { await scratch?.drop(); }, 60_000);

describe('the ai_messages index migration', () => {
  beforeEach(async () => {
    await owner.unsafe(`DROP INDEX IF EXISTS ${NEW}`);
    await owner.unsafe(`CREATE INDEX IF NOT EXISTS ${OLD} ON ai_messages (session_id)`);
  });

  it('replaces the old index, and applies again without a change', async () => {
    expect(await indexes()).toEqual({ [OLD]: true });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
  });

  it('keeps the old index when the build is interrupted, and the next run finishes', async () => {
    // A reader older than the build holds up its last step.
    const reader = await owner.reserve();
    const builder = await owner.reserve();
    try {
      await reader`BEGIN ISOLATION LEVEL REPEATABLE READ`;
      await reader`SELECT 1 FROM ai_messages LIMIT 1`;
      await builder`SET statement_timeout = '1s'`;
      await expect(builder.unsafe(statements.find((s) => s.includes('CREATE INDEX CONCURRENTLY'))!)).rejects.toMatchObject({ code: '57014' });
    } finally {
      await reader`ROLLBACK`;
      await builder`RESET statement_timeout`;
      reader.release();
      builder.release();
    }
    expect(await indexes()).toEqual({ [OLD]: true, [NEW]: false });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
  });
});

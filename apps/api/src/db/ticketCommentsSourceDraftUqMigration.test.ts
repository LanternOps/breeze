/**
 * #4176 W01 (#12384) — guards the ticket_comments_source_draft_uq migration.
 * The unique index is built CONCURRENTLY in its own `-- @no-transaction` file
 * so the build does not block writes to ticket_comments. The live shape
 * (validity, uniqueness, partial predicate, re-run, INVALID guard) is proved
 * against real Postgres in
 * `__tests__/integration/ticketDraftOutcomes.integration.test.ts`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');
const COLUMNS = '2027-02-05-100000-ticket-draft-outcomes.sql';
const MIGRATION = '2027-02-05-100100-ticket-comments-source-draft-uq.sql';
const INDEX = 'ticket_comments_source_draft_uq';
// The newest migration on this branch's base. (origin/main has since gained
// 2027-02-03-110000-*; this file still sorts after it, and the pre-push
// naming hook re-checks against origin/main.)
const NEWEST_ON_BASE = '2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql';

function listMigrationFilenames(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((filename) => /^\d{4}-.*\.sql$/.test(filename))
    .sort((a, b) => a.localeCompare(b));
}

function readStatements(file: string): string {
  // Strip `--` comments: the files' prose mentions words like UPDATE.
  return readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
}

describe('ticket_comments_source_draft_uq migration (#4176 W01)', () => {
  it('is present and sorts after the column migration and the newest migration on its base', () => {
    const files = listMigrationFilenames();
    expect(files).toContain(MIGRATION);
    // Assert the anchors exist so a rename cannot make indexOf return -1 and
    // pass the ordering check vacuously.
    expect(files).toContain(COLUMNS);
    expect(files).toContain(NEWEST_ON_BASE);
    expect(files.indexOf(MIGRATION)).toBeGreaterThan(files.indexOf(COLUMNS));
    expect(files.indexOf(MIGRATION)).toBeGreaterThan(files.indexOf(NEWEST_ON_BASE));
  });

  it('is a @no-transaction file — CREATE INDEX CONCURRENTLY cannot run in a transaction block', () => {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), 'utf8');
    expect(sql.split('\n')[0]).toMatch(/^\s*--\s*@no-transaction\b/);
  });

  it('contains the index only — no DML, no scope elevation, no inner BEGIN/COMMIT', () => {
    const statements = readStatements(MIGRATION);
    expect(statements).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(statements).not.toMatch(/\bset_config\s*\(/i);
    expect(statements).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it('builds the partial unique index concurrently and idempotently', () => {
    const statements = readStatements(MIGRATION).replace(/\s+/g, ' ');
    expect(statements).toContain(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON public.ticket_comments (source_draft_id) WHERE source_draft_id IS NOT NULL;`,
    );
  });

  it('fails loudly on an INVALID index left by an interrupted CONCURRENTLY build', () => {
    const statements = readStatements(MIGRATION);
    expect(statements).toMatch(/NOT i\.indisvalid/);
    expect(statements).toMatch(/'public\.ticket_comments'::regclass/);
    expect(statements).toMatch(new RegExp(`c\\.relname = '${INDEX}'`));
    expect(statements).toMatch(/RAISE EXCEPTION/);
  });

  it('the column migration no longer builds the index inside its transaction', () => {
    const statements = readStatements(COLUMNS);
    expect(statements).not.toMatch(new RegExp(`\\b${INDEX}\\b`));
    expect(statements).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX[^;]*\bON\s+(public\.)?ticket_comments\b/i);
  });
});

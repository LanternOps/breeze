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
const FK_VALIDATE = '2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql';
const FK = 'ticket_comments_source_draft_fk';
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

  it('contains no DML, no scope elevation and no inner BEGIN/COMMIT', () => {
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

describe('ticket_comments_source_draft_fk: added NOT VALID, validated in its own file (#4176 W01)', () => {
  it('the column migration adds the FK NOT VALID, only when it is missing, and never drops it', () => {
    const statements = readStatements(COLUMNS).replace(/\s+/g, ' ');
    // A DROP + ADD would turn an already validated FK back into a NOT VALID
    // one on every re-run.
    expect(statements).not.toMatch(new RegExp(`DROP CONSTRAINT (IF EXISTS )?${FK}\\b`, 'i'));
    expect(statements).toMatch(
      new RegExp(
        `IF NOT EXISTS \\( SELECT 1 FROM pg_constraint WHERE conname = '${FK}' AND conrelid = 'public\\.ticket_comments'::regclass \\) THEN ` +
          `ALTER TABLE public\\.ticket_comments ADD CONSTRAINT ${FK} FOREIGN KEY \\(source_draft_id\\) ` +
          `REFERENCES public\\.ticket_drafts \\(id\\) ON DELETE SET NULL NOT VALID; END IF;`,
      ),
    );
  });

  it('a later transactional file validates it, and does nothing else', () => {
    const files = listMigrationFilenames();
    expect(files).toContain(FK_VALIDATE);
    expect(files.indexOf(FK_VALIDATE)).toBeGreaterThan(files.indexOf(COLUMNS));
    expect(files.indexOf(FK_VALIDATE)).toBeGreaterThan(files.indexOf(MIGRATION));

    const raw = readFileSync(path.join(MIGRATIONS_DIR, FK_VALIDATE), 'utf8');
    // Transactional on purpose: replayMigration (integration) re-applies this
    // file after replaying the column migration, and refuses @no-transaction files.
    expect(raw).not.toMatch(/^\s*--\s*@no-transaction\b/m);
    const statements = readStatements(FK_VALIDATE).replace(/\s+/g, ' ').trim();
    expect(statements).toBe(
      `SELECT set_config('breeze.scope', 'system', true); ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ${FK};`,
    );
  });
});

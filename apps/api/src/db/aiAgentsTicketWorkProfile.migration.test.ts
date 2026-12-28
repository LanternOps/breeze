// AI-run helpdesk loop W04 (#4176, sub-issue #12387): the newest migration
// redefining ai_agent_runs_profile_chk, so the live CHECK == shared-enum
// contract for the profile lives here now (the troubleshoot suite freezes the
// list it shipped). It also guards the per-purpose AI note files: the column
// and its CHECK (NOT VALID), the unique index built CONCURRENTLY, and the
// CHECK's validation in its own file.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { AI_AGENT_RUN_PROFILES, AI_NOTE_PURPOSES } from '@breeze/shared';

const FILE = '2027-02-10-100400-ticket-work-profile.sql';
const INDEX_FILE = '2027-02-10-100410-ticket-comments-ai-note-purpose-uq.sql';
const VALIDATE_FILE = '2027-02-10-100420-ticket-comments-ai-note-purpose-validate.sql';
const NEWEST_ON_BASE = '2027-02-08-100320-ticket-link-provenance-validate.sql';
const DIR = new URL('../../migrations/', import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), 'utf8');
const code = (f: string) => read(f).split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
const SQL = read(FILE);
const listed = (re: RegExp, text = SQL) => (re.exec(text)?.[1] ?? '').split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
const files = () => readdirSync(DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort((a, b) => a.localeCompare(b));

describe(`${FILE}`, () => {
  it('sorts after the newest migration on its base, and the three files run in order', () => {
    const all = files();
    expect(all).toContain(NEWEST_ON_BASE);
    for (const f of [FILE, INDEX_FILE, VALIDATE_FILE]) expect(all).toContain(f);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf(NEWEST_ON_BASE));
    expect(all.indexOf(INDEX_FILE)).toBeGreaterThan(all.indexOf(FILE));
    expect(all.indexOf(VALIDATE_FILE)).toBeGreaterThan(all.indexOf(INDEX_FILE));
  });

  it('ai_agent_runs_profile_chk lists exactly AI_AGENT_RUN_PROFILES, in order (incl. ticket_work)', () => {
    expect(listed(/ai_agent_runs_profile_chk\s+CHECK \(profile IN \(([^)]*)\)\)/)).toEqual([...AI_AGENT_RUN_PROFILES]);
    expect(AI_AGENT_RUN_PROFILES).toContain('ticket_work');
  });

  it('is the newest migration that redefines ai_agent_runs_profile_chk', () => {
    const redefining = files().filter((f) => /ADD CONSTRAINT ai_agent_runs_profile_chk/.test(read(f)));
    expect(redefining.at(-1)).toBe(FILE);
  });

  it('drops the profile CHECK before re-adding it (idempotent)', () => {
    expect(SQL).toContain('ALTER TABLE ai_agent_runs DROP CONSTRAINT IF EXISTS ai_agent_runs_profile_chk;');
    expect(SQL.indexOf('DROP CONSTRAINT IF EXISTS ai_agent_runs_profile_chk'))
      .toBeLessThan(SQL.indexOf('ADD CONSTRAINT ai_agent_runs_profile_chk'));
  });

  it('adds ai_note_purpose with a NOT VALID CHECK over AI_NOTE_PURPOSES, on AI-origin rows only', () => {
    const c = code(FILE).replace(/\s+/g, ' ');
    expect(c).toContain('ALTER TABLE public.ticket_comments ADD COLUMN IF NOT EXISTS ai_note_purpose text;');
    // The W04 definition: every purpose but W07's 'reply', which
    // 2027-02-11-100700-ticket-reply-review-send.sql adds (see
    // ticketReplyReviewSend.migration.test.ts).
    expect(listed(/ai_note_purpose IN \(([^)]*)\)/, c)).toEqual(AI_NOTE_PURPOSES.filter((p) => p !== 'reply'));
    expect(c).toMatch(/CHECK \(ai_note_purpose IS NULL OR \(ai_note_purpose IN \([^)]*\) AND origin_principal_kind = 'ai_agent'\)\) NOT VALID/);
    // Guarded add: a re-run never re-adds (or un-validates) the constraint.
    expect(c).toMatch(/IF NOT EXISTS \( SELECT 1 FROM pg_constraint WHERE conname = 'ticket_comments_ai_note_purpose_chk'/);
  });

  it('builds no index on ticket_comments inside its transaction', () => {
    expect(code(FILE)).not.toMatch(/CREATE (UNIQUE )?INDEX/i);
    expect(code(FILE)).not.toMatch(/DROP INDEX/i);
  });

  it('is DDL only: no DML, no inner transaction', () => {
    const c = code(FILE);
    expect(c).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(c).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });
});

describe(`${INDEX_FILE}`, () => {
  const c = code(INDEX_FILE);
  const flat = c.replace(/\s+/g, ' ');

  it('is a @no-transaction file', () => {
    expect(read(INDEX_FILE).split('\n')[0]).toMatch(/^\s*--\s*@no-transaction\b/);
  });

  it('builds the per-purpose index CONCURRENTLY, keyed on COALESCE(ai_note_purpose, \'triage\')', () => {
    expect(flat).toContain(
      "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_one_ai_note_per_run_purpose_uq ON public.ticket_comments (agent_run_id, (COALESCE(ai_note_purpose, 'triage'))) WHERE agent_run_id IS NOT NULL AND origin_principal_kind = 'ai_agent';",
    );
  });

  it('fails loudly on an INVALID build before it drops the old index', () => {
    expect(c).toMatch(/NOT i\.indisvalid/);
    expect(c).toMatch(/c\.relname = 'ticket_comments_one_ai_note_per_run_purpose_uq'/);
    expect(c).toMatch(/RAISE EXCEPTION/);
    const create = flat.indexOf('CREATE UNIQUE INDEX CONCURRENTLY');
    const guard = flat.indexOf('NOT i.indisvalid');
    const drop = flat.indexOf('DROP INDEX CONCURRENTLY IF EXISTS public.ticket_comments_one_ai_note_per_run_uq;');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(create);
    expect(drop).toBeGreaterThan(guard);
  });

  it('contains no DML, no scope elevation and no inner BEGIN/COMMIT', () => {
    expect(c).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(c).not.toMatch(/\bset_config\s*\(/i);
    expect(c).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });
});

describe(`${VALIDATE_FILE}`, () => {
  it('validates the CHECK, transactionally, and nothing else', () => {
    expect(read(VALIDATE_FILE).split('\n')[0]).not.toMatch(/@no-transaction/);
    const c = code(VALIDATE_FILE);
    expect(c).toContain('ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_ai_note_purpose_chk;');
    expect(c).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
  });
});

// AI-run helpdesk loop W07 (#4176, sub-issue #12390): the reviewed-reply
// migration files. The newest definition of ticket_comments_ai_note_purpose_chk
// lives here now: it must list exactly AI_NOTE_PURPOSES (incl. 'reply').
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { AI_NOTE_PURPOSES } from '@breeze/shared';

const FILE = '2027-02-11-100700-ticket-reply-review-send.sql';
const INDEX_FILE = '2027-02-11-100710-ticket-email-inbound-ticket-idx.sql';
const VALIDATE_FILE = '2027-02-11-100720-ticket-comments-ai-note-purpose-reply-validate.sql';
const DIR = new URL('../../migrations/', import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), 'utf8');
const code = (f: string) => read(f).split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
const flat = (f: string) => code(f).replace(/\s+/g, ' ');
const listed = (re: RegExp, text: string) => (re.exec(text)?.[1] ?? '').split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
const files = () => readdirSync(DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort((a, b) => a.localeCompare(b));

describe(FILE, () => {
  const c = flat(FILE);

  it('the three files run in order', () => {
    const all = files();
    for (const f of [FILE, INDEX_FILE, VALIDATE_FILE]) expect(all).toContain(f);
    expect(all.indexOf(INDEX_FILE)).toBeGreaterThan(all.indexOf(FILE));
    expect(all.indexOf(VALIDATE_FILE)).toBeGreaterThan(all.indexOf(INDEX_FILE));
  });

  it('adds the two nullable columns idempotently', () => {
    expect(c).toContain('ALTER TABLE public.ticket_email_inbound ADD COLUMN IF NOT EXISTS loop_headers jsonb;');
    expect(c).toContain('ALTER TABLE public.ticket_drafts ADD COLUMN IF NOT EXISTS edited_body text;');
  });

  it('re-adds the purpose CHECK NOT VALID with exactly AI_NOTE_PURPOSES, on AI-origin rows only', () => {
    expect(AI_NOTE_PURPOSES).toContain('reply');
    expect(listed(/ai_note_purpose IN \(([^)]*)\)/, c)).toEqual([...AI_NOTE_PURPOSES]);
    expect(c).toMatch(/CHECK \(ai_note_purpose IS NULL OR \(ai_note_purpose IN \([^)]*\) AND origin_principal_kind = 'ai_agent'\)\) NOT VALID/);
  });

  it('replaces the CHECK only while its definition lacks reply (a re-run never un-validates it)', () => {
    expect(c).toMatch(/IF NOT EXISTS \( SELECT 1 FROM pg_constraint WHERE conname = 'ticket_comments_ai_note_purpose_chk' AND conrelid = 'public.ticket_comments'::regclass AND pg_get_constraintdef\(oid\) LIKE '%''reply''%' \) THEN/);
    expect(c.indexOf('DROP CONSTRAINT IF EXISTS ticket_comments_ai_note_purpose_chk')).toBeLessThan(c.indexOf('ADD CONSTRAINT ticket_comments_ai_note_purpose_chk'));
  });

  it('is the newest migration that redefines ticket_comments_ai_note_purpose_chk', () => {
    const redefining = files().filter((f) => /ADD CONSTRAINT ticket_comments_ai_note_purpose_chk/.test(read(f)));
    expect(redefining.at(-1)).toBe(FILE);
  });

  it('is DDL only: no DML, no index, no inner transaction', () => {
    const raw = code(FILE);
    expect(raw).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(raw).not.toMatch(/CREATE (UNIQUE )?INDEX|DROP INDEX/i);
    expect(raw).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    expect(raw).toContain("SELECT set_config('breeze.scope', 'system', true);");
  });
});

describe(INDEX_FILE, () => {
  const c = flat(INDEX_FILE);

  it('is a @no-transaction file that builds the index CONCURRENTLY with an INVALID guard', () => {
    expect(read(INDEX_FILE).split('\n')[0]).toMatch(/^\s*--\s*@no-transaction\b/);
    expect(c).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS ticket_email_inbound_ticket_created_idx ON public.ticket_email_inbound (ticket_id, created_at) WHERE ticket_id IS NOT NULL;');
    expect(c).toMatch(/NOT i\.indisvalid/);
    expect(c).toMatch(/RAISE EXCEPTION/);
    expect(c.indexOf('NOT i.indisvalid')).toBeGreaterThan(c.indexOf('CREATE INDEX CONCURRENTLY'));
  });

  it('contains no DML, no scope elevation and no inner BEGIN/COMMIT', () => {
    const raw = code(INDEX_FILE);
    expect(raw).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(raw).not.toMatch(/\bset_config\s*\(/i);
    expect(raw).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });
});

describe(VALIDATE_FILE, () => {
  it('validates the CHECK, transactionally, and nothing else', () => {
    expect(read(VALIDATE_FILE).split('\n')[0]).not.toMatch(/@no-transaction/);
    const c = code(VALIDATE_FILE);
    expect(c).toContain('ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ticket_comments_ai_note_purpose_chk;');
    expect(c).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
  });
});

const SENDER_FILE = '2027-02-11-100730-ticket-email-inbound-sender-verified.sql';

describe(SENDER_FILE, () => {
  it('runs after the validate file', () => {
    const all = files();
    expect(all).toContain(SENDER_FILE);
    expect(all.indexOf(SENDER_FILE)).toBeGreaterThan(all.indexOf(VALIDATE_FILE));
  });

  it('adds sender_verified nullable, with no default and no backfill (NULL = unknown, an AI reply holds)', () => {
    const raw = code(SENDER_FILE);
    expect(flat(SENDER_FILE)).toContain('ALTER TABLE public.ticket_email_inbound ADD COLUMN IF NOT EXISTS sender_verified boolean;');
    expect(raw).not.toMatch(/sender_verified boolean (NOT NULL|DEFAULT)/i);
    expect(raw).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(raw).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    expect(raw).toContain("SELECT set_config('breeze.scope', 'system', true);");
  });
});

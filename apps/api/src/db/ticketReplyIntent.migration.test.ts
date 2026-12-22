// AI-run helpdesk loop W06 (#4176, W00 C8): static contract of the reply
// intent backstop migrations. The behaviour is pinned on real Postgres by
// src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts; this
// file pins the shape a later edit must not lose (no FK, the built-in sha256,
// the human-decider set, the reaper deadline, and the narrowed-never-absent
// order of the constraint swap).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { TICKET_REPLY_HUMAN_DECIDED_VIA, TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';

const DIR = new URL('../../migrations/', import.meta.url);
const MAIN = '2027-02-09-100600-ticket-reply-intent.sql';
const INDEX = '2027-02-09-100610-ticket-comments-reply-intent-uq.sql';
const VALIDATE = '2027-02-09-100620-ticket-reply-intent-validate.sql';
const statements = (file: string) =>
  readFileSync(new URL(file, DIR), 'utf8').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
const raw = (file: string) => readFileSync(new URL(file, DIR), 'utf8');

const NEEDS_INTENT = 'ticket_comments_agent_public_needs_reply_intent_chk';
const SHAPE = 'ticket_comments_reply_intent_shape_chk';
const OLD = 'ticket_comments_agent_note_private_chk';

describe(`${MAIN} (+ ${INDEX}, ${VALIDATE})`, () => {
  const main = statements(MAIN);
  const index = statements(INDEX);
  const validate = statements(VALIDATE);

  it('adds the narrowed CHECK and the reverse shape CHECK, each only when missing', () => {
    expect(main).toMatch(new RegExp(`${NEEDS_INTENT}[\\s\\S]*CHECK \\(origin_principal_kind\\s*<>\\s*'ai_agent'\\s*OR\\s*is_public\\s*=\\s*false\\s*OR\\s*reply_intent_id\\s+IS\\s+NOT\\s+NULL\\)`));
    expect(main).toMatch(new RegExp(`${SHAPE}[\\s\\S]*CHECK \\(reply_intent_id\\s+IS\\s+NULL\\s+OR\\s*\\(origin_principal_kind\\s*=\\s*'ai_agent'\\s+AND\\s+is_public\\s*=\\s*true\\)\\)`));
    for (const name of [NEEDS_INTENT, SHAPE]) {
      expect(main).toMatch(new RegExp(`IF NOT EXISTS \\(SELECT 1 FROM pg_constraint\\s+WHERE conname = '${name}'`));
    }
  });

  it('the old CHECK is dropped only after both new ones are validated (narrowed, never absent)', () => {
    expect(main).not.toContain(OLD);
    expect(index).not.toContain(OLD);
    const vNeeds = validate.indexOf(`VALIDATE CONSTRAINT ${NEEDS_INTENT}`);
    const vShape = validate.indexOf(`VALIDATE CONSTRAINT ${SHAPE}`);
    const drop = validate.indexOf(`DROP CONSTRAINT IF EXISTS ${OLD}`);
    expect(vNeeds).toBeGreaterThan(-1);
    expect(vShape).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(Math.max(vNeeds, vShape));
  });

  it('reply_intent_id carries no foreign key (erasure/merge contract)', () => {
    for (const sql of [main, index, validate]) {
      expect(sql).not.toMatch(/REFERENCES/i);
      expect(sql).not.toMatch(/FOREIGN\s+KEY/i);
    }
  });

  it('the unique index is built CONCURRENTLY in a no-transaction file with an INVALID guard', () => {
    expect(raw(INDEX).split('\n')[0]).toBe('-- @no-transaction');
    expect(index).toMatch(/CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_reply_intent_uq\s+ON public\.ticket_comments \(reply_intent_id\)\s+WHERE reply_intent_id IS NOT NULL;/);
    expect(index).toMatch(/NOT i\.indisvalid[\s\S]*RAISE EXCEPTION/);
    expect(main).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX/i);
  });

  it('hashes with built-in sha256 over convert_to UTF8, never pgcrypto digest()', () => {
    expect(main).toContain("encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex')");
    expect(main).not.toMatch(/\bdigest\s*\(/);
  });

  it('accepts only the shared human deciders, the shared carrier name and the reaper deadline', () => {
    const list = TICKET_REPLY_HUMAN_DECIDED_VIA.map((v) => `'${v}'`).join(', ');
    expect(main).toContain(`i.decided_via NOT IN (${list})`);
    expect(main).toContain('i.decided_by_user_id IS NULL');
    expect(main).toContain("i.status NOT IN ('approved', 'executing')");
    expect(main).toContain(`IS DISTINCT FROM '${TICKET_REPLY_INTENT_ACTION}'`);
    expect(main).toContain('COALESCE(i.release_by, i.expires_at) <= clock_timestamp()');
  });

  it('every refusal names the guard as its constraint, with SQLSTATE 23514', () => {
    const raises = main.match(/RAISE EXCEPTION 'ticket_comments_ai_reply_guard: [a-z_]+'\s+USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';/g) ?? [];
    const reasons = raises.map((r) => /guard: ([a-z_]+)/.exec(r)![1]);
    expect(reasons).toEqual([
      'frozen', 'publish_on_update',
      'intent_not_found', 'intent_not_reply', 'intent_wrong_org', 'intent_wrong_ticket', 'intent_wrong_run',
      'intent_not_approved', 'intent_expired', 'intent_used', 'digest_mismatch',
    ]);
    expect(main.match(/RAISE EXCEPTION/g)).toHaveLength(raises.length);
  });

  it('the guard is SECURITY INVOKER with a pinned search_path, BEFORE INSERT OR UPDATE per row', () => {
    expect(main).toMatch(/FUNCTION public\.ticket_comments_ai_reply_guard_fn\(\)\s+RETURNS trigger\s+LANGUAGE plpgsql\s+SECURITY INVOKER\s+SET search_path = pg_catalog, public/);
    expect(main).toMatch(/DROP TRIGGER IF EXISTS ticket_comments_ai_reply_guard ON public\.ticket_comments;\s+CREATE TRIGGER ticket_comments_ai_reply_guard\s+BEFORE INSERT OR UPDATE ON public\.ticket_comments\s+FOR EACH ROW EXECUTE FUNCTION public\.ticket_comments_ai_reply_guard_fn\(\);/);
  });

  it('is idempotent and writes no rows', () => {
    expect(main).toMatch(/ADD COLUMN IF NOT EXISTS reply_intent_id uuid;/);
    expect(main).toMatch(/CREATE OR REPLACE FUNCTION public\.ticket_comments_ai_reply_guard_fn/);
    for (const sql of [main, index, validate]) {
      expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/im);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    }
  });
});

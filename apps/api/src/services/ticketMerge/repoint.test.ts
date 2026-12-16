import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { repointTicketChildren } from './repoint';

vi.mock('../../db', () => ({ db: {} }));

describe('Assist handoff during a ticket merge', () => {
  it('carries an active request for a person to the survivor before folding the source', async () => {
    const queries: ReturnType<PgDialect['sqlToQuery']>[] = [];
    const dialect = new PgDialect();
    const execute = vi.fn(async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return [];
    });
    await repointTicketChildren({ execute } as unknown as Parameters<typeof repointTicketChildren>[0],
      'source-ticket', 'survivor-ticket', 'organization');

    const carry = queries.findIndex(q => /SET wants_person = true/i.test(q.sql));
    const fold = queries.findIndex(q => /SET folded_into_request_id/.test(q.sql));
    expect(carry).toBeGreaterThanOrEqual(0);
    expect(carry).toBeLessThan(fold);
    const query = queries[carry]!;
    expect(query.sql).toContain('source.wants_person');
    expect(query.sql).toContain('source.folded_into_request_id IS NULL');
    expect(query.params).toEqual(['survivor-ticket', 'source-ticket', 'organization']);
  });
});

describe('Requester role on merged comments', () => {
  it('keeps the requester role when both tickets record only the same submitter email', async () => {
    const queries: ReturnType<PgDialect['sqlToQuery']>[] = [];
    const dialect = new PgDialect();
    const execute = vi.fn(async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return [];
    });
    await repointTicketChildren({ execute } as unknown as Parameters<typeof repointTicketChildren>[0],
      'source-ticket', 'survivor-ticket', 'organization');

    const moveComments = queries.find(q => /UPDATE ticket_comments/.test(q.sql));
    expect(moveComments).toBeDefined();
    // The requester check must compare submitter_email when neither ticket names a contact or login.
    expect(moveComments!.sql).toContain('s.submitter_email');
    expect(moveComments!.sql).toContain('d.submitter_email');
    // Pin the whole email fallback: both sides need no contact or login, the
    // email must be non-empty after normalisation, and the two normalised
    // emails must be equal (NULL never matches a non-NULL email).
    const sqlText = moveComments!.sql.replace(/\s+/g, ' ');
    expect(sqlText).toContain(
      's.submitted_by IS NULL AND s.requester_contact_id IS NULL AND d.submitted_by IS NULL AND d.requester_contact_id IS NULL',
    );
    expect(sqlText).toContain("NULLIF(lower(trim(s.submitter_email)), '') IS NOT NULL");
    expect(sqlText).toContain(
      "NULLIF(lower(trim(s.submitter_email)), '') IS NOT DISTINCT FROM NULLIF(lower(trim(d.submitter_email)), '')",
    );
  });
});

import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ticketSearchCondition, ticketSourceNumberMatch } from './ticketSearch';

const dialect = new PgDialect();
const ORG_A = '22222222-2222-4222-8222-222222222222';

describe('ticketSearchCondition (staff search box; #8313 spec §5)', () => {
  it('matches subject and Breeze number substrings, or the whole source number in the visible orgs', () => {
    const { sql, params } = dialect.sqlToQuery(ticketSearchCondition('  ZM-41023 ', [ORG_A]));
    expect(sql).toContain('"tickets"."subject" ilike $1');
    expect(sql).toContain('"tickets"."internal_number" ilike $2');
    expect(sql).toContain('"tickets"."ticket_number" ilike $3');
    expect(sql).toMatch(/"tickets"\."id" IN \(SELECT "ticket_external_refs"\."ticket_id" FROM "ticket_external_refs" WHERE \("ticket_external_refs"\."org_id" in \(\$4\) and "ticket_external_refs"\."external_number" is not null and lower\("ticket_external_refs"\."external_number"\) = lower\(\$5\)\)\)/);
    // The substring term is ILIKE-escaped; the source number is matched whole and trimmed.
    // Pasted padding is trimmed for every field: a technician never means the spaces.
    expect(params).toEqual(['%ZM-41023%', '%ZM-41023%', '%ZM-41023%', ORG_A, 'ZM-41023']);
  });

  it('drops surrounding whitespace and ONE leading # for the two ticket numbers only', () => {
    const { params } = dialect.sqlToQuery(ticketSearchCondition(' #PYNN5Y1GLB ', [ORG_A]));
    // subject keeps the # (a subject can contain it); internal_number and ticket_number do not.
    expect(params.slice(0, 3)).toEqual(['%#PYNN5Y1GLB%', '%PYNN5Y1GLB%', '%PYNN5Y1GLB%']);
    expect(dialect.sqlToQuery(ticketSearchCondition('# PYNN5Y1GLB', [ORG_A])).params[2]).toBe('%PYNN5Y1GLB%');
    // Only one # is stripped.
    expect(dialect.sqlToQuery(ticketSearchCondition('##AB', [ORG_A])).params[2]).toBe('%#AB%');
  });

  // #12865: the portal now shows the T-number as `#T-2026-0003`; a technician
  // who pastes what the customer read finds the ticket. An older ticket's
  // 10-character code still matches through ticket_number (above).
  it('#12865: matches the T-number as the portal shows it (#T-2026-0003), padded or not', () => {
    for (const pasted of ['#T-2026-0003', '  #T-2026-0003 ', '# T-2026-0003', 't-2026-0003']) {
      const { sql, params } = dialect.sqlToQuery(ticketSearchCondition(pasted, [ORG_A]));
      expect(sql).toContain('"tickets"."internal_number" ilike $2');
      expect(params[1]!.toString().toUpperCase()).toBe('%T-2026-0003%');
    }
  });

  it('still escapes wildcards in the customer-number term', () => {
    expect(dialect.sqlToQuery(ticketSearchCondition('#A%_B', [ORG_A])).params[2]).toBe('%A\\%\\_B%');
  });

  it('a lone # drops the number clause and is a literal # search, never match-everything', () => {
    const { sql, params } = dialect.sqlToQuery(ticketSearchCondition('  #  ', [ORG_A]));
    expect(sql).not.toMatch(/ticket_number" ilike/);
    expect(params.slice(0, 2)).toEqual(['%#%', '%#%']);
    expect(params).not.toContain('%%');
  });

  it('keeps a # inside the code', () => {
    expect(dialect.sqlToQuery(ticketSearchCondition('#A#B', [ORG_A])).params[2]).toBe('%A#B%');
  });

  it('escapes ILIKE wildcards in the substring term', () => {
    const { params } = dialect.sqlToQuery(ticketSearchCondition('50%_off', [ORG_A]));
    expect(params[0]).toBe('%50\\%\\_off%');
    expect(params.slice(0, 3)).toEqual(Array(3).fill('%50\\%\\_off%'));
  });

  it('matches no ref for a caller with no visible org, and does not bound a system-scope caller', () => {
    expect(dialect.sqlToQuery(ticketSearchCondition('ZM-1', [])).sql).toMatch(/WHERE \(false and /);
    expect(dialect.sqlToQuery(ticketSearchCondition('ZM-1', null)).sql).not.toContain('"org_id" in');
  });

  it('the condition uses the exported source-number match, bounded to the same orgs', () => {
    for (const orgs of [[ORG_A], [], null]) {
      const match = dialect.sqlToQuery(ticketSourceNumberMatch(' #41023 ', orgs));
      expect(match.params.at(-1)).toBe('#41023');
      const unnumbered = (text: string) => text.replace(/\$\d+/g, '$');
      expect(unnumbered(dialect.sqlToQuery(ticketSearchCondition(' #41023 ', orgs)).sql)).toContain(unnumbered(match.sql));
    }
  });

  it('a blank term matches nothing (never a bare %% that matches every ticket)', () => {
    for (const term of ['   ', '']) {
      expect(dialect.sqlToQuery(ticketSearchCondition(term, [ORG_A]))).toEqual({ sql: 'false', params: [] });
    }
  });
});

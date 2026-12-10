import { describe, expect, it, vi } from 'vitest';
import { SQL, is } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const m = vi.hoisted(() => ({ selections: [] as Record<string, unknown>[] }));

vi.mock('../db', () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [],
  };
  return {
    db: {
      select: (selection: Record<string, unknown>) => {
        m.selections.push(selection);
        return chain;
      },
    },
  };
});

const { loadCheckoutReturn } = await import('./checkoutReturnExchange');

describe('loadCheckoutReturn', () => {
  it('reads the session creation time as an instant in the database session time zone', async () => {
    await loadCheckoutReturn('cs_test_1');
    const createdAt = m.selections[0]?.createdAt;

    // created_at is a timestamp without time zone filled by now(), so it holds
    // the session time zone's wall clock; read raw, it would be taken as UTC.
    expect(is(createdAt, SQL)).toBe(true);
    const rendered = new PgDialect().sqlToQuery(createdAt as SQL).sql;
    expect(rendered).toContain(`AT TIME ZONE current_setting('TimeZone')`);

    const instant = (createdAt as unknown as { decoder: { mapFromDriverValue(v: unknown): unknown } }).decoder.mapFromDriverValue('1765267200123.456');
    expect(instant).toBeInstanceOf(Date);
    expect((instant as Date).toISOString()).toBe('2025-12-09T08:00:00.123Z');
  });

  // Shape only: a unit test cannot run Postgres's zone resolution. In the hour a
  // fall-back repeats, `ts AT TIME ZONE tz` picks the LATER of the two instants;
  // the earlier one is the reading of an hour before, plus an hour. Taking the
  // smaller of the two fails closed (an earlier creation time makes the window
  // and the reset comparison stricter).
  it('resolves a wall-clock time from a repeated fall-back hour to the earlier instant', async () => {
    m.selections.length = 0;
    await loadCheckoutReturn('cs_test_1');
    const rendered = new PgDialect().sqlToQuery(m.selections[0]?.createdAt as SQL).sql.replace(/\s+/g, ' ');
    expect(rendered).toMatch(
      /extract\(epoch from LEAST\( ?"invoice_stripe_payments"\."created_at" AT TIME ZONE current_setting\('TimeZone'\), \(\("invoice_stripe_payments"\."created_at" - interval '1 hour'\) AT TIME ZONE current_setting\('TimeZone'\)\) \+ interval '1 hour' ?\)\)/,
    );
  });
});

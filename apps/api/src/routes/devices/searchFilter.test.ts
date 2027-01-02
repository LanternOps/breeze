import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { deviceSearchCondition } from './searchFilter';

function render(term: string) {
  const q = new PgDialect().sqlToQuery(deviceSearchCondition(term));
  return { sql: q.sql, params: q.params };
}

// The Wisp entity picker (W08) promises "Search by name or number" and sends
// the typed text to GET /devices?search=. The filter was a case-sensitive LIKE
// on hostname only: "macOS" found nothing although the device's display name is
// "E2E macOS Test Device" and its hostname is e2e-macos.local.
describe('deviceSearchCondition', () => {
  it('matches hostname OR display name, case-insensitively', () => {
    const { sql, params } = render('macOS');
    expect(sql).toMatch(/"hostname" ilike/);
    expect(sql).toMatch(/"display_name" ilike/);
    expect(sql).toMatch(/ or /);
    expect(params).toEqual(['%macOS%', '%macOS%']);
  });

  it('escapes LIKE wildcards in the typed text', () => {
    const { params } = render('100%_done');
    expect(params[0]).toBe('%100\\%\\_done%');
  });
});

// POST /devices/query (#13852 W1a) searches what the Devices list's own search
// box matches; GET /devices keeps hostname and display name only.
describe('deviceSearchCondition field sets', () => {
  const dialect = new PgDialect();

  it("'name' set unchanged for GET /devices, and the default", () => {
    const named = dialect.sqlToQuery(deviceSearchCondition('web', 'name'));
    expect(named.sql).toBe('("devices"."hostname" ilike $1 or "devices"."display_name" ilike $2)');
    expect(dialect.sqlToQuery(deviceSearchCondition('web')).sql).toBe(named.sql);
  });

  it("'list' set matches serial, last user, WAN IP and LAN IP", () => {
    const { sql } = dialect.sqlToQuery(deviceSearchCondition('10.0', 'list'));
    expect(sql).toContain('"devices"."hostname" ilike');
    expect(sql).toContain('"devices"."display_name" ilike');
    expect(sql).toContain('"devices"."last_user" ilike');
    expect(sql).toContain('"devices"."last_seen_ip" ilike');
    expect(sql).toMatch(/"device_hardware"\."serial_number" ILIKE/);
    expect(sql).toMatch(/"device_network"\."ip_address" ILIKE/);
  });

  it("% and _ in the term are literal in every 'list' field", () => {
    const { params } = dialect.sqlToQuery(deviceSearchCondition('50%_x', 'list'));
    expect(new Set(params)).toEqual(new Set(['%50\\%\\_x%']));
  });
});

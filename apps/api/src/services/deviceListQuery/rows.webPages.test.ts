import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { networkRowSelect, toAgentSummary, toManualSummary, toNetworkSummary } from './rows';

const networkRow = { id: '00000000-0000-4000-8000-000000000001', org_id: 'o', hostname: 'printer', asset_type: 'printer' };
const pagesOf = (open_ports: unknown) => toNetworkSummary({ ...networkRow, open_ports }, undefined, new Set()).webPages;

describe('web pages on network rows (#15481)', () => {
  it('the row statement reads the stored ports', () => {
    expect(new PgDialect().sqlToQuery(networkRowSelect().columns).sql).toContain('"discovered_assets"."open_ports" AS open_ports');
  });

  it('a network row carries the pages, not its ports', () => {
    const row = toNetworkSummary({
      ...networkRow,
      open_ports: [
        { port: 9100, service: 'jetdirect' },
        { port: 80, service: 'http', web: null },
        { port: 443, service: 'https', web: { scheme: 'https', tls: 'untrusted', checkedAt: '2026-12-28T10:00:00Z' } },
      ],
    }, undefined, new Set());
    expect(row.webPages).toEqual([{ port: 443, scheme: 'https', tls: 'untrusted', confirmed: true }]);
    expect(row).not.toHaveProperty('openPorts');
  });

  it('data without web checks gives the web ports, not confirmed', () => {
    expect(pagesOf([{ port: 22, service: 'ssh' }, { port: 80, service: 'http' }])).toEqual([{ port: 80, scheme: 'http', confirmed: false }]);
  });

  it.each([[null], [undefined], [[]], ['junk']])('%j gives an empty list', (value) => {
    expect(pagesOf(value)).toEqual([]);
  });

  it('agent and manual rows leave the field out', () => {
    expect(toAgentSummary({ ...networkRow, status: 'online' }, new Set())).not.toHaveProperty('webPages');
    expect(toManualSummary({ ...networkRow, name: 'n' }, new Set())).not.toHaveProperty('webPages');
  });
});

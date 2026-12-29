import { readFileSync } from 'node:fs';
import { transpile } from 'typescript';
import { describe, expect, it } from 'vitest';

import { READ_ONLY_POST_PATHS } from './services/auditFallbackReadPosts';

const indexSource = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

function fallbackExcludePathsSource(): string {
  const match = indexSource.match(
    /const FALLBACK_AUDIT_EXCLUDE_PATHS: RegExp\[\] = \[(?<entries>[\s\S]*?)\n\];/,
  );
  if (!match?.groups?.entries) {
    throw new Error('Could not locate FALLBACK_AUDIT_EXCLUDE_PATHS');
  }
  return match.groups.entries;
}

// Mirrors the pattern added to FALLBACK_AUDIT_EXCLUDE_PATHS in index.ts. Kept
// as a literal (not eval'd from source) so this test exercises real regex
// behaviour without importing index.ts, which has module-load side effects
// (DB pool creation, server startup).
const WS_TICKET_EXCLUDE_PATTERN = /^\/api\/v1\/events\/ws-ticket$/;

describe('ws-ticket fallback audit exclusion', () => {
  it('is present in FALLBACK_AUDIT_EXCLUDE_PATHS (drift guard)', () => {
    const entries = fallbackExcludePathsSource();
    expect(entries).toContain(WS_TICKET_EXCLUDE_PATTERN.source);
  });

  it('matches the ws-ticket route and only that route', () => {
    expect(WS_TICKET_EXCLUDE_PATTERN.test('/api/v1/events/ws-ticket')).toBe(true);
    expect(WS_TICKET_EXCLUDE_PATTERN.test('/api/v1/events/subscribe')).toBe(false);
    expect(WS_TICKET_EXCLUDE_PATTERN.test('/api/v1/events')).toBe(false);
    expect(WS_TICKET_EXCLUDE_PATTERN.test('/api/v1/events/ws-ticket/extra')).toBe(false);
  });
});

// Behavioural check against the REAL fallbackAuditEligible + exclusion lists
// (sliced from index.ts source, which cannot be imported: it boots servers).
// Guards both halves of #3991: ws-ticket is not audited, mutating routes are.
describe('fallbackAuditEligible (real source)', () => {
  const start = indexSource.indexOf('const FALLBACK_AUDIT_EXCLUDE_PREFIXES');
  const fnStart = indexSource.indexOf('function fallbackAuditEligible');
  const end = indexSource.indexOf('\n}\n', fnStart) + 3;
  if (start < 0 || fnStart < start) {
    throw new Error('index.ts layout changed: cannot locate fallback audit eligibility code');
  }
  const eligible = new Function(
    'READ_ONLY_POST_PATHS',
    transpile(`${indexSource.slice(start, end)}\nreturn fallbackAuditEligible;`),
  )(READ_ONLY_POST_PATHS) as (path: string) => boolean;

  it('does not audit the ws-ticket mint', () => {
    expect(eligible('/api/v1/events/ws-ticket')).toBe(false);
  });

  // Reads sent as POST for their body (#14796): a page load is not a change.
  it.each([
    '/api/v1/software-inventory/removals/summary',
    '/api/v1/software-inventory/remove/preview',
  ])('does not audit the read-only %s', (path) => {
    expect(eligible(path)).toBe(false);
  });

  // More requests that only read and are a POST for their body.
  it.each([
    '/api/v1/devices/query',
    '/api/v1/devices/query/counts',
    '/api/v1/devices/query/targets',
    '/api/v1/patches/install/preview',
    '/api/v1/ticket-routing-rules/test',
    '/api/v1/security/sweeps/preview',
    '/api/v1/reports/series/recipients/preview',
    '/api/v1/devices/custom-fields/import/preview',
    '/api/v1/custom-fields/import/preview',
  ])('does not audit %s, which only reads', (path) => {
    expect(eligible(path)).toBe(false);
    // The exact path only: neither a path below it nor one that starts with it.
    expect(eligible(`${path}/extra`)).toBe(true);
    expect(eligible(`${path}-extra`)).toBe(true);
  });

  // Siblings of those paths that write, or that take data out of Breeze.
  it.each([
    '/api/v1/devices/query/export',
    '/api/v1/patches/install',
    '/api/v1/ticket-routing-rules',
    '/api/v1/security/sweeps',
    '/api/v1/reports/series',
    '/api/v1/devices/custom-fields/import',
    '/api/v1/custom-fields/import',
    '/api/v1/ticket-imports/sources',
    // Reads from an outside system with stored credentials.
    '/api/v1/ticket-imports/sources/123e4567-e89b-42d3-a456-426614174000/source-users/resolve',
    // Stores the preview that the apply then reads.
    '/api/v1/topology/template-applications/preview',
    // Writes the proposed assignments in a transaction it rolls back.
    '/api/v1/configuration-policies/effective/123e4567-e89b-42d3-a456-426614174000/diff',
  ])('still audits %s', (path) => {
    expect(eligible(path)).toBe(true);
  });

  it.each([
    '/api/v1/software-inventory/remove',
    '/api/v1/software-inventory/removals/stop',
    '/api/v1/software-inventory/keep-removing',
    '/api/v1/software-inventory/stop-removing',
    '/api/v1/orgs/123e4567-e89b-42d3-a456-426614174000/billing-settings',
    '/api/v1/quotes/123e4567-e89b-42d3-a456-426614174000/send',
    '/api/v1/alerts/channels',
  ])('still audits mutating route %s', (path) => {
    expect(eligible(path)).toBe(true);
  });
});

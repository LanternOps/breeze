/**
 * AI-run helpdesk loop W03 (#4176, W00 C5): which files may mint trust.
 *
 * A trusted device link (source technician or alert, or any confirmed link)
 * and a verified requester (matched_contact, portal_user) gate unattended
 * device work in later waves. Each value is written by a short, named list of
 * writers; this contract catches a new path that mints one. Every pattern may
 * match only in its listed files, and every listed file must still contain a
 * match, so a stale entry fails too.
 *
 * Scope: every non-test `.ts` under apps/api/src and ee/, comments stripped.
 * Excluded: the stamp-helper definition file (services/ticketLinkProvenance.ts)
 * and this test directory. packages/shared and the migrations are outside the
 * walked trees.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');
const EE = resolve(import.meta.dirname, '../../../../ee');
const EXCLUDED = new Set(['services/ticketLinkProvenance.ts']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/**
 * Whole-line `//` comments go first: one that mentions a glob such as
 * `/tickets/*` would otherwise open a block comment that swallows code up to
 * the next `*\/`.
 */
function stripComments(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function sources(): Map<string, string> {
  const files = new Map<string, string>();
  for (const full of walk(SRC)) {
    const rel = relative(SRC, full).split('\\').join('/');
    if (!EXCLUDED.has(rel)) files.set(rel, stripComments(readFileSync(full, 'utf8')));
  }
  if (existsSync(EE)) {
    for (const full of walk(EE)) {
      files.set(`ee/${relative(EE, full).split('\\').join('/')}`, stripComments(readFileSync(full, 'utf8')));
    }
  }
  return files;
}

const RULES: ReadonlyArray<{ name: string; pattern: RegExp; allowed: readonly string[] }> = [
  {
    name: "a literal 'technician' device-link source (it reaches a writer only through staffRouteDeviceLinkSource)",
    pattern: /deviceLinkSource\s*:\s*'technician'/,
    allowed: [],
  },
  {
    name: "a literal 'alert' device-link source",
    pattern: /deviceLinkSource\s*:\s*'alert'/,
    allowed: ['services/ticketService.ts'],
  },
  {
    name: 'a trusted source stamped through deviceLinkStampFor',
    pattern: /deviceLinkStampFor\(\s*'(technician|alert)'/,
    allowed: [],
  },
  {
    name: 'a trusted source written in raw SQL',
    pattern: /device_link_source\s*(=|IN)\s*\(?\s*'(technician|alert)'/i,
    allowed: [],
  },
  {
    name: 'the staff-route source helper',
    pattern: /\bstaffRouteDeviceLinkSource\(/,
    // The requester helper uses it only to require an interactive session, not to stamp device trust.
    allowed: ['routes/tickets/requesterContacts.ts', 'routes/tickets/tickets.ts'],
  },
  {
    name: 'a verified requester value',
    pattern: /requesterVerification\s*:\s*'(matched_contact|portal_user)'/,
    allowed: ['routes/portal/tickets.ts'],
  },
  {
    name: "inbound email's matched_contact verdict",
    pattern: /return\s+'matched_contact'/,
    allowed: ['services/inboundEmail/requesterVerification.ts'],
  },
  {
    name: 'a write of a device confirmation (W00 C5: one confirm writer)',
    pattern: /\.set\(\s*\{[^}]*\bdeviceLinkConfirmedBy\s*:|SET\s+device_link_confirmed_by\s*=\s*(?!NULL\b)/is,
    allowed: ['services/ticketDeviceConfirm.ts'],
  },
  {
    name: 'a write of a contact requester confirmation (W00 C5: one confirmation writer)',
    pattern: /\.(set|values)\(\s*\{[^}]*\brequesterConfirmedBy\s*:|SET\s+requester_confirmed_by\s*=\s*(?!NULL\b)/is,
    allowed: ['services/contacts/requesterConfirm.ts'],
  },
];

describe('ticket link trust writers (W03, W00 C5)', () => {
  const files = sources();

  it('walks a real tree', () => {
    expect(files.size).toBeGreaterThan(500);
    expect(files.has('services/ticketService.ts')).toBe(true);
  });

  it.each(RULES)('$name: only in its listed files, and each listed file still has one', ({ pattern, allowed }) => {
    const matched = [...files].filter(([, text]) => pattern.test(text)).map(([file]) => file).sort();
    expect(matched).toEqual([...allowed].sort());
  });
});

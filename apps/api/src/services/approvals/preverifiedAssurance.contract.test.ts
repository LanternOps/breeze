/**
 * AI-run helpdesk loop W07 (#4176, W00 C8): `preverifiedAssurance` skips the
 * decide core's assurance ladder. It is never read from a request, and only
 * two callers may pass it:
 *   - services/approvals/batchDecide.ts — one ceremony covering a batch;
 *   - services/ticketReply/sendAsAi.ts — the one-click "Send as AI assistant",
 *     only for a `ticket_ai_reply` row and only when no explicit partner
 *     policy enforces the row's tier.
 * A new caller must be argued for and added here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      out.push(...sourceFiles(full));
    } else if (/\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) && !/\.d\.ts$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const PASSES = /\bpreverifiedAssurance\s*:/;

describe('preverifiedAssurance callers (W07 #4176, W00 C8)', () => {
  it('only batchDecide.ts and ticketReply/sendAsAi.ts pass preverifiedAssurance', () => {
    const callers = sourceFiles(SRC)
      .map((f) => relative(SRC, f).split('\\').join('/'))
      .filter((f) => f !== 'services/approvals/decideApprovalRequest.ts')
      .filter((f) => PASSES.test(readFileSync(join(SRC, f), 'utf8')))
      .sort();
    expect(callers).toEqual(['services/approvals/batchDecide.ts', 'services/ticketReply/sendAsAi.ts']);
  });

  it('sendAsAi.ts passes it only for a ticket_ai_reply row on the not-enforcing, no-proof branch', () => {
    const text = readFileSync(join(SRC, 'services/ticketReply/sendAsAi.ts'), 'utf8');
    expect(text.match(/\bpreverifiedAssurance\s*:/g)).toHaveLength(1);
    const at = text.search(PASSES);
    const before = text.slice(0, at);
    // The row's action is checked before any decide.
    expect(before).toMatch(/row\.toolName !== TICKET_REPLY_INTENT_ACTION\) throw/);
    // The one-click flag requires: not enforcing, no proof, no grant.
    expect(before).toMatch(/const oneClick = !enforcing && ceremony\.proof === undefined && ceremony\.stepUpGrantId === undefined\s*&& row\.approvalScope === 'supervised';/);
    // And it is the guard of the very expression that passes it.
    expect(text.slice(at - 200, at)).toMatch(/oneClick\s*\n?\s*\?\s*\{ auth, id: row\.id, status: 'approved', $/m);
  });
});

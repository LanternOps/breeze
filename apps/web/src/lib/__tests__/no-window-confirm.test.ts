/**
 * Guard (rule 14): window.confirm call.
 * Baseline: baselines/no-window-confirm.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 *
 * The one entry left is lib/unsavedWork.ts, and it stays: while a page is being
 * left the answer is needed before the next line runs, and the browser takes no
 * other question then. window.prompt and window.alert: no-window-prompt.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, type GuardSpec } from './uiCoherenceGuard';

const spec: GuardSpec = {
  name: 'no-window-confirm',
  rule: 'rule 14',
  problem: 'window.confirm call',
  useInstead: 'ConfirmDialog from components/shared (or useConfirm if present)',
  offends: (src) =>
    /\b(?:window|globalThis)\s*\.\s*confirm\s*\(/.test(src) ||
    // The bare global, unless the file declares its own `confirm`.
    (/(?<![.\w$])confirm\s*\(/.test(src) && !/\b(?:const|let|var|function)\s+confirm\b|\bconfirm\s*[,}]?\s*\}\s*=|[{,]\s*confirm\s*[,}]\s*=\s*use/.test(src)),
};

describe('no-window-confirm', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 14');
  });
});

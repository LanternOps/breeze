/**
 * Guard (rule 14): window.prompt and window.alert. Its sibling for
 * window.confirm is no-window-confirm.test.ts.
 * Baseline: baselines/no-window-prompt.txt (empty, and it stays so). Helper: uiCoherenceGuard.ts.
 *
 * Any mention of the two on `window` counts, not only a call: handing the
 * function on opens the same browser window.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, stripComments, type GuardSpec } from './uiCoherenceGuard';

const GLOBAL = String.raw`\b(?:window|globalThis|self)\s*(?:\?\.|!?\.)\s*`;
/** A file that declares or takes in its own function of that name may call it. */
const ownName = (name: string) => new RegExp(String.raw`\b(?:const|let|var|function)\s+${name}\b|[{,]\s*(?:\w+\s*:\s*|\w+\s+as\s+)?${name}\s*(?=[,}=])`);

function asksInABrowserWindow(src: string): boolean {
  return ['prompt', 'alert'].some(
    (name) =>
      new RegExp(String.raw`${GLOBAL}${name}\b|\b(?:window|globalThis|self)\s*\[\s*['"]${name}['"]\s*\]`).test(src) ||
      // The bare global, and no space before the bracket: "the prompt (see below)" is a sentence.
      // `\w` before it is another name, `.` a method of something else.
      (new RegExp(String.raw`(?<![.\w$'"-])${name}(?:\?\.)?\(`).test(src) && !ownName(name).test(src)),
  );
}

const spec: GuardSpec = {
  name: 'no-window-prompt',
  rule: 'rule 14',
  problem: 'browser window (window.prompt or window.alert)',
  useInstead: 'Dialog from components/shared with a field, or a message on the page or in a toast',
  offends: asksInABrowserWindow,
};

describe('no-window-prompt', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it.each([
    "const reason = window.prompt('Reason');",
    "window.alert('No');",
    "window . prompt (q)",
    "globalThis.alert('No');",
    "window?.prompt('Reason')",
    "window['prompt']('Reason')",
    'const ask = window.prompt;',
    "if (!prompt('Reason')) return;",
    "onClick={() => alert('No')}",
  ])('reports %s', (src) => {
    expect(asksInABrowserWindow(stripComments(src))).toBe(true);
  });

  it.each([
    '// window.prompt is not used here',
    "ai.prompt('Reason');",
    "const { prompt } = useModel(); prompt('Reason');",
    "function alert(text: string) {} alert('No');",
    '<p role="alert">{error}</p>',
    'window.promptVersion(1)',
    'sendPrompt(text)',
    "description: 'Needs a prompt (no default)'",
  ])('leaves %s alone', (src) => {
    expect(asksInABrowserWindow(stripComments(src))).toBe(false);
  });
});

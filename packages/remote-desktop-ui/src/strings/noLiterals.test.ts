import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { TEXT_ATTRIBUTES } from '../__tests__/renderedTexts';

// #12357: a new text goes into strings/en.ts, so that a host can replace it.
// This reads the source. What it cannot see is caught by "a key in place of
// every text" in renderedStrings.test.tsx, for the states that has a scenario for.

const NAME_IN_LOG = 'names what could not be closed, in the log';
const CAUGHT = 'for the log: connectWebRTC catches it, and the viewer takes the next transport';

/** Literals that stay in the code, per file, with the reason. A value in a template is left out. */
const ALLOWED: Record<string, Record<string, string>> = {
  'components/ViewerToolbar.tsx': {
    WebRTC: 'protocol name, the same in every language',
    VNC: 'protocol name, the same in every language',
    WS: 'protocol name, the same in every language',
  },
  'components/DesktopViewer.tsx': {
    'WebRTC connection failed': 'thrown to reach the recovery below it, never shown',
    'VNC session': NAME_IN_LOG,
    'VNC tunnel': NAME_IN_LOG,
    'WebRTC session': NAME_IN_LOG,
    'WebSocket session': NAME_IN_LOG,
  },
  'statsOverlay.ts': {
    'WebSocket (JPEG)': 'protocol and codec name, the same in every language',
  },
  'revocationLease.ts': {
    'Session ended: access revoked.': 'exported and used nowhere',
  },
  'webrtc.ts': {
    'Failed to generate local SDP': CAUGHT,
    'Failed to submit WebRTC offer: ': CAUGHT,
    'Remote session is rate limited — please retry in a moment.': CAUGHT,
    'Remote session rejected ()': CAUGHT,
    'Timed out waiting for WebRTC answer from agent': CAUGHT,
    'Timed out waiting for WebRTC answer from agent (last response: HTTP )': CAUGHT,
    'This WebView could not create a WebRTC peer connection: . On Linux ': CAUGHT,
    'this usually means the webkit2gtk build is missing its GStreamer WebRTC plugins.': CAUGHT,
    'WebRTC is not available in this WebView, so remote desktop cannot use the WebRTC transport.': CAUGHT,
  },
};

const sources = (import.meta as unknown as { glob(paths: string[], options: object): Record<string, string> }).glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../__tests__/**', '!../strings/**'], {
  query: '?raw', import: 'default', eager: true,
});

const hasWord = (text: string) => /\p{L}/u.test(text);
/** Starts like a sentence and goes on: an identifier, a class list or a key does not. */
const isSentence = (text: string) => /^\s*[\p{Lu}⌃].*\p{L}.*\s\S/u.test(text) || /\p{L}{2,} \p{L}+ \p{L}+.*[.!?…]$/u.test(text);

const textOf = (node: ts.Node): string | null => {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('');
  return null;
};

/** Whether `node` can be the value of a text attribute or a JSX child, also through `?:`, `??`, `||` and `&&`. */
function isShown(node: ts.Node): boolean {
  let at = node;
  for (;;) {
    const { parent } = at;
    const passesOn = ts.isParenthesizedExpression(parent)
      || (ts.isConditionalExpression(parent) && parent.condition !== at)
      || (ts.isBinaryExpression(parent) && [
        ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken,
      ].includes(parent.operatorToken.kind));
    if (passesOn) { at = parent; continue; }
    const holder = ts.isJsxExpression(parent) ? parent.parent : parent;
    if (ts.isJsxAttribute(holder)) return [...TEXT_ATTRIBUTES, 'label'].includes(holder.name.getText());
    return ts.isJsxExpression(parent);
  }
}

/** Calls that put their first argument on the screen or hand it to the host. */
const SHOWS = /^(set(Input|Paste|Status|Switch)Notice|setErrorMessage|onError|enterSessionEnded|(ViewerText|AgentSession|RelayRequired|SessionEnded|TunnelRequest)Error|(deps\.)?on(Error|Notice))$/;
const LOGS = /^(console\.\w+|log)$/;
/** Attributes with names and numbers of their own. */
const NO_TEXT = /^(className|d)$/;

function literals(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isJsxAttribute(node) && NO_TEXT.test(node.name.getText())) return;
    if (ts.isCallExpression(node) && LOGS.test(node.expression.getText())) return;
    if (ts.isJsxText(node)) {
      if (hasWord(node.text)) found.push(node.text.trim());
      return;
    }
    const text = textOf(node);
    if (text !== null && hasWord(text)) {
      const call = node.parent;
      const isArgument = (ts.isCallExpression(call) || ts.isNewExpression(call)) && call.arguments?.[0] === node;
      if (isShown(node) || isSentence(text) || (isArgument && SHOWS.test(call.expression.getText()))) found.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('no English outside the catalog', () => {
  it.each(Object.entries(sources).map(([path, source]) => [path.replace('../', ''), source]))('%s', (path, source) => {
    expect([...new Set(literals(path, source))].sort()).toEqual(Object.keys(ALLOWED[path] ?? {}).sort());
  });

  it.each([
    ['a text between tags', '<p>Close</p>'],
    ['a title', '<p title="Close" />'],
    ['a label for a screen reader', "<p aria-label={open ? 'Close' : x} />"],
    ['a label with a value in it', '<p aria-label={`Close ${x}`} />'],
    ['a fallback', "<p>{name || 'unknown'}</p>"],
    ['a condition', "<p>{open && 'closed'}</p>"],
    ['a notice', "setInputNotice('closed')"],
    ['an error', "new ViewerTextError('closed')"],
    ['a text kept for later', "const text = 'The connection was closed.'"],
  ])('finds %s', (_what, code) => {
    expect(literals('x.tsx', code)).toHaveLength(1);
  });

  it.each([
    ['a class list', '<p className={`Flex gap-1 ${x}`} />'],
    ['a log line', "console.warn('The connection was closed:', err)"],
    ['a comparison', "<p>{open === 'yes' ? a : b}</p>"],
    ['a type', "type Text = 'The connection was closed.'"],
  ])('leaves out %s', (_what, code) => {
    expect(literals('x.tsx', code)).toEqual([]);
  });
});

/**
 * STATIC INVENTORY — every `CommandResult` the dispatch phase hands back says
 * where its outcome came from (#12956 W02 Task 6, R2/R3; plan D4).
 *
 * A Wisp attempt's disposition (`not_dispatched` / `dispatched` /
 * `indeterminate`) is decided from `CommandResult.provenance`, never from the
 * text the model sees. That only holds while EVERY return of the functions
 * that build a `CommandResult` sets it. This test parses `commandQueue.ts` with
 * the TypeScript compiler (so comments never count) and fails on any `return`
 * in the functions below whose value is not an object literal carrying a
 * `provenance` property:
 *
 *  - `dispatchPreparedCommand` — every return, including those inside the
 *    `runOutsideDbContextSafe(async () => { ... })` body it delegates to (the
 *    outer `return runOutsideDbContextSafe(...)` itself is the delegation);
 *  - `observeCommandResult` (the poll `waitForCommandResult` delegates to) —
 *    every return (it returns the row it observed, stamped `agent_result` or
 *    `server_outcome`);
 *  - the three `executeCommand*` entry points — their precheck refusal, which
 *    returns before any row exists.
 *
 * A new return without `provenance` fails here. Decide its provenance from
 * affirmative evidence (`no_row` / `refused_before_send` only when no frame can
 * have left; anything ambiguous is `server_outcome`) and add it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const SOURCE_PATH = resolve(import.meta.dirname, 'commandQueue.ts');

const CHECKED_FUNCTIONS = [
  'dispatchPreparedCommand',
  'claimAndPushCommand',
  'observeCommandResult',
  'executeCommand',
  'executeCommandWithSystemPrecheck',
  'executeCommandWithCallerPrecheck',
] as const;

/** Calls whose callback body is the function's own body (its returns are checked). */
const DELEGATING_CALLS = new Set(['runOutsideDbContextSafe']);

function unwrap(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) {
    e = e.expression;
  }
  return e;
}

function hasProvenanceProperty(expr: ts.Expression): boolean {
  const e = unwrap(expr);
  if (!ts.isObjectLiteralExpression(e)) return false;
  return e.properties.some((p) =>
    (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
    && ts.isIdentifier(p.name)
    && p.name.text === 'provenance');
}

function delegatedCallbackBody(expr: ts.Expression | undefined): ts.Node | null {
  if (!expr) return null;
  const e = unwrap(expr);
  if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || !DELEGATING_CALLS.has(e.expression.text)) return null;
  const cb = e.arguments[0];
  return cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) ? cb.body : null;
}

interface ReturnSite { fn: string; line: number; text: string; ok: boolean }

/** Every return whose nearest enclosing function is `owner` (nested callbacks other than the delegation are skipped). */
function collectReturns(fnName: string, sf: ts.SourceFile, body: ts.Node, out: ReturnSite[]): void {
  const visit = (node: ts.Node): void => {
    if (node !== body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node)) {
      const delegated = delegatedCallbackBody(node.expression);
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (delegated) {
        collectReturns(fnName, sf, delegated, out);
      } else {
        out.push({
          fn: fnName,
          line,
          text: node.getText(sf).replace(/\s+/g, ' ').slice(0, 160),
          ok: !!node.expression && hasProvenanceProperty(node.expression),
        });
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
}

function inventory(): ReturnSite[] {
  const text = readFileSync(SOURCE_PATH, 'utf8');
  const sf = ts.createSourceFile(SOURCE_PATH, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: ReturnSite[] = [];
  const found = new Set<string>();
  ts.forEachChild(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body
      && (CHECKED_FUNCTIONS as readonly string[]).includes(node.name.text)) {
      found.add(node.name.text);
      collectReturns(node.name.text, sf, node.body, sites);
    }
  });
  expect([...found].sort(), 'every checked function still exists by name').toEqual([...CHECKED_FUNCTIONS].sort());
  return sites;
}

describe('commandQueue — every CommandResult return carries provenance (#12956 W02)', () => {
  it('finds the returns it is meant to check (the scan is not vacuous)', () => {
    const sites = inventory();
    const byFn = (fn: string) => sites.filter((s) => s.fn === fn).length;
    // no row, what the push answered, cancelled while waiting, the polled row.
    expect(byFn('dispatchPreparedCommand')).toBeGreaterThanOrEqual(4);
    // claim-time cancel, refresh refusal, undelivered interactive send, null.
    expect(byFn('claimAndPushCommand')).toBeGreaterThanOrEqual(4);
    // waitForCommandResult: the terminal row seen while polling, the row after the timeout write.
    expect(byFn('observeCommandResult')).toBeGreaterThanOrEqual(2);
    for (const fn of ['executeCommand', 'executeCommandWithSystemPrecheck', 'executeCommandWithCallerPrecheck']) {
      // the precheck refusal (the dispatch return is a call into dispatchPreparedCommand)
      expect(byFn(fn), fn).toBeGreaterThanOrEqual(1);
    }
  });

  it('every return in the dispatch phase sets `provenance`', () => {
    const sites = inventory();
    // An executeCommand* entry point's final `return dispatchPreparedCommand(...)`
    // hands back a result whose returns are all checked above.
    // The same holds for what the push answered; its `null` and
    // `'behind_older'` mean "poll the row".
    const missing = sites.filter((s) => !s.ok
      && !/^return dispatchPreparedCommand\(/.test(s.text)
      && !(s.fn === 'dispatchPreparedCommand' && s.text === 'return pushAnswer;')
      && !(s.fn === 'claimAndPushCommand' && ["return null;", "return 'behind_older';"].includes(s.text)));
    expect(missing.map((s) => `${s.fn} (commandQueue.ts:${s.line}): ${s.text}`)).toEqual([]);
  });
});

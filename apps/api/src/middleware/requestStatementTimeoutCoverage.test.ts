/**
 * Which request-long DB wraps carry the default per-statement limit.
 *
 * `withRequestDbAccessContext` applies `DB_REQUEST_STATEMENT_TIMEOUT_MS` so a
 * request statement that runs longer than the limit is cancelled and cannot
 * hold a pooled connection indefinitely. The behaviour is proven in
 * db/accessContextGucs.test.ts and requestStatementTimeout.integration.test.ts;
 * this file pins WHERE it is used, which no behavioural test can see because
 * each middleware suite mocks the DB module.
 *
 * Source-level on purpose, through the TypeScript AST, so a comment or string
 * naming the helper cannot stand in for the call.
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const read = (relativeToSrc: string): string =>
  readFileSync(new URL(`../${relativeToSrc}`, import.meta.url), 'utf8');

/** Every call in `file` to a function named `name`, as source positions. */
function callsTo(file: string, name: string): number[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      found.push(node.getStart(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The body of `app.onError(...)`'s handler in index.ts, as calls in source order. */
function onErrorCallNames(): string[] {
  const file = 'index.ts';
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let handler: ts.Node | undefined;
  const find = (node: ts.Node): void => {
    if (
      !handler
      && ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'onError'
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'app'
    ) {
      handler = node.arguments[0];
      return;
    }
    ts.forEachChild(node, find);
  };
  find(source);
  expect(handler, 'app.onError handler in index.ts').toBeDefined();
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) names.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(handler!);
  return names;
}

/** The middlewares that wrap a whole user-facing request in one transaction. */
const BOUNDED = [
  'middleware/auth.ts',
  'middleware/apiKeyAuth.ts',
  'middleware/bearerTokenAuth.ts',
  'middleware/partnerServicePrincipalMcpAuth.ts',
  'middleware/clientAiAuth.ts',
  'middleware/officeAddinTechAuth.ts',
  'routes/portal/auth.ts',
] as const;

/**
 * Device-authenticated fleet clients. Their request wraps are NOT bounded by
 * the request statement limit today. Adding it to either is a deliberate
 * decision with its own review, not a drive-by: update this list then.
 */
const NOT_BOUNDED = ['middleware/agentAuth.ts', 'middleware/helperAuth.ts'] as const;

describe('request statement limit coverage', () => {
  it.each(BOUNDED)('%s wraps the request in withRequestDbAccessContext', (file) => {
    expect(callsTo(file, 'withRequestDbAccessContext').length).toBeGreaterThan(0);
  });

  it.each(NOT_BOUNDED)('%s does not use withRequestDbAccessContext', (file) => {
    expect(read(file)).not.toMatch(/\bwithRequestDbAccessContext\b/);
  });

  it('index.ts maps a statement timeout in onError after the saturation check and before Sentry', () => {
    const calls = onErrorCallNames();
    const saturation = calls.indexOf('dbSaturationResponse');
    const statementTimeout = calls.indexOf('dbStatementTimeoutResponse');
    expect(saturation).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(saturation);
    expect(statementTimeout).toBeLessThan(calls.indexOf('captureException'));
  });
});

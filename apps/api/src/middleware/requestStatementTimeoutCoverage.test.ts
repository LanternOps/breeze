/**
 * Which request-long DB wraps carry the default per-statement limit.
 *
 * `withRequestDbAccessContext` and `withResolvedRequestDbAccessContext` apply
 * `DB_REQUEST_STATEMENT_TIMEOUT_MS`, so a request statement that runs longer
 * than the limit is cancelled and cannot hold a pooled connection
 * indefinitely. The behaviour is proven in db/accessContextGucs.test.ts and
 * requestStatementTimeout.integration.test.ts; this file pins WHERE the two
 * helpers are used, which no behavioural test can see because each middleware
 * suite mocks the DB module.
 *
 * Source-level on purpose, through the TypeScript AST, so a comment or string
 * naming a helper cannot stand in for (or be mistaken for) a use.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const REQUEST_HELPERS = ['withRequestDbAccessContext', 'withResolvedRequestDbAccessContext'] as const;

const read = (relativeToSrc: string): string => readFileSync(join(SRC, relativeToSrc), 'utf8');

function parse(relativeToSrc: string, text = read(relativeToSrc)): ts.SourceFile {
  return ts.createSourceFile(relativeToSrc, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** Names of every plain-identifier call under `node`, in source order. */
function callNames(node: ts.Node): string[] {
  const names: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) names.push(n.expression.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

const countCalls = (node: ts.Node, name: string): number => callNames(node).filter((n) => n === name).length;

/** True when `node` contains an identifier (not a comment or string) named one of `names`. */
function referencesIdentifier(node: ts.Node, names: readonly string[]): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && names.includes(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** The function declaration `name` in `source`. */
function functionNamed(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  expect(found, `function ${name} in ${source.fileName}`).toBeDefined();
  return found!;
}

/** The handler passed to `app.onError(...)` in index.ts. */
function onErrorHandler(): ts.Node {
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
  find(parse('index.ts'));
  expect(handler, 'app.onError handler in index.ts').toBeDefined();
  return handler!;
}

/** The middlewares that wrap a whole user-facing request in one transaction, and the helper each uses. */
const BOUNDED: ReadonlyArray<readonly [string, (typeof REQUEST_HELPERS)[number]]> = [
  ['middleware/auth.ts', 'withRequestDbAccessContext'],
  ['middleware/apiKeyAuth.ts', 'withRequestDbAccessContext'],
  ['middleware/bearerTokenAuth.ts', 'withRequestDbAccessContext'],
  ['middleware/partnerServicePrincipalMcpAuth.ts', 'withRequestDbAccessContext'],
  ['middleware/clientAiAuth.ts', 'withRequestDbAccessContext'],
  ['middleware/officeAddinTechAuth.ts', 'withRequestDbAccessContext'],
  ['routes/portal/auth.ts', 'withRequestDbAccessContext'],
  ['middleware/partnerApiAuth.ts', 'withResolvedRequestDbAccessContext'],
];

/**
 * Device-authenticated fleet clients. Their request wraps are NOT bounded by
 * the request statement limit today. Adding it to either is a deliberate
 * decision with its own review, not a drive-by: update this list then.
 */
const NOT_BOUNDED = ['middleware/agentAuth.ts', 'middleware/helperAuth.ts'] as const;

/** Every non-test TypeScript source under apps/api/src, relative to it. */
function nonTestSources(dir = SRC): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
      out.push(...nonTestSources(full));
    } else if (
      entry.isFile()
      && /\.tsx?$/.test(entry.name)
      && !/\.(test|spec)\.tsx?$/.test(entry.name)
      && !entry.name.endsWith('.d.ts')
    ) {
      out.push(relative(SRC, full).split('\\').join('/'));
    }
  }
  return out;
}

describe('request statement limit coverage', () => {
  it.each(BOUNDED)('%s wraps the request in %s exactly once', (file, helper) => {
    const source = parse(file);
    expect(countCalls(source, helper)).toBe(1);
    for (const other of REQUEST_HELPERS.filter((h) => h !== helper)) {
      expect(countCalls(source, other), `${file} must not also call ${other}`).toBe(0);
    }
  });

  it('clientAiAuth.ts keeps its second, policy-read wrap as plain withDbAccessContext', () => {
    expect(countCalls(parse('middleware/clientAiAuth.ts'), 'withDbAccessContext')).toBe(1);
  });

  it('withAuthDbAccessContext (also used by background workers) is not bounded', () => {
    const fn = functionNamed(parse('middleware/auth.ts'), 'withAuthDbAccessContext');
    expect(countCalls(fn, 'withDbAccessContext')).toBe(1);
    expect(referencesIdentifier(fn, REQUEST_HELPERS)).toBe(false);
  });

  it.each(NOT_BOUNDED)('%s does not use either request helper', (file) => {
    expect(referencesIdentifier(parse(file), REQUEST_HELPERS)).toBe(false);
  });

  it('no other non-test source references a request helper', () => {
    const allowed = new Set(['db/index.ts', ...BOUNDED.map(([file]) => file)]);
    const offenders = nonTestSources()
      .filter((file) => !allowed.has(file))
      .filter((file) => {
        const text = read(file);
        // Cheap pre-filter; the AST decides (comments and strings do not count).
        if (!REQUEST_HELPERS.some((helper) => text.includes(helper))) return false;
        return referencesIdentifier(parse(file, text), REQUEST_HELPERS);
      });
    expect(offenders).toEqual([]);
  });

  it('index.ts maps a statement timeout in onError after the saturation check and before Sentry', () => {
    const calls = callNames(onErrorHandler());
    const saturation = calls.indexOf('dbSaturationResponse');
    const statementTimeout = calls.indexOf('dbStatementTimeoutResponse');
    expect(saturation).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(saturation);
    expect(statementTimeout).toBeLessThan(calls.indexOf('captureException'));
  });
});

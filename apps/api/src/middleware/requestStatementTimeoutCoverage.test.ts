/**
 * Where the default per-statement limit for user-facing requests comes from,
 * and where it deliberately does not reach.
 *
 * Two mechanisms carry `DB_REQUEST_STATEMENT_TIMEOUT_MS`:
 *
 * - The explicit helpers `withRequestDbAccessContext` and
 *   `withResolvedRequestDbAccessContext`, used by the middlewares that wrap a
 *   whole user-facing request in one transaction.
 * - The request statement budget (`db/requestStatementBudget.ts`), entered by
 *   the same middlewares around the authenticated part of the request (both
 *   the request-long transaction and the routes that open their own database
 *   contexts) and read by the openers of a fresh non-system transaction.
 *
 * The behaviour is proven in db/accessContextGucs.test.ts,
 * db/requestStatementTimeoutNesting.test.ts, db/requestStatementBudget.test.ts
 * and the integration tests; this file pins WHERE each piece is used, which no
 * behavioural test can see because each middleware suite mocks the DB module.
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
const BUDGET_ENTRY = 'runWithRequestStatementBudget';
const BUDGET_READ = 'getRequestStatementBudgetMs';
const BUDGET_EXIT = 'runDetachedFromRequest';
const BUDGET_IDENTIFIERS = [BUDGET_ENTRY, BUDGET_READ, BUDGET_EXIT] as const;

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

/** Every plain-identifier call to `name` under `node`. */
function callsNamed(node: ts.Node, name: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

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

/** The initializer of the top-level `const name = …` in `source`. */
function constInitializer(source: ts.SourceFile, name: string): ts.Expression {
  let found: ts.Expression | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
      found = n.initializer;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  expect(found, `const ${name} in ${source.fileName}`).toBeDefined();
  return found!;
}

/** True when `inner` lies inside one of the ARGUMENTS of a call to `wrapper` (any depth). */
function isInsideCallArgument(inner: ts.Node, wrapper: string): boolean {
  for (let node: ts.Node | undefined = inner.parent, child: ts.Node = inner; node; child = node, node = node.parent) {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === wrapper
      && node.arguments.some((arg) => arg === child)
    ) {
      return true;
    }
  }
  return false;
}

/** The function declaration, method or constructor (`'constructor'`) named `name` in `source`. */
function declarationNamed(source: ts.SourceFile, name: string): ts.Node {
  let found: ts.Node | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      (name === 'constructor' && ts.isConstructorDeclaration(n))
      || ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined && n.name.getText() === name)
    ) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  expect(found, `${name} in ${source.fileName}`).toBeDefined();
  return found!;
}

/** Every call under `node` whose callee is written exactly `callee` (e.g. `task.run`, `this.foo`, `bar`). */
function callsWithCallee(node: ts.Node, callee: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText() === callee) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/** Every `….get(MCP_SKIP_AMBIENT_DB_CONTEXT_KEY)` call under `node`. */
function mcpSkipChecks(node: ts.Node): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n)
      && ts.isPropertyAccessExpression(n.expression)
      && n.expression.name.text === 'get'
      && n.arguments.length === 1
      && ts.isIdentifier(n.arguments[0]!)
      && (n.arguments[0] as ts.Identifier).text === 'MCP_SKIP_AMBIENT_DB_CONTEXT_KEY'
    ) {
      out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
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
 * Exactly the files that enter the request statement budget: the same eight
 * user-facing middlewares, on both branches of their decision (the
 * request-long transaction and the self-managed / MCP-skip continuation; the
 * partner API for reads and writes).
 */
const BUDGET_ENTRY_FILES = BOUNDED.map(([file]) => file).sort();

/**
 * Device-authenticated fleet clients. Neither their request wraps nor their
 * self-managed routes carry the request statement limit. Adding it to either
 * is a deliberate decision with its own review, not a drive-by: update this
 * list then.
 */
const NOT_BOUNDED = ['middleware/agentAuth.ts', 'middleware/helperAuth.ts'] as const;

/**
 * Exactly the files that detach work from the request statement budget, and
 * why. Each is work started during a request that is independent of its
 * response and may outlive it.
 */
const DETACHED: Readonly<Record<string, string>> = {
  // Deferred after-exit / after-commit work (startAfterContextExitTask).
  'db/index.ts': 'work deferred until the request transaction has settled',
  // The AI chat turn processor (reused across turns from different callers)
  // and the session eviction timer and its expiry writes. AI chat turn tool
  // calls therefore carry no request limit in this change, deliberately:
  // carrying a per-turn limit is a separate change.
  'services/streamingSessionManager.ts': 'AI chat turn processor, eviction timer and expiry writes',
  'services/wisp/turnEnd.ts': 'post-turn work after the turn has ended',
  'routes/officeAddin/tickets.ts': 'late settlement of a draft the response already gave up on',
  'routes/portal/agreements.ts': 'post-commit notification and signed-copy delivery',
  // Not awaited so a slow mail provider cannot lengthen the forgot-password
  // answer for the addresses that get a mail; the send opens its own access.
  'routes/portal/auth.ts': 'password-reset mail send that may outlive the answer',
  'services/trustPage/servingSet.ts': 'serving-set self-heal rebuild',
};

/**
 * Every explicit `statementTimeoutMs: 0` in non-test source (it turns the
 * request limit off for that transaction), with its reason. Expected: none.
 */
const EXPLICIT_ZERO_STATEMENT_TIMEOUT: Readonly<Record<string, string>> = {};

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

/** Non-test sources whose AST calls `name` (comments and strings do not count). */
function filesCalling(name: string): string[] {
  return nonTestSources()
    .filter((file) => {
      const text = read(file);
      if (!text.includes(name)) return false;
      return countCalls(parse(file, text), name) > 0;
    })
    .sort();
}

/** `statementTimeoutMs: 0` property assignments under `node`. */
function explicitZeroStatementTimeouts(node: ts.Node): number {
  let count = 0;
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n)
      && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))
      && n.name.text === 'statementTimeoutMs'
      && ts.isNumericLiteral(n.initializer)
      && Number(n.initializer.text) === 0
    ) {
      count += 1;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return count;
}

describe('request statement limit coverage', () => {
  describe('explicit request helpers', () => {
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

    it('withAuthDbAccessContext (also used by background workers) passes no explicit limit', () => {
      // Inside a user-facing request it carries the request statement budget
      // (it opens a fresh transaction through runOutsideDbContext); a
      // background worker replaying an AuthContext carries none.
      const fn = functionNamed(parse('middleware/auth.ts'), 'withAuthDbAccessContext');
      expect(countCalls(fn, 'withDbAccessContext')).toBe(1);
      expect(referencesIdentifier(fn, REQUEST_HELPERS)).toBe(false);
      expect(referencesIdentifier(fn, BUDGET_IDENTIFIERS)).toBe(false);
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
  });

  describe('request statement budget', () => {
    it('exactly the eight user-facing middlewares enter it', () => {
      expect(filesCalling(BUDGET_ENTRY)).toEqual(BUDGET_ENTRY_FILES);
    });

    it.each(BUDGET_ENTRY_FILES)('%s enters it with getDbRequestStatementTimeoutMs()', (file) => {
      for (const call of callsNamed(parse(file), BUDGET_ENTRY)) {
        const [ms] = call.arguments;
        expect(
          ms && ts.isCallExpression(ms) && ts.isIdentifier(ms.expression) && ms.expression.text,
          `${file}: ${BUDGET_ENTRY} must be given getDbRequestStatementTimeoutMs()`,
        ).toBe('getDbRequestStatementTimeoutMs');
      }
    });

    it.each(BOUNDED)('%s runs its request-long wrap (%s) inside it', (file, helper) => {
      for (const call of callsNamed(parse(file), helper)) {
        expect(isInsideCallArgument(call, BUDGET_ENTRY), `${file}: ${helper} inside ${BUDGET_ENTRY}`).toBe(true);
      }
    });

    /**
     * The other branch of each decision: the check that sends a request past
     * the request-long wrap (a self-managed route, an MCP self-managed tool
     * call) is made inside the budget too, so that continuation carries it.
     */
    // #8840: each exported middleware is a one-line pool-lane wrapper; its body
    // (and so every decision) lives in `<name>OnPoolLane`.
    const SKIP_BRANCH: ReadonlyArray<readonly [string, (source: ts.SourceFile) => ts.Node[]]> = [
      ['middleware/auth.ts', (s) => callsNamed(s, 'isSelfManagedDbContextRoute')],
      ['middleware/clientAiAuth.ts', (s) => callsNamed(functionNamed(s, 'clientAiAuthMiddlewareOnPoolLane'), 'isSelfManagedDbContextRoute')],
      // Every authenticated continuation, the inactive-account sign-out included.
      ['routes/portal/auth.ts', (s) => [
        ...callsNamed(s, 'isSelfManagedDbContextRoute'),
        ...callsNamed(functionNamed(s, 'portalAuthMiddlewareOnPoolLane'), 'next'),
      ]],
      ...(['middleware/apiKeyAuth.ts', 'middleware/bearerTokenAuth.ts', 'middleware/partnerServicePrincipalMcpAuth.ts'] as const)
        .map((file) => [file, (s: ts.SourceFile) => mcpSkipChecks(s)] as const),
      // Reads and writes: every continuation of the partner API middleware.
      ['middleware/partnerApiAuth.ts', (s) => callsNamed(functionNamed(s, 'partnerApiAuthMiddlewareOnPoolLane'), 'next')],
    ];

    it.each(SKIP_BRANCH)('%s makes its skip-the-wrap decision (or continuation) inside it', (file, find) => {
      const nodes = find(parse(file));
      expect(nodes.length, `${file}: the branch exists`).toBeGreaterThan(0);
      for (const node of nodes) {
        expect(isInsideCallArgument(node, BUDGET_ENTRY), `${file}: branch inside ${BUDGET_ENTRY}`).toBe(true);
      }
    });

    it('every entering file except the Office add-in (which has no skip branch) is covered above', () => {
      expect(SKIP_BRANCH.map(([file]) => file).sort()).toEqual(
        BUDGET_ENTRY_FILES.filter((file) => file !== 'middleware/officeAddinTechAuth.ts'),
      );
    });

    it.each(NOT_BOUNDED)('%s does not use the request statement budget', (file) => {
      const source = parse(file);
      expect(referencesIdentifier(source, BUDGET_IDENTIFIERS)).toBe(false);
      expect(read(file).includes('requestStatementBudget')).toBe(false);
    });

    it('exactly the listed files detach work from it', () => {
      expect(filesCalling(BUDGET_EXIT)).toEqual(Object.keys(DETACHED).sort());
    });

    /**
     * Each detached site, pinned at the exact work it detaches: the named call
     * (inside the named function or method) must sit inside the argument of
     * `runDetachedFromRequest`, so moving the exit elsewhere in the same file
     * fails here.
     */
    const DETACHED_SITES: ReadonlyArray<readonly [file: string, scope: string | null, callee: string, what: string]> = [
      ['db/index.ts', 'startAfterContextExitTask', 'task.run', 'deferred after-exit / after-commit work'],
      ['services/streamingSessionManager.ts', null, 'this.runBackgroundProcessor', 'the AI chat turn processor start'],
      ['services/streamingSessionManager.ts', 'constructor', 'setInterval', 'the session eviction timer'],
      ['services/streamingSessionManager.ts', 'markSessionsExpired', 'dbWriteExpectingRows', 'the session expiry writes'],
      ['services/wisp/turnEnd.ts', 'scheduleWispTurnEndAfterDone', 'scheduleDetached', 'post-turn work'],
      ['routes/officeAddin/tickets.ts', null, 'draftPromise.then', 'late draft settlement'],
      ['routes/portal/agreements.ts', 'fireAndForget', 'work', 'agreement notification and signed-copy delivery'],
      ['routes/portal/auth.ts', null, 'emailService.sendPasswordReset', 'the password-reset mail send'],
      ['services/trustPage/servingSet.ts', 'scheduleServingSetRebuild', 'rebuildServingSetFromDb', 'the serving-set self-heal rebuild'],
    ];

    it.each(DETACHED_SITES)('%s detaches exactly at %s → %s() (%s)', (file, scope, callee, _what) => {
      const source = parse(file);
      const root = scope === null ? source : declarationNamed(source, scope);
      const calls = callsWithCallee(root, callee);
      expect(calls.length, `${file}: ${callee}() in ${scope ?? 'the file'}`).toBeGreaterThan(0);
      for (const call of calls) {
        expect(isInsideCallArgument(call, BUDGET_EXIT), `${file}: ${callee}() inside ${BUDGET_EXIT}`).toBe(true);
      }
    });

    it('every file that detaches has its sites pinned above', () => {
      expect([...new Set(DETACHED_SITES.map(([file]) => file))].sort()).toEqual(Object.keys(DETACHED).sort());
    });

    it('scheduleDetached (the Wisp post-turn body) is only ever called through the detached entry point', () => {
      expect(countCalls(parse('services/wisp/turnEnd.ts'), 'scheduleDetached')).toBe(1);
    });

    it('the AI chat turn processor starts detached from it, so its tool calls carry no request limit', () => {
      const source = parse('services/streamingSessionManager.ts');
      const starts: ts.CallExpression[] = [];
      const visit = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n)
          && ts.isPropertyAccessExpression(n.expression)
          && n.expression.name.text === 'runBackgroundProcessor'
        ) {
          starts.push(n);
        }
        ts.forEachChild(n, visit);
      };
      visit(source);
      expect(starts).toHaveLength(1);
      expect(isInsideCallArgument(starts[0]!, BUDGET_EXIT)).toBe(true);
    });

    it('the legacy MCP 202 path keeps it: the deferred dispatchAndAudit executes the caller\'s own tool call', () => {
      const source = parse('routes/mcpServer.ts');
      const voided: ts.Node[] = [];
      const visit = (n: ts.Node): void => {
        if (ts.isVoidExpression(n) && callNames(n).includes('dispatchAndAudit')) voided.push(n);
        ts.forEachChild(n, visit);
      };
      visit(source);
      expect(voided).toHaveLength(1);
      expect(referencesIdentifier(source, BUDGET_IDENTIFIERS)).toBe(false);
    });

    it('runOutsideDbContext does not touch it', () => {
      const fn = constInitializer(parse('db/index.ts'), 'runOutsideDbContext');
      expect(referencesIdentifier(fn, BUDGET_IDENTIFIERS)).toBe(false);
    });

    it('db/index.ts reads it only in effectiveStatementTimeoutMs, never in applyAccessContextGucs', () => {
      const source = parse('db/index.ts');
      expect(countCalls(source, BUDGET_READ)).toBe(1);
      expect(countCalls(functionNamed(source, 'effectiveStatementTimeoutMs'), BUDGET_READ)).toBe(1);
      expect(referencesIdentifier(functionNamed(source, 'applyAccessContextGucs'), [BUDGET_READ, 'effectiveStatementTimeoutMs'])).toBe(false);
    });

    it('the budget module imports nothing from db/index.ts, which does not re-export it', () => {
      const budget = parse('db/requestStatementBudget.ts');
      const imports = budget.statements
        .filter(ts.isImportDeclaration)
        .map((d) => (d.moduleSpecifier as ts.StringLiteral).text);
      expect(imports).toEqual(['node:async_hooks']);
      const reexports = parse('db/index.ts').statements.filter(
        (s) => ts.isExportDeclaration(s) && s.moduleSpecifier && (s.moduleSpecifier as ts.StringLiteral).text.includes('requestStatementBudget'),
      );
      expect(reexports).toEqual([]);
    });

    it('no non-test source turns the limit off with an explicit statementTimeoutMs: 0 unless it is pinned here', () => {
      const found: Record<string, number> = {};
      for (const file of nonTestSources()) {
        const text = read(file);
        if (!text.includes('statementTimeoutMs')) continue;
        const count = explicitZeroStatementTimeouts(parse(file, text));
        if (count > 0) found[file] = count;
      }
      expect(Object.keys(found).sort()).toEqual(Object.keys(EXPLICIT_ZERO_STATEMENT_TIMEOUT).sort());
    });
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

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { isSelfManagedDbContextRoute } from '../middleware/selfManagedDbContextRoutes';

/**
 * Contract: a route that waits 30 s or longer for a device's answer holds no
 * request transaction meanwhile. A database with an
 * `idle_in_transaction_session_timeout` ends the connection during the wait, and
 * the caller gets a plain 500 for something the device may have done.
 *
 * Every call of a wait function below `routes/` is read from the syntax tree:
 * the route it stands in, and its longest wait. That route must be in
 * `middleware/selfManagedDbContextRoutes.ts`, or in STILL_IN_TRANSACTION with
 * its wait and a reason. What cannot be read (a file without a mount path, a
 * call outside a route, a computed timeout) fails, and is never skipped.
 *
 * A listed route must also really wait with nothing held: not inside the callback
 * of a database context, and with a function that opens a context for its own
 * checks.
 *
 * Not seen: a wait behind a function of a service, which the route only calls.
 * The services that AI tools use have their own contract
 * (services/aiTools.deviceWaitContext.contract.test.ts). A call in a loop counts once.
 */

const WAIT_LIMIT_MS = 30_000;
/** `executeCommand` and its siblings, when no `timeoutMs` is given. */
const DEFAULT_WAIT_MS = 30_000;

const WAIT_FUNCTIONS = new Set([
  'executeCommand', 'executeCommandWithSystemPrecheck', 'executeCommandWithCallerPrecheck',
  'waitForCommandResult', 'executeWrite',
]);
/** The wrapper itself, which passes on the timeout of the route that calls it. */
const WRAPPERS = new Set(['systemTools/deviceWrite.ts']);

/** Where the router of a file is mounted (index.ts, routes/backup/index.ts, routes/systemTools/index.ts). */
const MOUNTS: ReadonlyArray<[prefix: string, mount: string]> = [
  ['backup/hyperv.ts', '/api/v1/backup/hyperv'],
  ['backup/mssql.ts', '/api/v1/backup'],
  ['backup/vss.ts', '/api/v1/backup/vss'],
  ['devices/', '/api/v1/devices'],
  ['systemTools/', '/api/v1/system-tools'],
];

const TOOLS = '/api/v1/system-tools/devices/:deviceId';
const ONE_WAIT = 'a single wait of at most 30 s';
const READ_THEN_WRITE = 'a read and a write of 30 s each; the registry routes are changed on their own';

const STILL_IN_TRANSACTION: Readonly<Record<string, { waitMs: number; why: string }>> = {
  'GET /api/v1/backup/vss/status/:deviceId': { waitMs: 30_000, why: ONE_WAIT },
  'POST /api/v1/devices/:id/collect-boot-metrics': { waitMs: 30_000, why: ONE_WAIT },
  'POST /api/v1/devices/:id/startup-items/:itemName/disable': { waitMs: 30_000, why: ONE_WAIT },
  'POST /api/v1/devices/:id/startup-items/:itemName/enable': { waitMs: 30_000, why: ONE_WAIT },
  'POST /api/v1/devices/:id/diagnose': { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/eventlogs`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/eventlogs/:name`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/eventlogs/:name/events`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/eventlogs/:name/events/:recordId`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/registry/keys`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/registry/values`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/registry/value`]: { waitMs: 30_000, why: ONE_WAIT },
  [`PUT ${TOOLS}/registry/value`]: { waitMs: 60_000, why: READ_THEN_WRITE },
  [`DELETE ${TOOLS}/registry/value`]: { waitMs: 60_000, why: READ_THEN_WRITE },
  [`POST ${TOOLS}/registry/key`]: { waitMs: 30_000, why: ONE_WAIT },
  [`DELETE ${TOOLS}/registry/key`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/services`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/services/:name`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/services/:name/start`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/services/:name/stop`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/services/:name/restart`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/tasks`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/tasks/:path`]: { waitMs: 30_000, why: ONE_WAIT },
  [`GET ${TOOLS}/tasks/:path/history`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/tasks/:path/run`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/tasks/:path/enable`]: { waitMs: 30_000, why: ONE_WAIT },
  [`POST ${TOOLS}/tasks/:path/disable`]: { waitMs: 30_000, why: ONE_WAIT },
};

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

/** They need a context of the caller around them, which a listed route does not have. */
const NEEDS_CONTEXT = new Set(['executeCommand', 'executeWrite']);
const CONTEXT_FUNCTION = /^with\w*(?:DbAccessContext|DbTransaction)$|^transaction$/;

type Finding = { route: string; waitMs: number } | { problem: string };

/** The longest value of an expression made of number literals, `a ? b : c` and constants; null when it is anything else. */
function longest(node: ts.Expression, from: ts.Node): number | null {
  if (ts.isParenthesizedExpression(node)) return longest(node.expression, from);
  if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ''));
  if (ts.isConditionalExpression(node)) {
    const [yes, no] = [longest(node.whenTrue, from), longest(node.whenFalse, from)];
    return yes === null || no === null ? null : Math.max(yes, no);
  }
  if (ts.isIdentifier(node)) {
    for (let scope: ts.Node | undefined = from; scope; scope = scope.parent) {
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        const found = statement.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === node.text);
        if (found?.initializer) return longest(found.initializer, scope);
      }
    }
  }
  return null;
}

function waitOf(call: ts.CallExpression, name: string): number | null {
  if (name === 'waitForCommandResult') return call.arguments[1] ? longest(call.arguments[1], call) : DEFAULT_WAIT_MS;
  const at = name === 'executeCommandWithCallerPrecheck' ? 4 : 3;
  const options = call.arguments[at];
  if (!options) return DEFAULT_WAIT_MS;
  if (!ts.isObjectLiteralExpression(options) || options.properties.some(ts.isSpreadAssignment)) return null;
  const property = options.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === 'timeoutMs');
  if (!property) return DEFAULT_WAIT_MS;
  if (ts.isShorthandPropertyAssignment(property)) return longest(property.name, call);
  return ts.isPropertyAssignment(property) ? longest(property.initializer, call) : null;
}

/** `METHOD /path` of the `router.method('/path', …)` call that a node stands in. */
function routeOf(node: ts.Node): { method: string; path: string; call: ts.Node } | null {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) continue;
    const [path] = at.arguments;
    if (!HTTP_METHODS.has(at.expression.name.text) || !path || !ts.isStringLiteralLike(path) || !path.text.startsWith('/')) continue;
    return { method: at.expression.name.text.toUpperCase(), path: path.text, call: at };
  }
  return null;
}

const nameOf = (call: ts.CallExpression): string =>
  ts.isIdentifier(call.expression) ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '';

const isInsideContext = (node: ts.Node): boolean => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && CONTEXT_FUNCTION.test(nameOf(at))) return true;
  }
  return false;
};

/** The longest way through a node: its waits added up, and of two branches the longer one. */
function total(node: ts.Node, waits: ReadonlyMap<ts.Node, number>): number {
  const branches = ts.isIfStatement(node) ? [node.expression, node.thenStatement, node.elseStatement]
    : ts.isConditionalExpression(node) ? [node.condition, node.whenTrue, node.whenFalse] : null;
  if (branches) {
    const [first, yes, no] = branches.map((branch) => (branch ? total(branch, waits) : 0)) as [number, number, number];
    return first + Math.max(yes, no);
  }
  let sum = waits.get(node) ?? 0;
  ts.forEachChild(node, (child) => { sum += total(child, waits); });
  return sum;
}

function scan(file: string, source: string): Finding[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const waits = new Map<ts.Node, number>();
  const handlers = new Map<ts.Node, string>();
  const problems: Finding[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (ts.isImportSpecifier(node) && node.propertyName && WAIT_FUNCTIONS.has(node.propertyName.text)) {
      problems.push({ problem: `${file}: imports ${node.propertyName.text} under another name` });
    }
    if (!ts.isCallExpression(node)) return;
    const name = nameOf(node);
    if (!WAIT_FUNCTIONS.has(name)) return;
    const where = `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${name}`;
    const route = routeOf(node);
    const mount = MOUNTS.find(([prefix]) => file.startsWith(prefix))?.[1];
    const waitMs = waitOf(node, name);
    if (!route) problems.push({ problem: `${where}: not inside a route handler` });
    else if (mount === undefined) problems.push({ problem: `${where}: add the mount path of this file to MOUNTS` });
    else if (waitMs === null) problems.push({ problem: `${where}: timeoutMs cannot be read` });
    else {
      const key = `${route.method} ${mount}${route.path}`;
      waits.set(node, waitMs);
      handlers.set(route.call, key);
      if (isListed(key) && isInsideContext(node)) problems.push({ problem: `${where}: waits inside a database context` });
      const opensItsOwn = !NEEDS_CONTEXT.has(name) || (name === 'executeWrite' && node.arguments.length >= 5);
      if (isListed(key) && !opensItsOwn) problems.push({ problem: `${where}: checks the device without a database context` });
    }
  };
  visit(tree);
  return [...[...handlers].map(([call, route]) => ({ route, waitMs: total(call, waits) })), ...problems];
}

const isListed = (route: string): boolean => {
  const [method, path] = route.split(' ') as [string, string];
  const concrete = path.replace(/:[A-Za-z]+/g, '816d5ec0-1111-4222-8333-444455556666');
  // Hono answers HEAD with the GET handler.
  return (method === 'GET' ? ['GET', 'HEAD'] : [method]).every((m) => isSelfManagedDbContextRoute(m, concrete));
};

function violations(findings: Finding[]): string[] {
  return findings.flatMap((finding) => {
    if ('problem' in finding) return [finding.problem];
    if (finding.waitMs < WAIT_LIMIT_MS || isListed(finding.route)) return [];
    const known = STILL_IN_TRANSACTION[finding.route];
    if (known && finding.waitMs <= known.waitMs) return [];
    return [`${finding.route} waits up to ${finding.waitMs} ms inside the request transaction`];
  });
}

function allFindings(): Finding[] {
  return readdirSync(__dirname, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.d.ts'))
    .map((path) => relative(__dirname, join(__dirname, path)))
    .filter((file) => !WRAPPERS.has(file))
    .flatMap((file) => {
      const source = readFileSync(join(__dirname, file), 'utf8');
      return [...WAIT_FUNCTIONS].some((name) => source.includes(name)) ? scan(file, source) : [];
    });
}

describe('contract: a route that waits for a device holds no request transaction', () => {
  const findings = allFindings();

  it('every wait of 30 s or longer is in a self-managed route, or allowed with a reason', () => {
    expect(violations(findings)).toEqual([]);
  });

  it('allows only routes that still wait that long inside the transaction', () => {
    const waits = new Map(findings.flatMap((f) => ('route' in f ? [[f.route, f.waitMs] as const] : [])));
    expect(Object.entries(STILL_IN_TRANSACTION)
      .filter(([route, { waitMs }]) => waits.get(route) !== waitMs || isListed(route))
      .map(([route]) => route)).toEqual([]);
    for (const { why } of Object.values(STILL_IN_TRANSACTION)) expect(why.trim()).not.toBe('');
  });

  it('sees the routes that this contract is about', () => {
    const seen = findings.flatMap((f) => ('route' in f ? [`${f.route} ${f.waitMs}`] : []));
    expect(seen).toEqual(expect.arrayContaining([
      'POST /api/v1/backup/hyperv/checkpoints/:deviceId/:vmId 120000',
      'POST /api/v1/backup/mssql/discover/:deviceId 60000',
      `GET ${TOOLS}/processes 60000`,
      `POST ${TOOLS}/files/upload 120000`, // the longer branch of a computed timeout
    ]));
  });

  describe('finds', () => {
    const route = (body: string, path = '/slow/:id') => `r.post('${path}', auth, async (c) => { ${body} });`;
    const check = (source: string, file = 'devices/x.ts') => violations(scan(file, source));

    it.each([
      ['a long wait', route('await executeCommand(id, T, {}, { timeoutMs: 60_000 });'), /waits up to 60000 ms/],
      ['a wait without a timeout', route('await executeCommand(id, T);'), /waits up to 30000 ms/],
      ['two short waits in a row', route('await executeCommand(id, T, {}, { timeoutMs: 15000 }); await executeWrite(id, T, {}, { timeoutMs: 15000 });'), /waits up to 30000 ms/],
      ['a constant', `const WAIT = 45000; ${route('await executeCommand(id, T, {}, { timeoutMs: WAIT });')}`, /waits up to 45000 ms/],
      ['a direct wait on the result', route('await waitForCommandResult(id, 60000);'), /waits up to 60000 ms/],
      ['a timeout that it cannot read', route('await executeCommand(id, T, {}, { timeoutMs: ask() });'), /cannot be read/],
      ['options that it cannot read', route('await executeCommand(id, T, {}, options);'), /cannot be read/],
      ['a wait in a helper of the file', 'async function f() { await executeCommand(id, T); }', /not inside a route handler/],
    ])('%s', (_name, source, message) => {
      expect(check(source)).toEqual([expect.stringMatching(message)]);
    });

    it('a wait in a listed route that holds a context, or that has none for its checks', () => {
      const listed = (body: string) => route(body, '/:id/filesystem/cleanup-execute');
      const held = 'executeCommandWithCallerPrecheck(id, T, {}, ctx, { timeoutMs: 60000 })';
      expect(check(listed(`await withAuthDbAccessContext(auth, async () => ${held});`)))
        .toEqual([expect.stringMatching(/waits inside a database context/)]);
      expect(check(listed('await executeCommand(id, T);'))).toEqual([expect.stringMatching(/without a database context/)]);
      expect(check(listed('await executeWrite(id, T, {}, { timeoutMs: 60000 });'))).toEqual([expect.stringMatching(/without a database context/)]);
      expect(check(listed(`await ${held}; await executeWrite(id, T, {}, { timeoutMs: 60000 }, ctx);`))).toEqual([]);
    });

    it('a wait function under another name', () => {
      expect(check("import { executeCommand as run } from '../../services/commandQueue';"))
        .toEqual([expect.stringMatching(/under another name/)]);
    });

    it('a file that it does not know', () => {
      expect(check(route('await executeCommand(id, T);'), 'other.ts')).toEqual([expect.stringMatching(/add the mount path/)]);
    });

    it('nothing in a short wait, in a listed route, or in a comment', () => {
      expect(check(route('await executeCommand(id, T, {}, { timeoutMs: 15000 });'))).toEqual([]);
      expect(check(route('await executeCommandWithSystemPrecheck(id, T, {}, { timeoutMs: 60000 });', '/:id/filesystem/cleanup-execute'))).toEqual([]);
      expect(check(route('if (x) await executeCommand(id, T, {}, { timeoutMs: 15000 }); else await executeCommand(id, U, {}, { timeoutMs: 15000 });'))).toEqual([]);
      expect(check(route('// await executeCommand(id, T);'))).toEqual([]);
    });
  });
});

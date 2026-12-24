// apps/api/src/services/commandResultDispatch.contract.test.ts
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * #14401 (#13656 W2e): a command the API sends to an agent because of a command
 * result goes out only after the transaction that recorded the result has
 * committed, with no DB context held. Inside one, the relay to another API
 * process refuses it (services/agentCommandRelay.ts).
 *
 * This test walks the code from the two result paths and fails on every dispatch
 * it reaches that is not listed in REVIEWED. To add one, queue the command with
 * `deferDelivery` and return the delivery from the handler
 * (`followUpAfterCommit`, services/commandResultFollowUp.ts), then list it.
 *
 * The returned delivery (`deliver`) has one home too: it may only be handed to
 * `followUpAfterCommit`, or passed along under its own name on the way there.
 * Running it anywhere else, or giving it another name, fails.
 *
 * The walk is by name and over-approximates: a top-level declaration reaches
 * every top-level declaration it names, through static imports, re-exports and
 * `await import()`. It stops at a dispatch. What it cannot see is a function
 * looked up at run time; the event subscribers are the one case here, and
 * `publish` calls them outside any DB context (services/eventBus.ts).
 * That the listed ones behave is proven at run time by
 * commandResultFollowUps.integration.test.ts.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));

/** Where a result enters: the HTTP route and the socket path. */
const ROOTS = ['routes/agents/commands.ts#commandsRoutes', 'routes/agentWs.ts#processCommandResult'];

/**
 * Functions that write to an agent's socket, relay to it, or claim a row to do so,
 * and the one wrapper whose caller decides when it runs.
 */
const DISPATCHES: ReadonlySet<string> = new Set([
  'sendCommandToAgent', 'sendCommandToAgentOnce', 'writeCommandToLocalSocket', 'sendCommandToAgentAwaitResult',
  'dispatchCommandToAgent', 'dispatch', 'sendIfConnected', 'deliverAgentStop', 'deliverAgentStopUntilTaken',
  'dispatchDeviceCommand', 'dispatchDeviceCommandWithSystemPrecheck', 'dispatchScriptToDevice',
  'queueCommandForExecution', 'queueCommandForExecutionWithSystemPrecheck', 'queueBackupStopCommand',
  'executeCommand', 'executeCommandWithSystemPrecheck', 'executeCommandWithCallerPrecheck', 'executeReboot',
  'rearmIdempotentCommandForDelivery', 'claimPendingCommandForDelivery',
  'scheduleRebootWhenFinished',
]);

/** The continuation of a `deferDelivery` call, as the queue names it. Running it is the dispatch. */
const DELIVERY = 'deliver';
/** The one function it may be handed to, and the only place it is run. */
const DELIVERY_HELPER = 'followUpAfterCommit';

/** Work passed to these holds no DB context; work passed to the others holds one. */
const LEAVES_CONTEXT: ReadonlySet<string> = new Set(['runAfterDbContextCommit', 'runAfterDbContextExit', 'runOutsideDbContext']);
const OPENS_CONTEXT: ReadonlySet<string> = new Set([
  'withDbAccessContext', 'withSystemDbAccessContext', 'withSystemDbAccessContextIsolated', 'withDbTransaction', 'withDbTransactionIfHeld',
]);

/**
 * Every dispatch the result paths reach. `deferred`: the call passes a literal
 * `deferDelivery: true`, so it only writes the row. `escapes`: the call is written
 * inside work passed to one of LEAVES_CONTEXT. Both are checked at every call.
 * `by review`: no DB context is held there for the reason given, which this
 * test cannot see.
 */
const REVIEWED: Record<string, { how: 'deferred' | 'escapes' | 'by review'; why: string }> = {
  'services/commandResultHandlers.ts#handleApplyAuditPolicyBaselineResult -> queueCommandForExecution': {
    how: 'deferred', why: 'the collection that verifies an applied audit policy baseline',
  },
  'routes/agents/helpers.ts#handleFilesystemAnalysisCommandResult -> queueCommandForExecution': {
    how: 'deferred', why: 'the next scan of the chain',
  },
  'services/patchJobFinalizer.ts#handleInstallPatchesResult -> executeReboot': {
    how: 'deferred', why: 'the restart a patch install owes',
  },
  'services/patchJobFinalizer.ts#finalizePatchJobDevice -> executeReboot': {
    how: 'by review', why: 'reached through the cancel of an install command; only a terminal of kind `result` owes a restart',
  },
  'services/patchOutcomes/resultHandlers.ts#queueInterruptedVerify -> queueCommandForExecution': {
    how: 'deferred', why: 'the verify_packages an interrupted winget install owes, so the agent settles its snapshot (#14129)',
  },
  'services/commandResultFollowUp.ts#followUpAfterCommit -> deliver()': {
    how: 'escapes', why: 'the delivery of the four above, in the task started after the result commits',
  },
  'services/oemUpdates/results.ts#applyOemUpdateResult -> scheduleRebootWhenFinished': {
    how: 'escapes', why: 'the restart a vendor update run owes; it commits its row before the push',
  },
  'routes/agentWs.ts#processOrphanedCommandResult -> deliverAgentStopUntilTaken': {
    how: 'by review', why: 'leaves the context itself, and offers a stop not taken again from a timer; the late stop of a tunnel that has ended, where nothing was recorded',
  },
  'services/agentStopDelivery.ts#send -> dispatch': {
    how: 'by review', why: 'a refused stop is repeated from a timer set outside any context',
  },
  'routes/tunnelRelayState.ts#endUnattachedTunnel -> dispatchCommandToAgent': {
    how: 'escapes', why: 'the relay-state sweep timer, not the result',
  },
  'routes/tunnelRelayState.ts#endUnattachedTunnel -> deliverAgentStop': {
    how: 'by review', why: 'the relay-state sweep timer, not the result: leaves the context itself',
  },
};

interface Target { file: string; name: string }
interface Module {
  ast: ts.SourceFile;
  declarations: Map<string, ts.Node[]>;
  imports: Map<string, Target>;
  reexports: Map<string, Target>;
  stars: string[];
}
interface Dispatch { key: string; line: number; defers: boolean; escapes: boolean }
interface Stray { from: string; line: number; text: string }

const keyOf = ({ file, name }: Target) => `${file}#${name}`;

/** Walks the modules `read` returns (by path relative to `apps/api/src`) from `roots`. */
function reachedDispatches(roots: string[], read: (file: string) => string | undefined) {
  const modules = new Map<string, Module>();
  const unresolved: string[] = [];

  const resolveImport = (from: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return undefined;
    const base = relative('/', resolve('/', dirname(from), specifier)).split('\\').join('/');
    return [`${base}.ts`, `${base}/index.ts`].find((file) => read(file) !== undefined);
  };

  const load = (file: string): Module => {
    const known = modules.get(file);
    if (known) return known;
    const ast = ts.createSourceFile(file, read(file)!, ts.ScriptTarget.Latest, true);
    const module: Module = { ast, declarations: new Map(), imports: new Map(), reexports: new Map(), stars: [] };
    modules.set(file, module);
    const declare = (name: string, node: ts.Node) => {
      module.declarations.set(name, [...(module.declarations.get(name) ?? []), node]);
    };
    for (const statement of ast.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        const from = resolveImport(file, (statement.moduleSpecifier as ts.StringLiteral).text);
        if (!clause || clause.isTypeOnly || !from) continue;
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) module.imports.set(bindings.name.text, { file: from, name: '*' });
        else for (const spec of bindings?.elements ?? []) {
          if (!spec.isTypeOnly) module.imports.set(spec.name.text, { file: from, name: (spec.propertyName ?? spec.name).text });
        }
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const from = statement.moduleSpecifier
          ? resolveImport(file, (statement.moduleSpecifier as ts.StringLiteral).text)
          : file;
        if (!from) continue;
        if (!statement.exportClause) module.stars.push(from);
        else if (ts.isNamedExports(statement.exportClause)) {
          for (const spec of statement.exportClause.elements) {
            const name = (spec.propertyName ?? spec.name).text;
            if (from !== file || name !== spec.name.text) module.reexports.set(spec.name.text, { file: from, name });
          }
        }
      } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
        declare(statement.name.text, statement);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) declare(declaration.name.text, declaration);
        }
      } else if (ts.isExpressionStatement(statement)) {
        // `routes.post('/path', handler)` belongs to `routes`.
        let callee: ts.Expression = statement.expression;
        while (ts.isCallExpression(callee) || ts.isPropertyAccessExpression(callee)) callee = callee.expression;
        if (ts.isIdentifier(callee) && module.declarations.has(callee.text)) declare(callee.text, statement);
      }
    }
    return module;
  };

  /** The declarations an export of `file` named `name` stands for. */
  const declarationsOf = ({ file, name }: Target, seen = new Set<string>()): Target[] => {
    const key = keyOf({ file, name });
    if (seen.has(key)) return [];
    seen.add(key);
    const module = load(file);
    if (module.declarations.has(name)) return [{ file, name }];
    const via = module.reexports.get(name) ?? module.imports.get(name);
    if (via) return via.name === '*' ? [] : declarationsOf(via, seen);
    return module.stars.flatMap((star) => declarationsOf({ file: star, name }, seen));
  };

  const dispatches: Dispatch[] = [];
  /** Places that take a delivery out of the sight of this walk: it is renamed, or given to something other than the helper. */
  const strays: Stray[] = [];
  const visited = new Set<string>();
  const queue: Target[] = roots.map((root) => {
    const [file, name] = root.split('#') as [string, string];
    if (read(file) === undefined || !load(file).declarations.has(name)) throw new Error(`no such root: ${root}`);
    return { file, name };
  });

  for (let at = queue.shift(); at; at = queue.shift()) {
    const from = keyOf(at);
    if (visited.has(from)) continue;
    visited.add(from);
    const { file, name: self } = at;
    const module = load(file);
    const line = (node: ts.Node) => module.ast.getLineAndCharacterOfPosition(node.getStart(module.ast)).line + 1;
    /** Names bound by `const { x } = await import('…')` or `const ns = await import('…')`. */
    const local = new Map<string, Target>();

    const reach = (target: Target, node: ts.Node) => {
      for (const found of declarationsOf(target)) {
        if (!DISPATCHES.has(found.name)) {
          queue.push(found);
          continue;
        }
        const call = [node.parent, node.parent?.parent].find(
          (parent): parent is ts.CallExpression => !!parent && ts.isCallExpression(parent) && parent.expression.getEnd() === node.getEnd(),
        );
        // The name being bound; its calls are found on their own.
        if (!call && ts.isBindingElement(node.parent)) continue;
        dispatches.push({ key: `${from} -> ${found.name}`, line: line(node), defers: !!call && passesDeferDelivery(call), escapes: escapesContext(node) });
      }
    };

    /** What `await import()` is destructured or assigned to, or its `.then` callback's parameter. */
    const importBinding = (node: ts.CallExpression): ts.BindingName | undefined => {
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'then' && ts.isCallExpression(node.parent.parent)) {
        const callback = node.parent.parent.arguments[0];
        return callback && ts.isArrowFunction(callback) ? callback.parameters[0]?.name : undefined;
      }
      let { parent } = node;
      if (!ts.isAwaitExpression(parent)) return undefined;
      while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)) parent = parent.parent;
      if (ts.isPropertyAccessExpression(parent) && ts.isIdentifier(parent.name)) return parent.name;
      return ts.isVariableDeclaration(parent) ? parent.name : undefined;
    };

    const bindDynamicImports = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = node.arguments[0];
        const isPackage = !!specifier && ts.isStringLiteral(specifier) && !specifier.text.startsWith('.');
        const target = specifier && ts.isStringLiteral(specifier) ? resolveImport(file, specifier.text) : undefined;
        const binding = importBinding(node);
        if (target && binding && ts.isPropertyAccessExpression(binding.parent)) {
          // `(await import('…')).x`
          reach({ file: target, name: (binding as ts.Identifier).text }, binding);
        } else if (target && binding && ts.isObjectBindingPattern(binding)) {
          for (const element of binding.elements) {
            if (!ts.isIdentifier(element.name)) continue;
            const name = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text;
            local.set(element.name.text, { file: target, name });
          }
        } else if (target && binding && ts.isIdentifier(binding)) {
          local.set(binding.text, { file: target, name: '*' });
        } else if (!isPackage) unresolved.push(`${file}:${line(node)}`);
      }
      ts.forEachChild(node, bindDynamicImports);
    };

    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node)) return;
      const use = deliveryUse(node);
      if (use === 'run') dispatches.push({ key: `${from} -> ${DELIVERY}()`, line: line(node), defers: false, escapes: escapesContext(node) });
      if (use === 'stray') strays.push({ from, line: line(node), text: node.parent.getText(module.ast).split('\n')[0]! });
      if (ts.isIdentifier(node)) {
        const { parent } = node;
        const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
          || (ts.isPropertyAssignment(parent) && parent.name === node)
          || (ts.isBindingElement(parent) && parent.propertyName === node);
        if (!isPropertyName) {
          const imported = local.get(node.text) ?? module.imports.get(node.text);
          if (imported?.name === '*') {
            if (ts.isPropertyAccessExpression(parent)) reach({ file: imported.file, name: parent.name.text }, parent.name);
          } else if (imported) reach(imported, node);
          else if (node.text !== self && module.declarations.has(node.text)) reach({ file, name: node.text }, node);
        }
      }
      ts.forEachChild(node, visit);
    };

    for (const declaration of module.declarations.get(self)!) {
      bindDynamicImports(declaration);
      visit(declaration);
    }
  }
  return { dispatches, strays, unresolved, visited };
}

/**
 * What `node` does with a delivery, when it is one being read: runs it, keeps it
 * (under its own name, tests it, or hands it to the helper), or neither.
 */
function deliveryUse(node: ts.Node): 'run' | 'kept' | 'stray' | undefined {
  // `const { deliver: send } = queued` renames it.
  if (ts.isBindingElement(node)) {
    const renamed = node.propertyName && (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName))
      && node.propertyName.text === DELIVERY && !(ts.isIdentifier(node.name) && node.name.text === DELIVERY);
    return renamed ? 'stray' : undefined;
  }
  const isMember = (ts.isPropertyAccessExpression(node) && node.name.text === DELIVERY)
    || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === DELIVERY);
  if (!isMember) {
    if (!ts.isIdentifier(node) || node.text !== DELIVERY) return undefined;
    const { parent } = node;
    // A name being declared, or the `deliver` of a member or a property, which is judged there.
    if ((ts.isPropertyAccessExpression(parent) && parent.name === node)
      || ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertySignature(parent)) && parent.name === node)
      || ts.isBindingElement(parent)) return undefined;
    if (ts.isShorthandPropertyAssignment(parent)) return 'kept';
  }
  let at: ts.Node = node;
  while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isAsExpression(at.parent)) at = at.parent;
  const { parent } = at;
  if (ts.isCallExpression(parent) && parent.expression === at) return 'run';
  // `deliver.call(…)`, `deliver.bind(…)`.
  if (ts.isPropertyAccessExpression(parent) && parent.expression === at) return 'stray';
  if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) && parent.initializer === at
    && ts.isIdentifier(parent.name) && parent.name.text === DELIVERY) return 'kept';
  if (ts.isPrefixUnaryExpression(parent) || (ts.isIfStatement(parent) && parent.expression === at)
    || (ts.isConditionalExpression(parent) && parent.condition === at)) return 'kept';
  return 'stray';
}

/** Of the context helpers `node` is written inside, the innermost leaves the context. */
function escapesContext(node: ts.Node): boolean {
  for (let { parent } = node; parent; parent = parent.parent) {
    if (!ts.isCallExpression(parent)) continue;
    const callee = parent.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
    if (LEAVES_CONTEXT.has(name)) return true;
    if (OPENS_CONTEXT.has(name)) return false;
  }
  return false;
}

/** An argument of the call is an object literal that ends up with a literal `deferDelivery: true`. */
function passesDeferDelivery(call: ts.CallExpression): boolean {
  return call.arguments.some((argument) => {
    if (!ts.isObjectLiteralExpression(argument)) return false;
    const property = [...argument.properties].reverse().find((each) =>
      ts.isSpreadAssignment(each) || (!!each.name && ts.isIdentifier(each.name) && each.name.text === 'deferDelivery'));
    return !!property && ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.TrueKeyword;
  });
}

const sources = new Map<string, string | undefined>();
function readSource(file: string): string | undefined {
  if (!sources.has(file)) {
    const full = join(SRC, file);
    sources.set(file, existsSync(full) && statSync(full).isFile() ? readFileSync(full, 'utf8') : undefined);
  }
  return sources.get(file);
}

/** Parses some 600 files; CI shards run it on a loaded runner. */
const SCAN_TIMEOUT_MS = 60_000;
let scanned: ReturnType<typeof reachedDispatches> | undefined;
const scan = () => (scanned ??= reachedDispatches(ROOTS, readSource));

describe('the walk itself', () => {
  const files: Record<string, string> = {
    'routes/result.ts': `
      import { handlers } from '../services/handlers';
      import type { queueCommandForExecution } from '../services/commandQueue';
      export const routes = new Hono();
      routes.post('/result', async () => { await handlers.scan(); });
    `,
    'services/handlers.ts': `
      import { scan } from './barrel';
      export const handlers = { scan };
    `,
    'services/barrel.ts': `export * from './scan';`,
    'services/commandQueue.ts': `export async function queueCommandForExecution() {}`,
  };
  const walk = (scanSource: string) => {
    const all: Record<string, string> = { ...files, 'services/scan.ts': scanSource };
    return reachedDispatches(['routes/result.ts#routes'], (file) => all[file]);
  };

  it('finds a dispatch behind a route, a handler table, a barrel and a dynamic import', () => {
    const { dispatches } = walk(`
      export async function scan() { await next(); }
      async function next() {
        const { queueCommandForExecution } = await import('./commandQueue');
        await queueCommandForExecution('device', 'scan', {}, { preferHeartbeat: false });
      }
    `);
    expect(dispatches).toEqual([{ key: 'services/scan.ts#next -> queueCommandForExecution', line: 5, defers: false, escapes: false }]);
  });

  it('tells a deferred call from one that pushes, and sees the delivery when it is run', () => {
    const { dispatches } = walk(`
      import { queueCommandForExecution } from './commandQueue';
      export async function scan() {
        const queued = await queueCommandForExecution('device', 'scan', {}, { deferDelivery: true });
        await queueCommandForExecution('device', 'scan', {}, { deferDelivery: false });
        await queued.deliver?.();
      }
    `);
    expect(dispatches.map(({ key, defers }) => [key.split(' -> ')[1], defers])).toEqual([
      ['queueCommandForExecution', true], ['queueCommandForExecution', false], ['deliver()', false],
    ]);
  });

  it('only a literal `deferDelivery: true` that nothing overrides is a deferred call', () => {
    const { dispatches } = walk(`
      import { queueCommandForExecution as queue } from './commandQueue';
      export async function scan(later, options) {
        await queue('device', 'scan', {}, { deferDelivery: later });
        await queue('device', 'scan', {}, { deferDelivery: later || true });
        await queue('device', 'scan', {}, { deferDelivery: true, ...options });
        await queue('device', 'scan', {}, options);
        await queue('device', 'scan', { deferDelivery: { deferDelivery: true } }, {});
        await queue('device', 'scan', {}, { ...options, deferDelivery: true });
      }
    `);
    expect(dispatches.map(({ line, defers }) => [line, defers])).toEqual([[4, false], [5, false], [6, false], [7, false], [8, false], [9, true]]);
  });

  it.each([
    ['const send = queued.deliver; await send?.();'],
    ['const { deliver: send } = queued; await send?.();'],
    ["const send = queued['deliver']; await send?.();"],
    ['const deliver = queued.deliver; const send = deliver; await send();'],
    ['await run(queued.deliver);'],
    ['await queued.deliver.call(null);'],
    ['return queued.deliver;'],
    ['await Promise.all([queued.deliver!].map((send) => send()));'],
    ['return { send: queued.deliver };'],
  ])('a delivery taken out under another name is a stray: %s', (body) => {
    const { strays, dispatches } = walk(`export async function scan(queued) { ${body} }`);
    expect(strays).toHaveLength(1);
    expect(dispatches).toEqual([]);
  });

  it.each([
    ['await queued.deliver?.();'],
    ["await queued['deliver']!();"],
    ['const { deliver } = queued; await deliver?.();'],
    ['const deliver = queued.deliver; if (deliver) await (deliver as () => Promise<void>)();'],
  ])('a delivery run in a handler is a dispatch: %s', (body) => {
    const { strays, dispatches } = walk(`export async function scan(queued) { ${body} }`);
    expect(strays).toEqual([]);
    expect(dispatches).toMatchObject([{ key: 'services/scan.ts#scan -> deliver()', escapes: false }]);
  });

  it('a delivery passed along under its own name is neither', () => {
    const { strays, dispatches } = walk(`
      export async function scan(queued) {
        const { deliver } = queued;
        if (!deliver) return { deliver: queued.deliver };
        return followUpAfterCommit({ label: 'next', deviceId: 'device', deliver });
      }
    `);
    expect([strays, dispatches]).toEqual([[], []]);
  });

  it('tells work that leaves the context from work that does not, by the innermost helper', () => {
    const { dispatches } = walk(`
      export async function scan(queued) {
        runAfterDbContextCommit('after', () => queued.deliver());
        runAfterDbContextCommit('after', () => withSystemDbAccessContext(() => queued.deliver()));
        await queued.deliver();
      }
    `);
    expect(dispatches.map(({ line, escapes }) => [line, escapes])).toEqual([[3, true], [4, false], [5, false]]);
  });

  it('follows every form of dynamic import, and reports one it cannot follow', () => {
    const { dispatches, unresolved } = walk(`
      export const scan = async () => {
        await import('./commandQueue').then((m) => m.queueCommandForExecution('a', 'b'));
        await import('./commandQueue').then(({ queueCommandForExecution: q }) => q('a', 'b'));
        await (await import('./commandQueue')).queueCommandForExecution('a', 'b');
        const queue = await import('./commandQueue');
        await queue.queueCommandForExecution('a', 'b');
        return import('./commandQueue');
      };
    `);
    expect(dispatches.map(({ line }) => line).sort()).toEqual([3, 4, 5, 7]);
    expect(unresolved).toEqual(['services/scan.ts:8']);
  });

  it('a dispatch passed as a value counts, a type does not', () => {
    const { dispatches } = walk(`
      import * as queue from './commandQueue';
      type Queue = typeof queue.queueCommandForExecution;
      export const scan = () => run({ send: queue.queueCommandForExecution });
      const run = (deps: unknown) => deps;
    `);
    expect(dispatches).toMatchObject([{ key: 'services/scan.ts#scan -> queueCommandForExecution', defers: false }]);
  });
});

describe('a dispatch caused by a command result holds no DB context (#14401)', () => {
  it('walks both result paths into the handlers', () => {
    const { visited, unresolved } = scan();
    for (const reached of [
      'services/commandResultHandlers.ts#commandResultHandlers',
      'services/commandResultHandlers.ts#handleScriptResult',
      'routes/agents/helpers.ts#handleCisCommandResult',
      'routes/backup/drResultHandler.ts#handleDrCommandResult',
      'services/automationTerminalEvidence.ts#applyCommandAutomationTerminal',
    ]) expect(visited).toContain(reached);
    expect(unresolved, 'the walk cannot follow these dynamic imports: bind what they load').toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('every dispatch the result paths reach is reviewed, and every reviewed one is still reached', () => {
    const reached = [...new Set(scan().dispatches.map(({ key }) => key))].sort();
    expect(reached, 'deliver it after the result has committed (services/commandResultFollowUp.ts), then list it here')
      .toEqual(Object.keys(REVIEWED).sort());
  }, SCAN_TIMEOUT_MS);

  it('a delivery is run by the one helper, and goes nowhere else', () => {
    const { strays, dispatches } = scan();
    expect(strays.map(({ from, line, text }) => `${from} (line ${line}): ${text}`), `hand it to ${DELIVERY_HELPER}`).toEqual([]);
    expect(dispatches.filter(({ key }) => key.endsWith(` -> ${DELIVERY}()`)).map(({ key }) => key))
      .toEqual([`services/commandResultFollowUp.ts#${DELIVERY_HELPER} -> ${DELIVERY}()`]);
  }, SCAN_TIMEOUT_MS);

  it('each one is deferred, or escapes the context, at every call, as listed', () => {
    const wrong = scan().dispatches
      .filter(({ key, defers, escapes }) => {
        const how = REVIEWED[key]?.how;
        return (how === 'deferred' && !defers) || (how === 'escapes' && !escapes);
      })
      .map(({ key, line }) => `${key} (line ${line}) is not ${REVIEWED[key]!.how}`);
    expect(wrong).toEqual([]);
  }, SCAN_TIMEOUT_MS);
});

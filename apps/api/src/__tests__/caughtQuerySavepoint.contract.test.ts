/**
 * #11203: a catch that maps a constraint violation to a 4xx, a coded refusal or
 * a retry cannot work on a bare statement inside a held transaction. postgres.js
 * rethrows the failure when the transaction ends, so the mapped answer becomes a
 * 500, and any statement after the failure fails with 25P02. The statement must
 * run in `withDbTransaction`, with the catch outside it
 * (docs/agents/tenancy-rls.md).
 *
 * This sweep flags the shape it can see with confidence: a catch that inspects a
 * constraint SQLSTATE (itself or through a function of the same file), answers it
 * with a value or with another error, and whose try body issues an ambient `db`
 * statement, or a write of a `* as repo` module, outside anything that isolates
 * it. A catch that only throws is fine inside an isolating callback: the throw
 * leaves the savepoint and rolls it back.
 *
 * Known limits. It follows no other calls, so a try body that reaches the statement
 * through a service function is invisible (a route that maps what its service
 * throws). It does not flag a generic `catch (err)`
 * fallback: most of those guard redis, network or agent calls, which an AST
 * cannot tell apart from a catch meant for the query. The degraded-read shape is
 * covered by caughtQueryRequestTransaction.integration.test.ts and the doc rule.
 * `withSystemDbAccessContext` counts as isolating, though it joins a held context,
 * and a callback that takes `tx` is trusted to use it. An allowlist key covers a
 * whole function, so a second catch added inside one is not seen.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Reviewed hits. Key: `<path>::<enclosing function>`, so unrelated edits do not
 * churn it. Each needs a reason a reader can check. Prefer fixing a new hit over
 * adding it here. A stale entry fails the sweep.
 */
const ALLOWLIST: Record<string, string> = {
  'src/routes/agents/topologyAdjacency.ts::POST /:id/topology/adjacency':
    'Agent route holding no context, so withDbAccessContext opens a top-level transaction and the 55P03 catch sits outside it.',
  'src/services/aiAgents/alertVerdicts.ts::persistAlertVerdict':
    'Worker path with no context held: inSystemDbContext opens its own transaction, the catch is outside it, and the re-read uses a fresh one.',
  'src/services/metricRollupMaintenance.ts::compactLegacyMonth':
    'The 55P03 catch sits outside inMaintenanceStep, which opens its own runOutsideDbContext + system transaction per step.',
  'src/services/monitors/conversion/convert.ts::inCallerTransaction':
    'An isolationLevel forces a new top-level transaction, and the 40001/40P01 retry runs after that whole transaction aborted.',
  'src/services/topology/monitoringScheduler.ts::claimPolicySlot':
    'The 23505 comes from the db.transaction(tx) inside acceptTopologyDiagnosticRun. The bare continuityKey update touches no unique index.',
  'src/services/accounting/accountingConnectionService.ts::upsertConnection':
    "Runs in its caller's own short context, never inside a request transaction; the mapped error crosses that transaction's end.",
  'src/services/accounting/accountingInvoicePush.ts::upsertInvoiceMappingPending':
    'Worker path: the mapped error leaves the short context of this one claim, which rolls back with it.',
  'src/services/accounting/accountingMappingService.ts::upsertMappingRow':
    "Runs in its caller's own short context, never inside a request transaction; the mapped error crosses that transaction's end.",
  'src/services/aiBudgetReservations.ts::lockOrganizationRow':
    'A 55P03 ends the whole reservation: nothing may continue on that transaction, and callers run it in one of their own.',
  'src/services/configurationPolicy.ts::deleteConfigPolicy':
    'Not isolated: the read before the delete answers a policy with children, and only one added between the two reaches this catch. Remove this entry with the savepoint.',
  'src/services/edrProviders/actions.ts::dispatchEdrAction':
    'The routes hold no context, so the insert has a top-level transaction of its own and the catch is outside it.',
  'src/services/fleetDeploymentRequests.ts::createUnderLock':
    'commitThenDeliverWithAuth opens one top-level transaction per organization, and the catch is outside it.',
  'src/services/flows/runLease.ts::checkpoint':
    'CheckpointConflict leaves inSystemTx, which rolls the checkpoint back; the outer catch reads only that error.',
  'src/services/m365ControlPlane/connectionService.ts::applyConsentFinalizationResult':
    'Only throws, from inside runOutsideDbContext + withSystemDbAccessContext, so the binding rolls back with it.',
  'src/services/orgJobRequests.ts::createConfirmedErasureRequest':
    'The 55P03 catch sits outside inOwnSystemTransaction, which leaves any held context and opens a top-level transaction of its own.',
  'src/services/ticketImport/runStore.ts::startRun':
    'The route holds no context: the mapped error crosses the end of the transaction withAuthDbAccessContext opened.',
  'src/services/ticketImport/sourceStore.ts::insertSource':
    'The route holds no context: the mapped error crosses the end of the transaction withAuthDbAccessContext opened.',
  'src/services/wisp/grants.ts::refreshGrant':
    'Its context is a top-level transaction of its own, and the mapped error leaves it.',
};

/** Reads cannot raise a constraint violation, so a read beside the catch is not the statement it is for. */
const WRITES = new Set(['insert', 'update', 'delete', 'execute']);
/** Each opens its own transaction, or a savepoint, so a catch outside the call survives. */
const ISOLATING_CALLS = new Set([
  'withDbTransaction',
  'withDbTransactionIfHeld',
  'withSystemDbAccessContext',
  'withSystemDbAccessContextIsolated',
  'withAuthDbAccessContext',
  'storeAfterDeviceWait', // routes/backup/deviceWait.ts: runs its callback in withAuthDbAccessContext
  'runOutsideDbContext',
]);
const CONSTRAINT_CHECK = /\b(isPgUniqueViolation|isPgForeignKeyViolation|pgErrorCode|customFieldWriteConflict|isAssignedContactFkViolation)\b|['"]235(05|03|14)['"]/;

function isCallback(node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression {
  return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

function isAmbientDbCall(node: ts.CallExpression, name: (text: string) => boolean): boolean {
  const callee = node.expression;
  return ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'db'
    && name(callee.name.text);
}

/** `(tx) => tx.insert(...)` is a real savepoint; a callback that ignores its tx leaves the ambient db on the outer scope. */
function isolates(node: ts.CallExpression): boolean {
  if (ts.isIdentifier(node.expression)) return ISOLATING_CALLS.has(node.expression.text);
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'transaction') return false;
  const callback = node.arguments[0];
  return isCallback(callback) && callback.parameters.length > 0;
}

/** `import * as repo from './repository'` and the like: modules whose functions run on the ambient db. */
function repositoryNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && /(repository|repo|store)$/i.test(statement.moduleSpecifier.text)) {
      names.add(bindings.name.text);
    }
  }
  return names;
}

/** Functions of this file that inspect a constraint SQLSTATE, so a catch that calls one does too. */
function constraintCheckers(sf: ts.SourceFile): RegExp {
  const names: string[] = [];
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body
      && statement.parameters.some((parameter) => /^e(rr(or)?)?$/.test(parameter.name.getText(sf)))
      && CONSTRAINT_CHECK.test(statement.body.getText(sf))) {
      names.push(statement.name.text);
    }
  }
  return new RegExp([CONSTRAINT_CHECK.source, ...names.map((name) => `\\b${name}\\(`)].join('|'));
}

function tryBodyHasBareStatement(tryBlock: ts.Block, repositories: Set<string>): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || ts.isFunctionDeclaration(node)) return;
    if (ts.isCallExpression(node)) {
      if (isolates(node)) return;
      if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
        && repositories.has(node.expression.expression.text) && /^(insert|update|delete|create)/.test(node.expression.name.text)) {
        found = true;
        return;
      }
      if (isAmbientDbCall(node, (text) => WRITES.has(text) || text === 'transaction')) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tryBlock);
  return found;
}

/** 'value': the catch can carry on. 'error': it only throws, but another error than the one it caught. */
function catchAnswers(clause: ts.CatchClause): 'value' | 'error' | null {
  const caught = clause.variableDeclaration?.name.getText();
  const last = clause.block.statements[clause.block.statements.length - 1];
  let returns = !last || !ts.isThrowStatement(last);
  let mapped = false;
  const visit = (node: ts.Node): void => {
    if (isCallback(node) || ts.isFunctionDeclaration(node)) return;
    if (ts.isReturnStatement(node)) returns = true;
    if (ts.isThrowStatement(node) && node.expression.getText() !== caught) mapped = true;
    ts.forEachChild(node, visit);
  };
  visit(clause.block);
  // A lone call of a mapper such as `mapUniqueViolation(err)` never returns.
  if (last && clause.block.statements.length === 1 && ts.isExpressionStatement(last)) return 'error';
  if (returns) return 'value';
  return mapped ? 'error' : null;
}

function insideIsolatingCallback(node: ts.Node): boolean {
  for (let cur = node.parent; cur && !ts.isFunctionDeclaration(cur); cur = cur.parent) {
    if (isCallback(cur) && ts.isCallExpression(cur.parent) && isolates(cur.parent)) return true;
  }
  return false;
}

function enclosingName(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (isCallback(cur) && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) return cur.parent.name.text;
    if (isCallback(cur) && ts.isCallExpression(cur.parent) && ts.isPropertyAccessExpression(cur.parent.expression)) {
      const path = cur.parent.arguments[0];
      if (path && ts.isStringLiteralLike(path)) return `${cur.parent.expression.name.text.toUpperCase()} ${path.text}`;
    }
  }
  return '<module>';
}

export function findUnisolatedConstraintCatches(path: string, text: string): string[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const checks = constraintCheckers(sf);
  const repositories = repositoryNames(sf);
  const visit = (node: ts.Node): void => {
    if (ts.isTryStatement(node) && node.catchClause && checks.test(node.catchClause.getText(sf))) {
      const answer = catchAnswers(node.catchClause);
      if (answer && !(answer === 'error' && insideIsolatingCallback(node)) && tryBodyHasBareStatement(node.tryBlock, repositories)) {
        hits.push(`${path}::${enclosingName(node)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const check = (body: string) => findUnisolatedConstraintCatches('x.ts', `async function route(c) {\n${body}\n}`);

describe('the sweep sees the shapes it claims to', () => {
  const MAPPED = `catch (err) { if (isPgUniqueViolation(err)) return c.json({}, 409); throw err; }`;

  it('flags a mapped constraint violation on a bare statement', () => {
    expect(check(`try { await db.insert(t).values({}); } ${MAPPED}`)).toEqual(['x.ts::route']);
  });
  it('flags a SQLSTATE literal', () => {
    expect(check(`try { await db.delete(t); } catch (err) { if (err.cause?.code === '23503') return 1; throw err; }`)).toEqual(['x.ts::route']);
  });
  it('names a route handler by its method and path', () => {
    expect(findUnisolatedConstraintCatches('x.ts', `routes.post('/a/:id', auth, async (c) => { try { await db.insert(t); } ${MAPPED} });`)).toEqual(['x.ts::POST /a/:id']);
  });
  it('passes a read: it cannot raise a constraint', () => {
    expect(check(`try { await db.select().from(t); } ${MAPPED}`)).toEqual([]);
  });
  it('flags a transaction whose callback ignores tx: the ambient db stays on the outer scope', () => {
    expect(check(`try { await db.transaction(async () => { await db.insert(t).values({}); }); } ${MAPPED}`)).toEqual(['x.ts::route']);
  });
  it('flags a statement beside an isolated one', () => {
    expect(check(`try { await withDbTransaction(() => db.insert(t)); await db.update(t).set({}); } ${MAPPED}`)).toEqual(['x.ts::route']);
  });
  it('passes withDbTransaction with the catch outside', () => {
    expect(check(`try { await withDbTransaction(async () => db.insert(t).values({})); } ${MAPPED}`)).toEqual([]);
  });
  it('passes a real nested transaction', () => {
    expect(check(`try { await db.transaction(async (tx) => { await tx.insert(t).values({}); }); } ${MAPPED}`)).toEqual([]);
  });
  it('passes a catch that only rethrows', () => {
    expect(check(`try { await db.insert(t).values({}); } catch (err) { if (isPgUniqueViolation(err)) log(err); throw err; }`)).toEqual([]);
  });
  it('flags a catch that throws another error for it', () => {
    expect(check(`try { await db.insert(t).values({}); } catch (err) { if (isPgUniqueViolation(err)) throw new NameTaken(); throw err; }`)).toEqual(['x.ts::route']);
  });
  it('passes that catch inside an isolating callback: its throw rolls the savepoint back', () => {
    const inner = `try { await db.insert(t).values({}); } catch (err) { if (isPgUniqueViolation(err)) throw new NameTaken(); throw err; }`;
    expect(check(`await withDbTransaction(async () => { ${inner} });`)).toEqual([]);
    expect(check(`await db.transaction(async (tx) => { ${inner} });`)).toEqual([]);
  });
  it('flags a catch that returns inside an isolating callback: the savepoint then ends as if it succeeded', () => {
    expect(check(`await withDbTransaction(async () => { try { await db.insert(t).values({}); } ${MAPPED} });`)).toEqual(['x.ts::route']);
  });
  it('sees the check through a function of the same file', () => {
    expect(findUnisolatedConstraintCatches('x.ts', `
      function mapTaken(err) { if (isPgUniqueViolation(err)) throw new NameTaken(); throw err; }
      async function save() { try { await db.update(t).set({}); } catch (err) { mapTaken(err); } }`)).toEqual(['x.ts::save']);
  });
  it('flags a write of a repository module, and passes it in a savepoint', () => {
    const text = (statement: string) => `import * as repo from './repository';
      async function save() { try { ${statement} } catch (err) { if (isPgUniqueViolation(err)) throw new NameTaken(); throw err; } }`;
    expect(findUnisolatedConstraintCatches('x.ts', text('await repo.insertRow(1);'))).toEqual(['x.ts::save']);
    expect(findUnisolatedConstraintCatches('x.ts', text('await withDbTransaction(() => repo.insertRow(1));'))).toEqual([]);
    expect(findUnisolatedConstraintCatches('x.ts', text('await repo.findRow(1);'))).toEqual([]);
  });
  it('passes a catch that inspects no constraint', () => {
    expect(check(`try { await db.insert(t).values({}); } catch (err) { return c.json({}, 500); }`)).toEqual([]);
  });
});

describe('a catch that maps a constraint violation has a savepoint to survive in', () => {
  const root = join(src, '..');
  const scanned = ['routes', 'services'].flatMap((dir) => sourceFiles(join(src, dir)));
  const hits = scanned.flatMap((file) => findUnisolatedConstraintCatches(relative(root, file), readFileSync(file, 'utf8')));

  it('scans the real tree', () => {
    expect(scanned.length).toBeGreaterThan(500);
  });

  it('has no unreviewed bare statement under a constraint catch', () => {
    expect(hits.filter((hit) => !(hit in ALLOWLIST))).toEqual([]);
  });

  it('has no stale allowlist entry', () => {
    expect(Object.keys(ALLOWLIST).filter((key) => !hits.includes(key))).toEqual([]);
  });

  it('gives every allowlist entry a reason', () => {
    expect(Object.entries(ALLOWLIST).filter(([, reason]) => reason.trim().length < 20)).toEqual([]);
  });
});

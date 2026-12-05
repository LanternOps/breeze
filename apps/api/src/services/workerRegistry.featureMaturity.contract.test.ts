/**
 * Feature maturity registry: background work owned by a hidden feature must not run.
 *
 * Workers stay registered (the readiness manifest counts their consumers, so dropping a
 * registration would mark the process not ready). Instead each owned processor checks the
 * feature itself, as its first statement: `if (!isFeatureVisible('<key>')) return …` or
 * `assertFeatureVisible('<key>')` (throw), so jobs already queued when it is hidden do nothing.
 *
 * Enumerates outward from the real registries (WORKER_REGISTRY, EVENT_SUBSCRIBER_IDS) against
 * each hidden key's ownership manifest (`@breeze/shared/featureOwnership`):
 * - structural, every manifest: declared names exist, declared modules exist;
 * - outward, enforced manifests: every registered worker matching `workerPattern` is declared;
 * - gated, enforced manifests: every BullMQ processor in a declared worker module starts with the
 *   check, read from the TypeScript AST (comments and inverted conditions do not count); a
 *   declared subscriber module has a function that starts with it. Limits are documented on
 *   the checkers below.
 *
 * Behavioural processor tests (work actually skipped) belong to the change that enforces a key.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import { WORKER_REGISTRY } from './workerRegistry';
import { EVENT_SUBSCRIBER_IDS } from './eventSubscriberIds';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const manifests = Object.values(HIDDEN_FEATURE_OWNERSHIP) as HiddenFeatureOwnership[];
const workerNames: readonly string[] = WORKER_REGISTRY.map((w) => w.name);
const subscriberIds: readonly string[] = EVENT_SUBSCRIBER_IDS;

interface Registries {
  readonly workerNames: readonly string[];
  readonly subscriberIds: readonly string[];
  readonly moduleExists: (repoPath: string) => boolean;
  readonly readModule: (repoPath: string) => string;
}

const realRegistries: Registries = {
  workerNames,
  subscriberIds,
  moduleExists: (repoPath) => existsSync(resolve(REPO_ROOT, repoPath)),
  readModule: (repoPath) => readFileSync(resolve(REPO_ROOT, repoPath), 'utf8'),
};

/** Structural problems: declared entries that do not resolve to anything real. */
function structuralViolations(manifest: HiddenFeatureOwnership, reg: Registries): string[] {
  const out: string[] = [];
  for (const worker of manifest.workers) {
    if (!reg.workerNames.includes(worker.name)) out.push(`${manifest.key}: worker ${worker.name} is not in WORKER_REGISTRY`);
    if (!reg.moduleExists(worker.module)) out.push(`${manifest.key}: worker module ${worker.module} does not exist`);
  }
  for (const subscriber of manifest.eventSubscribers) {
    if (!reg.subscriberIds.includes(subscriber.id)) out.push(`${manifest.key}: subscriber ${subscriber.id} is not in EVENT_SUBSCRIBER_IDS`);
    if (!reg.moduleExists(subscriber.module)) out.push(`${manifest.key}: subscriber module ${subscriber.module} does not exist`);
  }
  return out;
}

/** `if (!isFeatureVisible('<key>')) return …;` or `assertFeatureVisible('<key>');` */
function isGuardStatement(stmt: ts.Statement, key: string): boolean {
  const isKeyCall = (expr: ts.Expression, fn: string): boolean =>
    ts.isCallExpression(expr)
    && ts.isIdentifier(expr.expression) && expr.expression.text === fn
    && expr.arguments.length === 1
    && ts.isStringLiteralLike(expr.arguments[0]!) && (expr.arguments[0] as ts.StringLiteralLike).text === key;
  if (ts.isExpressionStatement(stmt)) return isKeyCall(stmt.expression, 'assertFeatureVisible');
  if (!ts.isIfStatement(stmt)) return false;
  const cond = stmt.expression;
  if (!(ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken)) return false;
  if (!isKeyCall(cond.operand, 'isFeatureVisible')) return false;
  const then = stmt.thenStatement;
  // The hidden branch does nothing but return: no work may run while the feature is hidden.
  return ts.isReturnStatement(then)
    || (ts.isBlock(then) && then.statements.length === 1 && ts.isReturnStatement(then.statements[0]!));
}

type FunctionLike = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;

/** True when the function's body is a block whose FIRST statement is the guard. */
function startsWithGuard(fn: FunctionLike, key: string): boolean {
  const body = fn.body;
  return !!body && ts.isBlock(body) && body.statements.length > 0 && isGuardStatement(body.statements[0]!, key);
}

/** Same-module function a processor identifier names: a function declaration or a const arrow/function. */
function resolveLocalFunction(source: ts.SourceFile, name: string): FunctionLike | undefined {
  let found: FunctionLike | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) found = node.initializer;
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Structural, bounded check of a worker module's PROCESSING path: every `new Worker(name,
 * processor, …)` processor (inline, or a function declared in the same module) must start with
 * the guard, so jobs already queued when the feature is hidden do nothing, before any side effect.
 *
 * What it cannot see: a processor built by a helper in another module, a `Worker` imported under
 * another name, or what the processor does after the guard (the guard being first is what makes
 * that safe). A worker built another way fails with "no processor found" and must be
 * restructured or covered by the owning change's behavioural test.
 */
function workerModuleViolation(sourceText: string, module: string, key: string): string | undefined {
  const source = ts.createSourceFile(module, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const processors: (FunctionLike | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Worker'
      && node.arguments && node.arguments.length >= 2) {
      const arg = node.arguments[1]!;
      if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) processors.push(arg);
      else if (ts.isIdentifier(arg)) processors.push(resolveLocalFunction(source, arg.text));
      else processors.push(undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (processors.length === 0) return `${key}: ${module}: no new Worker(…) processor found to check`;
  if (processors.some((fn) => !fn || !startsWithGuard(fn, key))) {
    return `${key}: ${module}: a BullMQ processor does not start with if (!isFeatureVisible('${key}')) return … or assertFeatureVisible('${key}')`;
  }
  return undefined;
}

/**
 * An event subscriber's manifest names its handler module, not the handler. Bounded rule: some
 * function in the module starts with the guard. It cannot prove that function is the one
 * registered in services/eventSubscribers.ts; the owning change's behavioural test does.
 */
function subscriberModuleViolation(sourceText: string, module: string, key: string): string | undefined {
  const source = ts.createSourceFile(module, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let guarded = false;
  const visit = (node: ts.Node): void => {
    if (guarded) return;
    if ((ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && startsWithGuard(node, key)) {
      guarded = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return guarded ? undefined : `${key}: ${module}: no function starts with if (!isFeatureVisible('${key}')) return … or assertFeatureVisible('${key}')`;
}

/** Gating problems, enforced manifests only: unclaimed matching workers, unguarded processing paths. */
function gatingViolations(manifest: HiddenFeatureOwnership, reg: Registries): string[] {
  const out: string[] = [];
  const declared = new Set(manifest.workers.map((w) => w.name));
  if (manifest.workerPattern) {
    for (const name of reg.workerNames) {
      if (manifest.workerPattern.test(name) && !declared.has(name)) {
        out.push(`${manifest.key}: registered worker ${name} matches workerPattern but is not declared`);
      }
    }
  }
  for (const module of new Set(manifest.workers.map((w) => w.module))) {
    if (!reg.moduleExists(module)) continue; // reported by structuralViolations
    const problem = workerModuleViolation(reg.readModule(module), module, manifest.key);
    if (problem) out.push(problem);
  }
  for (const module of new Set(manifest.eventSubscribers.map((s) => s.module))) {
    if (!reg.moduleExists(module)) continue;
    const problem = subscriberModuleViolation(reg.readModule(module), module, manifest.key);
    if (problem) out.push(problem);
  }
  return out;
}

describe('hidden-feature workers and event subscribers (feature maturity registry)', () => {
  it('reads non-trivial registries (guards the guard)', () => {
    expect(workerNames.length).toBeGreaterThan(50);
    expect(subscriberIds.length).toBeGreaterThan(5);
  });

  it('keeps the reference key enforced', () => {
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.enforced).toBe(true);
  });

  it('every declared worker and subscriber resolves (all manifests)', () => {
    expect(manifests.flatMap((m) => structuralViolations(m, realRegistries))).toEqual([]);
  });

  it('every enforced manifest claims its workers and each owned module checks the feature', () => {
    expect(manifests.filter((m) => m.enforced).flatMap((m) => gatingViolations(m, realRegistries))).toEqual([]);
  });
});

// Proves the checks above can fail: no enforced key owns a worker yet, so they would pass
// vacuously without these fixtures.
describe('checker fixtures', () => {
  const GUARD = "if (!isFeatureVisible('c2c_backup')) return { skipped: 'feature_hidden' as const };";
  const SOURCES: Readonly<Record<string, string>> = {
    // Inline processor, guard first.
    'apps/api/src/jobs/gated.ts': `new Worker('q', async (job) => {\n  ${GUARD}\n  await doWork(job);\n});`,
    // Named processor declared in the module, assert form.
    'apps/api/src/jobs/asserted.ts': "async function processJob(job) {\n  assertFeatureVisible( 'c2c_backup' );\n  await doWork(job);\n}\nexport function start() { return new Worker('q', processJob, {}); }",
    // Arrow const processor.
    'apps/api/src/jobs/arrowConst.ts': `const processor = async (job) => {\n  ${GUARD}\n  return doWork(job);\n};\nworker = new Worker('q', processor);`,
    'apps/api/src/jobs/ungated.ts': "new Worker('q', async (job) => { return doWork(job); });",
    'apps/api/src/jobs/wrongKey.ts': "new Worker('q', async (job) => { if (!isFeatureVisible('device_compare')) return; await doWork(job); });",
    // Guarded only where work is enqueued: jobs already queued still run.
    'apps/api/src/jobs/enqueueOnly.ts': `export function enqueue() { assertFeatureVisible('c2c_backup'); return queue.add('x', {}); }\nnew Worker('q', async (job) => { await doWork(job); });`,
    // Guard after a side effect.
    'apps/api/src/jobs/guardLate.ts': `new Worker('q', async (job) => {\n  await db.insert(rows).values(job.data);\n  ${GUARD}\n});`,
    // The call text only in a comment, and an inverted condition.
    'apps/api/src/jobs/commentOnly.ts': "// isFeatureVisible('c2c_backup')\nnew Worker('q', async (job) => { await doWork(job); });",
    'apps/api/src/jobs/inverted.ts': "new Worker('q', async (job) => { if (isFeatureVisible('c2c_backup')) return; await doWork(job); });",
    // Expression-bodied processor: delegates before any check.
    'apps/api/src/jobs/delegates.ts': "new Worker('q', (job) => processJob(job));",
    'apps/api/src/jobs/noWorker.ts': `export async function run() {\n  ${GUARD}\n}`,
    // Work inside the hidden branch itself, and a branch that can fall through.
    'apps/api/src/jobs/workWhenHidden.ts': "new Worker('q', async (job) => { if (!isFeatureVisible('c2c_backup')) { await sideEffect(job); return; } await doWork(job); });",
    'apps/api/src/jobs/fallsThrough.ts': "new Worker('q', async (job) => { if (!isFeatureVisible('c2c_backup')) { if (job.data.x) return; } await doWork(job); });",
    // A block containing only the return is fine.
    'apps/api/src/jobs/blockReturn.ts': "new Worker('q', async (job) => { if (!isFeatureVisible('c2c_backup')) { return { skipped: 'feature_hidden' as const }; } await doWork(job); });",
    // Event subscriber handler modules.
    'apps/api/src/services/subscriberGated.ts': `export async function handleThing(event) {\n  ${GUARD}\n  await notify(event);\n}`,
    'apps/api/src/services/subscriberUngated.ts': 'export async function handleThing(event) { await notify(event); }',
  };
  const fixtureRegistries: Registries = {
    workerNames: ['cloudThingSyncWorker', 'cloudThingRetention', 'unrelatedWorker'],
    subscriberIds: ['cloud-thing-events'],
    moduleExists: (p) => p !== 'apps/api/src/jobs/missing.ts',
    readModule: (p) => SOURCES[p] ?? '',
  };

  const base: HiddenFeatureOwnership = {
    key: 'c2c_backup', scope: 'whole', enforced: true,
    apiRoutes: [], webPaths: [], webComponents: [], aiTools: [],
    workers: [], eventSubscribers: [], promptPhrases: [],
  };
  const withWorker = (module: string): HiddenFeatureOwnership => ({ ...base, workers: [{ name: 'cloudThingSyncWorker', module }] });

  it.each(['gated', 'asserted', 'arrowConst', 'blockReturn'])('accepts a processor whose first statement is the check (%s)', (name) => {
    const manifest = withWorker(`apps/api/src/jobs/${name}.ts`);
    expect(structuralViolations(manifest, fixtureRegistries)).toEqual([]);
    expect(gatingViolations(manifest, fixtureRegistries)).toEqual([]);
  });

  it.each([
    ['ungated', 'never checks the feature'],
    ['wrongKey', 'checks another key'],
    ['enqueueOnly', 'checks only where work is enqueued'],
    ['guardLate', 'checks after a side effect'],
    ['commentOnly', 'mentions the check only in a comment'],
    ['inverted', 'inverts the check'],
    ['delegates', 'delegates before any check'],
    ['workWhenHidden', 'does work inside the hidden branch'],
    ['fallsThrough', 'has a hidden branch that can fall through'],
  ])('flags a processor that %s (%s)', (name) => {
    const module = `apps/api/src/jobs/${name}.ts`;
    expect(gatingViolations(withWorker(module), fixtureRegistries)).toEqual([
      `c2c_backup: ${module}: a BullMQ processor does not start with if (!isFeatureVisible('c2c_backup')) return … or assertFeatureVisible('c2c_backup')`,
    ]);
  });

  it('flags a declared worker module with no BullMQ processor', () => {
    const module = 'apps/api/src/jobs/noWorker.ts';
    expect(gatingViolations(withWorker(module), fixtureRegistries)).toEqual([
      `c2c_backup: ${module}: no new Worker(…) processor found to check`,
    ]);
  });

  it('accepts a subscriber module with a function that starts with the check, flags one without', () => {
    const gated = { ...base, eventSubscribers: [{ id: 'cloud-thing-events', module: 'apps/api/src/services/subscriberGated.ts' }] };
    const ungated = { ...base, eventSubscribers: [{ id: 'cloud-thing-events', module: 'apps/api/src/services/subscriberUngated.ts' }] };
    expect(gatingViolations(gated, fixtureRegistries)).toEqual([]);
    expect(gatingViolations(ungated, fixtureRegistries)).toEqual([
      "c2c_backup: apps/api/src/services/subscriberUngated.ts: no function starts with if (!isFeatureVisible('c2c_backup')) return … or assertFeatureVisible('c2c_backup')",
    ]);
  });

  it('flags a registered worker that matches the pattern but is not declared', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workerPattern: /^cloudThing/,
      workers: [{ name: 'cloudThingSyncWorker', module: 'apps/api/src/jobs/gated.ts' }],
    };
    expect(gatingViolations(manifest, fixtureRegistries)).toEqual([
      'c2c_backup: registered worker cloudThingRetention matches workerPattern but is not declared',
    ]);
  });

  it('flags stale names and missing modules', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workers: [{ name: 'goneWorker', module: 'apps/api/src/jobs/missing.ts' }],
      eventSubscribers: [{ id: 'gone-subscriber', module: 'apps/api/src/jobs/gated.ts' }],
    };
    expect(structuralViolations(manifest, fixtureRegistries)).toEqual([
      'c2c_backup: worker goneWorker is not in WORKER_REGISTRY',
      'c2c_backup: worker module apps/api/src/jobs/missing.ts does not exist',
      'c2c_backup: subscriber gone-subscriber is not in EVENT_SUBSCRIBER_IDS',
    ]);
  });

  it('resolves real module paths from the repo root', () => {
    expect(realRegistries.moduleExists('apps/api/src/services/workerRegistry.ts')).toBe(true);
    expect(realRegistries.moduleExists('apps/api/src/jobs/no-such-module.ts')).toBe(false);
  });
});

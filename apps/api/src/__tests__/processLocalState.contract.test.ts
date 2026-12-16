import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { importClosure, resolveRelativeSpec, SRC_ROOT } from '../services/workerClosure/closureGraph';
import { PROCESS_LOCAL_STATE, type StateClass } from './processLocalState.registry';

/**
 * W4a (#14246, feature #13656; amendment §7.4 rule 3): every module-level
 * mutable binding in `apps/api/src` and `ee/<name>/src` is classified for N
 * API processes, and a new one cannot land unclassified. The classes and the
 * map live in `processLocalState.registry.ts`.
 *
 * The scanner parses each non-test `.ts` file with the TypeScript parser (no
 * type checker) and reports five shapes. Each has a fixture below that fails
 * unclassified, and `each detector rule is load-bearing` drops one rule at a
 * time to prove that rule, and no other, is what catches its fixture.
 *
 *   collection       a top-level `const` holding `new Map|Set|WeakMap|WeakSet`
 *                    that starts empty, or that starts filled and is mutated
 *                    (`.set/.add/.delete/.clear` on that name in any scanned
 *                    file). A filled, never-mutated lookup table is a constant
 *                    and is not reported.
 *   empty-literal    a top-level `const` initialized with `[]` or `{}` (with
 *                    `as`/`satisfies` allowed): an empty literal at module
 *                    level only exists to be filled later.
 *   let              every top-level `let`/`var` declarator: reassignable by
 *                    definition, whatever it holds.
 *   set-interval     every `setInterval(...)` call anywhere in the file (also
 *                    `globalThis.setInterval`), anchored to the top-level
 *                    declaration that contains it. A timer started in a
 *                    function still runs once per process that calls it.
 *   singleton-field  a top-level `const x = new C(...)` where `C` is a class
 *                    declared in the same file or imported from a relative
 *                    path: each mutable field of `C` (not `readonly`, or
 *                    `readonly` holding a collection/array/object) is a
 *                    binding `x.field`. This is how `streamingSessionManager`'s
 *                    `sessions` map is seen.
 *
 * Not seen (stated, not hidden): state built inside a function and returned;
 * fields of a class instantiated lazily into a `let` (the `let` is seen);
 * instances of package classes (Hono apps, prom-client metrics, BullMQ queues,
 * AsyncLocalStorage), whose state lives in the library or its store; mutation
 * of a filled `const` array or object literal; recursive `setTimeout` loops.
 *
 * Named caches classified by `processLocalCaches.contract.test.ts` are skipped
 * here (read from that file's map), so one binding has one classification.
 */

type Rule = 'collection' | 'empty-literal' | 'let' | 'set-interval' | 'singleton-field';

const ALL_RULES: readonly Rule[] = ['collection', 'empty-literal', 'let', 'set-interval', 'singleton-field'];

interface ClassInfo {
  /** Field names that hold mutable state on an instance. */
  mutableFields: string[];
}

interface ParsedSource {
  /** Repo-relative path: the key prefix, and the id classes are indexed by. */
  path: string;
  sf: ts.SourceFile;
}

interface ScanContext {
  rules: ReadonlySet<Rule>;
  /** Identifiers that some scanned file mutates with `.set/.add/.delete/.clear(`. */
  mutatedNames: ReadonlySet<string>;
  /** Top-level classes by file path, then class name. */
  classes: ReadonlyMap<string, ReadonlyMap<string, ClassInfo>>;
  /** Resolve a relative import specifier from one file to another file's path. */
  resolveImport: (fromPath: string, spec: string) => string | null;
}

const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
const COLLECTION_TYPE = /\b(?:Map|Set|WeakMap|WeakSet|Array|ReadonlyArray|Record)\b|\[\]/;
const MUTATORS = new Set(['set', 'add', 'delete', 'clear']);

function parse(source: string, path: string): ParsedSource {
  return { path, sf: ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS) };
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function isEmptyLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr);
  return (ts.isArrayLiteralExpression(inner) && inner.elements.length === 0)
    || (ts.isObjectLiteralExpression(inner) && inner.properties.length === 0);
}

/** `new Map|Set|WeakMap|WeakSet(...)`: 'empty', 'filled', or null when it is not one. */
function collectionInit(expr: ts.Expression): 'empty' | 'filled' | null {
  const inner = unwrap(expr);
  if (!ts.isNewExpression(inner) || !ts.isIdentifier(inner.expression) || !COLLECTIONS.has(inner.expression.text)) return null;
  const args = inner.arguments ?? [];
  if (args.length === 0) return 'empty';
  const first = unwrap(args[0]!);
  if (ts.isArrayLiteralExpression(first) && first.elements.length === 0) return 'empty';
  return 'filled';
}

function classMutableFields(node: ts.ClassDeclaration, sf: ts.SourceFile): string[] {
  const fields: string[] = [];
  for (const member of node.members) {
    if (!ts.isPropertyDeclaration(member)) continue;
    if (hasModifier(member, ts.SyntaxKind.StaticKeyword) || hasModifier(member, ts.SyntaxKind.DeclareKeyword)) continue;
    const name = member.name;
    const fieldName = ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) ? name.text : null;
    if (!fieldName) continue;
    const init = member.initializer ? unwrap(member.initializer) : undefined;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) continue; // a bound method, not state
    const readonly = hasModifier(member, ts.SyntaxKind.ReadonlyKeyword);
    if (!readonly) {
      fields.push(fieldName);
      continue;
    }
    const holdsContainer = init
      ? collectionInit(init) !== null || ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init)
      : member.type !== undefined && COLLECTION_TYPE.test(member.type.getText(sf));
    if (holdsContainer) fields.push(fieldName);
  }
  return fields;
}

/** Top-level classes in one parsed file, by name. */
function collectClasses(parsed: ParsedSource): Map<string, ClassInfo> {
  const out = new Map<string, ClassInfo>();
  for (const statement of parsed.sf.statements) {
    if (ts.isClassDeclaration(statement) && statement.name) {
      out.set(statement.name.text, { mutableFields: classMutableFields(statement, parsed.sf) });
    }
  }
  return out;
}

/** Identifiers mutated with `.set/.add/.delete/.clear(` anywhere in one file. */
function collectMutatedNames(parsed: ParsedSource, into: Set<string>): void {
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && MUTATORS.has(node.expression.name.text)
      && ts.isIdentifier(node.expression.expression)
    ) {
      into.add(node.expression.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.sf);
}

function isSetIntervalCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === 'setInterval';
  return ts.isPropertyAccessExpression(callee) && callee.name.text === 'setInterval';
}

function statementAnchor(statement: ts.Statement): string {
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) return statement.name.text;
  if (ts.isVariableStatement(statement)) {
    const first = statement.declarationList.declarations[0];
    if (first) return bindingNames(first.name)[0] ?? '<module>';
  }
  return '<module>';
}

/** Resolve the class a top-level `new C(...)` constructs, if it is in-repo. */
function resolveClass(parsed: ParsedSource, className: string, ctx: ScanContext): ClassInfo | null {
  const local = ctx.classes.get(parsed.path)?.get(className);
  if (local) return local;
  for (const statement of parsed.sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const element = bindings.elements.find((el) => el.name.text === className);
    if (!element) continue;
    const resolved = ctx.resolveImport(parsed.path, statement.moduleSpecifier.text);
    if (!resolved) return null;
    return ctx.classes.get(resolved)?.get(element.propertyName?.text ?? className) ?? null;
  }
  return null;
}

/** Every module-level mutable binding in one parsed file, as registry keys. */
function scanParsed(parsed: ParsedSource, ctx: ScanContext): string[] {
  const { path, sf } = parsed;
  const found: string[] = [];
  const on = (rule: Rule) => ctx.rules.has(rule);

  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement) || hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) continue;
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of statement.declarationList.declarations) {
      if (!isConst) {
        if (on('let')) found.push(...bindingNames(declaration.name).map((name) => `${path}#${name}`));
        continue;
      }
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const name = declaration.name.text;
      const init = declaration.initializer;
      const collection = collectionInit(init);
      if (collection) {
        if (on('collection') && (collection === 'empty' || ctx.mutatedNames.has(name))) found.push(`${path}#${name}`);
        continue;
      }
      if (isEmptyLiteral(init)) {
        if (on('empty-literal')) found.push(`${path}#${name}`);
        continue;
      }
      const inner = unwrap(init);
      if (on('singleton-field') && ts.isNewExpression(inner) && ts.isIdentifier(inner.expression)) {
        const info = resolveClass(parsed, inner.expression.text, ctx);
        if (info) found.push(...info.mutableFields.map((field) => `${path}#${name}.${field}`));
      }
    }
  }

  if (on('set-interval')) {
    const seen = new Map<string, number>();
    for (const statement of sf.statements) {
      const anchor = statementAnchor(statement);
      const visit = (node: ts.Node): void => {
        if (isSetIntervalCall(node)) {
          const count = (seen.get(anchor) ?? 0) + 1;
          seen.set(anchor, count);
          found.push(`${path}#setInterval@${anchor}${count > 1 ? `:${count}` : ''}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(statement);
    }
  }
  return found;
}

/** Scan fixture sources as if they were the whole repo (for the detector tests). */
function scanSources(sources: Record<string, string>, rules: Iterable<Rule> = ALL_RULES): string[] {
  const parsed = Object.entries(sources).map(([path, source]) => parse(source, path));
  const resolveImport = (_from: string, spec: string) => {
    const target = `${spec.replace(/^\.\//, '')}.ts`;
    return target in sources ? target : null;
  };
  const ctx = buildContext(parsed, rules, resolveImport);
  return parsed.flatMap((file) => scanParsed(file, ctx));
}

function buildContext(
  parsed: ParsedSource[],
  rules: Iterable<Rule>,
  resolveImport: ScanContext['resolveImport'],
): ScanContext {
  const mutatedNames = new Set<string>();
  const classes = new Map<string, Map<string, ClassInfo>>();
  for (const file of parsed) {
    collectMutatedNames(file, mutatedNames);
    classes.set(file.path, collectClasses(file));
  }
  return { rules: new Set(rules), mutatedNames, classes, resolveImport };
}

function check(found: Iterable<string>, registry: Record<string, StateClass>) {
  const foundSet = new Set(found);
  return {
    unclassified: [...foundSet].filter((key) => !(key in registry)).sort(),
    stale: Object.keys(registry).filter((key) => !foundSet.has(key)).sort(),
  };
}

// ── repo walk ───────────────────────────────────────────────────────────────

const REPO_ROOT = join(SRC_ROOT, '..', '..', '..');
const EE_ROOT = join(REPO_ROOT, 'ee');
const SCAN_ROOTS = [
  'apps/api/src',
  ...readdirSync(EE_ROOT)
    .filter((name) => existsSync(join(EE_ROOT, name, 'src')))
    .map((name) => `ee/${name}/src`),
];
const SKIP_DIRS = new Set(['node_modules', '__tests__', '__fixtures__', '__mocks__', 'testUtils']);

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry) && !/\.(test|spec)\.ts$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
  }
}

function scanRepo(): string[] {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walk(join(REPO_ROOT, root), files);
  const toRepoPath = (file: string) => relative(REPO_ROOT, file).split('\\').join('/');
  const parsed = files.map((file) => parse(readFileSync(file, 'utf8'), toRepoPath(file)));
  const resolveImport = (fromPath: string, spec: string) => {
    const resolved = resolveRelativeSpec(join(REPO_ROOT, fromPath), spec);
    return resolved ? toRepoPath(resolved) : null;
  };
  const ctx = buildContext(parsed, ALL_RULES, resolveImport);
  return parsed.flatMap((file) => scanParsed(file, ctx));
}

/** Keys `processLocalCaches.contract.test.ts` classifies (read from its map's source). */
function cacheContractKeys(): Set<string> {
  const source = readFileSync(join(SRC_ROOT, '__tests__', 'processLocalCaches.contract.test.ts'), 'utf8');
  return new Set([...source.matchAll(/^\s*'((?:apps|ee)\/[^'#]+#[^']+)':\s*\{/gm)].map((match) => match[1]!));
}

// ── tests ───────────────────────────────────────────────────────────────────

const FIXTURES: Record<Rule, { source: string; key: string }> = {
  collection: { source: 'const pending = new Map<string, number>();\n', key: 'fixture.ts#pending' },
  'empty-literal': { source: 'export const typeHolds: Record<string, () => boolean> = {};\n', key: 'fixture.ts#typeHolds' },
  let: { source: 'let lastSeenAt = 0;\n', key: 'fixture.ts#lastSeenAt' },
  'set-interval': { source: 'setInterval(() => sweep(), 1_000);\n', key: 'fixture.ts#setInterval@<module>' },
  'singleton-field': {
    source: [
      'export class SessionManager {',
      '  private sessions = new Map<string, number>();',
      '  private readonly limit = 5;',
      '  private readonly onTick = () => this.limit;',
      '  doWork() { return 1; }',
      '}',
      'export const sessionManager = new SessionManager();',
    ].join('\n'),
    key: 'fixture.ts#sessionManager.sessions',
  },
};

describe('process-local state scanner (W4a #14246)', () => {
  it('an unclassified module-level new Map() fails', () => {
    const found = scanSources({ 'fixture.ts': FIXTURES.collection.source });
    expect(check(found, {}).unclassified).toEqual(['fixture.ts#pending']);
    expect(check(found, { 'fixture.ts#pending': { kind: 'per-process-ok', reason: 'fixture' } }).unclassified).toEqual([]);
  });

  it('a module-level let holding mutable state fails', () => {
    const found = scanSources({ 'fixture.ts': 'let lastSeenAt = 0;\nexport let client: { n: number } | null = null, other = 1;\n' });
    expect(check(found, {}).unclassified).toEqual(['fixture.ts#client', 'fixture.ts#lastSeenAt', 'fixture.ts#other']);
  });

  it('a module-level setInterval fails', () => {
    const found = scanSources({
      'fixture.ts': [
        'setInterval(() => sweep(), 1_000);',
        'export function startSweeper() {',
        '  const timer = globalThis.setInterval(() => sweep(), 5_000);',
        '  setInterval(() => sweep(), 9_000);',
        '  return timer;',
        '}',
      ].join('\n'),
    });
    expect(check(found, {}).unclassified).toEqual([
      'fixture.ts#setInterval@<module>',
      'fixture.ts#setInterval@startSweeper',
      'fixture.ts#setInterval@startSweeper:2',
    ]);
  });

  it('a module-level empty literal that is filled later fails', () => {
    const found = scanSources({ 'fixture.ts': FIXTURES['empty-literal'].source });
    expect(check(found, {}).unclassified).toEqual(['fixture.ts#typeHolds']);
  });

  it('a stale registry key fails', () => {
    const found = scanSources({ 'fixture.ts': 'const pending = new Map();\n' });
    const registry: Record<string, StateClass> = {
      'fixture.ts#pending': { kind: 'per-process-ok', reason: 'fixture' },
      'fixture.ts#removed': { kind: 'constant' },
    };
    expect(check(found, registry)).toEqual({ unclassified: [], stale: ['fixture.ts#removed'] });
  });

  it('a class field on an exported singleton (streamingSessionManager) is covered by an explicit entry', () => {
    expect(scanSources({ 'fixture.ts': FIXTURES['singleton-field'].source })).toEqual(['fixture.ts#sessionManager.sessions']);
    // The class may live in another file; the singleton's file owns the key.
    expect(scanSources({
      'a.ts': FIXTURES['singleton-field'].source.replace(/\nexport const sessionManager.*$/, ''),
      'fixture.ts': "import { SessionManager } from './a';\nexport const sessionManager = new SessionManager();\n",
    })).toEqual(['fixture.ts#sessionManager.sessions']);
    expect(PROCESS_LOCAL_STATE['apps/api/src/services/streamingSessionManager.ts#streamingSessionManager.sessions']?.kind)
      .toBe('owner-routed');
  });

  it('does not report constants', () => {
    const found = scanSources({
      'fixture.ts': [
        "const KINDS = new Set(['a', 'b']);",
        "export const LIMITS: ReadonlyMap<string, number> = new Map([['a', 1]]);",
        'const MAX = 5;',
        "const CONFIG = { a: 1 };",
        'export const app = new Hono();',
        'function build() { const inner = new Map(); let n = 0; return { inner, n }; }',
        'declare let ambient: number;',
      ].join('\n'),
    });
    expect(found).toEqual([]);
  });

  it('a filled collection that some file mutates is state', () => {
    const found = scanSources({
      'a.ts': "export const registry = new Map([['x', 1]]);\n",
      'b.ts': "import { registry } from './a';\nregistry.set('y', 2);\n",
    });
    expect(found).toEqual(['a.ts#registry']);
  });

  it('each detector rule is load-bearing: dropping it lets its fixture through', () => {
    const outcomes = ALL_RULES.map((rule) => {
      const { source, key } = FIXTURES[rule];
      const withRule = scanSources({ 'fixture.ts': source }).includes(key);
      const withoutRule = scanSources({ 'fixture.ts': source }, ALL_RULES.filter((r) => r !== rule)).includes(key);
      return { rule, withRule, withoutRule };
    });
    expect(outcomes).toEqual(ALL_RULES.map((rule) => ({ rule, withRule: true, withoutRule: false })));
  });
});

const REASON_TOO_THIN = /^(?:safe|fine|ok|okay|n\/a|none|todo|tbd|per-process)\.?$/i;
const TRACKING = /^(?:#\d+|W\d[\w.-]*)(?:\b|$)/;

/** The rule each class must satisfy; returns a problem or null. */
function classProblem(entry: StateClass): string | null {
  switch (entry.kind) {
    case 'constant':
      return null;
    case 'per-process-ok':
      return entry.reason.trim().length < 20 || REASON_TOO_THIN.test(entry.reason.trim())
        ? 'per-process-ok needs a reason that states the bound with N processes'
        : null;
    case 'cluster-shared':
      return /\b(?:redis|postgres)\b/i.test(entry.store) ? null : 'cluster-shared must name Redis or Postgres as its store';
    case 'owner-routed':
      return /^W\d/.test(entry.wave) ? null : 'owner-routed must name its routing wave (W2c, W3a1, …)';
    case 'cluster-unsafe':
      return TRACKING.test(entry.tracking) ? null : 'cluster-unsafe must link an issue (#123) or a plan wave (W4e)';
    default:
      return `unknown class ${(entry as { kind: string }).kind}`;
  }
}

describe('module-level mutable state is classified for N API processes (W4a #14246)', () => {
  const found = scanRepo();
  const foundSet = new Set(found);
  const covered = cacheContractKeys();
  // A field of a singleton the cache contract classifies (`x.entries` of a
  // HotPathTtlCache `x`) is covered by that classification too.
  const isCovered = (key: string) => covered.has(key) || covered.has(key.replace(/#([^#.]+)\..+$/, '#$1'));
  const mine = found.filter((key) => !isCovered(key));

  it('the walk is not vacuous', () => {
    expect(SCAN_ROOTS).toContain('ee/workspace/src');
    for (const key of [
      'apps/api/src/routes/devPush.ts#pendingDownloads',
      'apps/api/src/services/streamingSessionManager.ts#streamingSessionManager.sessions',
      'apps/api/src/services/streamingSessionManager.ts#setInterval@StreamingSessionManager',
      'apps/api/src/services/commandClaimEligibility.ts#typeHolds',
    ]) {
      expect(foundSet.has(key), key).toBe(true);
    }
    expect(found.length).toBe(foundSet.size); // keys are unique
    expect(covered.size).toBeGreaterThan(90);
    // The cache contract's map was read (not vacuously empty), and its keys are the ones skipped here.
    expect(covered.has('apps/api/src/services/agentOrgSettingsCache.ts#orgAgentUpdateConfigCache')).toBe(true);
    expect(isCovered('apps/api/src/services/agentOrgSettingsCache.ts#orgAgentUpdateConfigCache.entries')).toBe(true);
    expect(mine.length).toBeGreaterThan(1000);
  });

  it('every binding is classified, and every classified binding still exists', () => {
    const { unclassified, stale } = check(mine, PROCESS_LOCAL_STATE);
    expect(
      unclassified,
      `classify each in src/__tests__/processLocalState.registry.ts (classes in its header):\n${unclassified.join('\n')}`,
    ).toEqual([]);
    expect(stale, 'these bindings are gone or renamed; update processLocalState.registry.ts').toEqual([]);
    const twice = Object.keys(PROCESS_LOCAL_STATE).filter(isCovered);
    expect(twice, 'already classified by processLocalCaches.contract.test.ts; remove from this registry').toEqual([]);
  });

  it('each entry states what its class requires', () => {
    const problems = Object.entries(PROCESS_LOCAL_STATE)
      .map(([key, entry]) => [key, classProblem(entry)] as const)
      .filter(([, problem]) => problem !== null)
      .map(([key, problem]) => `${key}: ${problem}`);
    expect(problems).toEqual([]);
  });

  it('cluster-unsafe is empty or every entry links an issue or a wave (spec W4 acceptance)', () => {
    const unlinked = Object.entries(PROCESS_LOCAL_STATE)
      .filter(([, entry]) => entry.kind === 'cluster-unsafe' && !TRACKING.test(entry.tracking))
      .map(([key]) => key);
    expect(unlinked).toEqual([]);
  });

});

/**
 * The patch-hold dependency (plan state table, "Patch-hold registry"): the
 * claim path delays `install_patches` inside a suppression window only if
 * `services/patchJobFinalizer.ts` has registered its hold in this process.
 * Every full API process loads it at boot through index.ts → routes/agentWs →
 * services/commandResultHandlers → patchJobFinalizer. An entry point that
 * skipped that chain would claim without the hold, so both halves are pinned.
 */
describe('the patch-hold dependency stays true for every API process (W4a #14246)', () => {
  it('the API entry closure registers the install_patches type hold at boot', async () => {
    // Static half: index.ts reaches patchJobFinalizer through static imports
    // only (a dynamic import would load it only once some result arrived),
    // and the registration is a top-level statement of that module.
    const closure = importClosure(join(SRC_ROOT, 'index.ts'), { followDynamic: false });
    const finalizer = join(SRC_ROOT, 'services', 'patchJobFinalizer.ts');
    expect(closure.has(finalizer)).toBe(true);
    const sf = ts.createSourceFile(finalizer, readFileSync(finalizer, 'utf8'), ts.ScriptTarget.Latest, false);
    const registersAtTopLevel = sf.statements.some((statement) => {
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
      const { expression: callee, arguments: args } = statement.expression;
      return ts.isIdentifier(callee) && callee.text === 'registerTypeHold'
        && args[0] !== undefined && ts.isStringLiteral(args[0]) && args[0].text === 'install_patches';
    });
    expect(registersAtTopLevel).toBe(true);

    // Runtime half: a cold import of the API entry (VITEST keeps bootstrap()
    // from running), with no command result handled first, leaves the hold
    // registered.
    const { typeHolds } = await import('../services/commandClaimEligibility');
    expect(typeHolds.install_patches, 'nothing has loaded the finalizer yet (cold)').toBeUndefined();
    await import('../index');
    expect(typeof typeHolds.install_patches).toBe('function');
  }, 180_000);
});

/**
 * The part of ON CONFLICT that names the index must be literal SQL, never a
 * bound value: the target, and the predicate of a partial index.
 *
 * `ON CONFLICT (<columns or expressions>) WHERE <predicate>` names a unique
 * index by repeating its definition. Postgres matches the two while it plans
 * the statement. With `where: eq(table.status, 'x')` drizzle sends `status = $1`,
 * and `COALESCE(ring_id, ${NIL_UUID})` in a target sends a parameter as well:
 * a custom plan knows the value and finds the index, a generic plan does not
 * and fails with 42P10 ("there is no unique or exclusion constraint matching
 * the ON CONFLICT specification"). A prepared statement (DB_AUTO_PREPARE=on)
 * gets a generic plan from about its sixth execution on a connection, so the
 * same insert works a few times and then fails until the connection closes.
 *
 * onConflictGenericPlan.integration.test.ts shows it on real Postgres.
 *
 * The sweep is an AST walk over `target`, `where` and `targetWhere` of every
 * `onConflictDo…` and over every raw `ON CONFLICT … DO`. A part passes only when
 * it is built from `sql` text, columns, and the operators in SAFE_OPERATORS.
 * Anything it cannot follow counts as a hit: write it in place, or as a `const`
 * in the same file. Known limit: a config object that is changed after it was
 * created is read as it was created.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTableColumns, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as workspaceOrgSettingsSchema from '@breeze/ext-workspace/src/schema/orgSettings';
import * as workspaceSchema from '@breeze/ext-workspace/src/schema/workspace';
import * as schema from '../db/schema';

const apiSrc = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(apiSrc, '../../..');
const ROOTS = [apiSrc, join(repo, 'ee/workspace/src')];

/** Drizzle helpers that send no parameter when their arguments send none. */
const SAFE_OPERATORS = new Set(['isNull', 'isNotNull', 'and', 'or', 'not']);

const tables = new Map<string, Set<string>>();
for (const [name, value] of Object.entries({ ...workspaceSchema, ...workspaceOrgSettingsSchema, ...schema })) {
  if (is(value, PgTable)) tables.set(name, new Set(Object.keys(getTableColumns(value))));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['__tests__', 'testUtils', 'node_modules'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !/\.(test|spec|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

interface Found { line: number; text: string; reason: string | null }

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;

/** Every ON CONFLICT target and predicate of a file; `reason` says why one may send a parameter. */
function conflictArbiters(source: string, file = 'x.ts'): Found[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];

  /** `import { securityAgentDeviceStatus as t }`: t -> securityAgentDeviceStatus. */
  const imported = new Map<string, string>();
  for (const statement of sf.statements) {
    const names = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!names || !ts.isNamedImports(names)) continue;
    for (const { name, propertyName } of names.elements) if (propertyName) imported.set(name.text, propertyName.text);
  }

  /** The `const` a name refers to, from the innermost enclosing block outwards. */
  const initializer = (id: ts.Identifier): ts.Expression | undefined => {
    for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
      // A parameter of this name hides every const further out.
      if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText().match(/[\w$]+/g)?.includes(id.text))) return undefined;
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        const hit = statement.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === id.text);
        if (hit?.initializer) return unwrap(hit.initializer);
      }
    }
    return undefined;
  };

  const isColumn = (raw: ts.Expression): boolean => {
    const node = unwrap(raw);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const root = node.expression;
      const alias = tables.has(root.text) ? undefined : initializer(root);
      const table = alias && ts.isIdentifier(alias) ? alias.text : imported.get(root.text) ?? root.text;
      return tables.get(table)?.has(node.name.text) ?? false;
    }
    if (ts.isConditionalExpression(node)) return isColumn(node.whenTrue) && isColumn(node.whenFalse);
    if (ts.isIdentifier(node)) {
      const value = initializer(node);
      return value ? isColumn(value) : false;
    }
    return false;
  };

  const problem = (raw: ts.Expression): string | null => {
    const node = unwrap(raw);
    if (isColumn(node)) return null;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(problem).find((reason) => reason !== null) ?? null;
    if (ts.isIdentifier(node)) {
      const value = initializer(node);
      return value ? problem(value) : `cannot follow ${node.text}`;
    }
    if (ts.isConditionalExpression(node)) return problem(node.whenTrue) ?? problem(node.whenFalse);
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText() === 'sql') {
      if (ts.isNoSubstitutionTemplateLiteral(node.template)) return null;
      const bound = node.template.templateSpans.find((span) => problem(span.expression) !== null);
      return bound ? `binds \${${bound.expression.getText()}}` : null;
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText();
      if (name === 'sql.raw') {
        return node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) ? null : 'sql.raw of a computed text';
      }
      if (!SAFE_OPERATORS.has(name)) return `${name}() binds its value`;
      return node.arguments.map(problem).find((reason) => reason !== null) ?? null;
    }
    return `cannot follow ${node.getText()}`;
  };

  const add = (node: ts.Node, reason: string | null) => found.push({
    line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    text: node.getText().replace(/\s+/g, ' '),
    reason,
  });

  /** The target and predicates of a conflict config: an object, a const that holds one, or a choice of two. */
  const config = (raw: ts.Expression): void => {
    const node = unwrap(raw);
    if (ts.isIdentifier(node)) {
      const value = initializer(node);
      if (value) config(value);
      else add(node, `cannot follow ${node.text}`);
    } else if (ts.isConditionalExpression(node)) {
      config(node.whenTrue);
      config(node.whenFalse);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          // `...(cond ? { setWhere } : {})`: setWhere is no index predicate.
          config(property.expression);
          continue;
        }
        const name = property.name && (ts.isStringLiteralLike(property.name) ? property.name.text : property.name.getText());
        if (name !== 'target' && name !== 'where' && name !== 'targetWhere') continue;
        if (ts.isPropertyAssignment(property)) add(property, problem(property.initializer));
        else if (ts.isShorthandPropertyAssignment(property)) add(property, problem(property.name));
        else add(property, 'cannot follow the property');
      }
    } else {
      add(node, `cannot follow ${node.getText()}`);
    }
  };

  /** Raw SQL: a string, or a template with or without a tag. */
  const raw = (node: ts.StringLiteralLike | ts.TemplateExpression): void => {
    // One text with a marker per `${}`, then only the part between ON CONFLICT and DO.
    const spans = ts.isTemplateExpression(node) ? node.templateSpans : [];
    const text = ts.isTemplateExpression(node)
      ? node.head.text + spans.map((span, i) => `\u0001${i}\u0002${span.literal.text}`).join('')
      : node.text;
    // Without a tag `${}` is pasted as text; only `$1` is a parameter there.
    const binds = ts.isTaggedTemplateExpression(node.parent);
    for (const [arbiter] of text.matchAll(/\bon\s+conflict\b[\s\S]*?\bdo\s+(?:nothing|update)\b/gi)) {
      const bound = [...arbiter.matchAll(/\u0001(\d+)\u0002/g)].map(([, index]) => spans[Number(index)]!.expression)
        .find((expression) => binds && problem(expression) !== null);
      const numbered = arbiter.match(/\$\d+/)?.[0];
      const reason = bound ? `binds \${${bound.getText()}}` : numbered ? `binds ${numbered}` : null;
      found.push({
        line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        text: arbiter.replace(/\u0001(\d+)\u0002/g, (_, index) => `\${${spans[Number(index)]!.expression.getText()}}`).replace(/\s+/g, ' '),
        reason,
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && /^onConflictDo(Nothing|Update)$/.test(node.expression.name.text) && node.arguments[0]) {
      config(node.arguments[0]);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) raw(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * Reviewed parts that the walk cannot follow but that send no parameter.
 * Key: `<path from the repo root>::<text>`. Each needs a reason.
 */
const REVIEWED: Record<string, string> = {
  'apps/api/src/services/assetPlacement.ts::targetWhere: sql`${column} is not null`':
    'subjectColumn() returns one of two columns of the table, never a value',
  'apps/api/src/services/assetPlacement.ts::target: column': 'the same column',
};

const hits = (code: string) => conflictArbiters(code).filter(({ reason }) => reason);

describe('the walk', () => {
  it.each([
    ['eq', "q.onConflictDoNothing({ target: a, where: eq(actionIntents.status, 'approved') })"],
    ['inArray', 'q.onConflictDoNothing({ target: a, where: inArray(actionIntents.status, LIVE) })'],
    ['a value in sql', 'q.onConflictDoUpdate({ target: a, targetWhere: sql`${actionIntents.status} = ${status}`, set: {} })'],
    ['a value inside and()', "q.onConflictDoUpdate({ target: a, targetWhere: and(isNull(actionIntents.taskId), eq(actionIntents.status, 'x')), set: {} })"],
    ['a const', "const live = eq(actionIntents.status, 'x'); q.onConflictDoNothing({ target: a, where: live })"],
    ['a const config', "const c = { target: a, where: eq(actionIntents.status, 'x') }; q.onConflictDoNothing(c)"],
    ['one side of a choice', "q.onConflictDoNothing({ target: a, where: x ? sql`a IS NULL` : eq(actionIntents.status, 'x') })"],
    ['a parameter', 'function f(where: SQL) { q.onConflictDoNothing({ target: a, where }) }'],
    ['a parameter that hides a const', 'const where = sql`a IS NULL`; function f(where: SQL) { q.onConflictDoNothing({ target: a, where }) }'],
    ['a quoted key', "q.onConflictDoNothing({ target: a, 'where': eq(actionIntents.status, 'x') })"],
    ['a value in the target', 'q.onConflictDoNothing({ target: [a, sql`COALESCE(${actionIntents.taskId}, ${NIL})`] })'],
    ['a property that is no column', 'q.onConflictDoNothing({ target: a, where: sql`status = ${input.status}` })'],
    ['raw SQL', 'db.execute(sql`INSERT INTO t VALUES (1) ON CONFLICT (a) WHERE status = ${status} DO NOTHING`)'],
    ['raw SQL after a nested bracket', "db.execute(sql`INSERT INTO t VALUES (1) ON CONFLICT (a, COALESCE(b, '')) WHERE c = ${c} DO NOTHING`)"],
    ['a value in a raw target', 'db.execute(sql`INSERT INTO t VALUES (1) ON CONFLICT (a, COALESCE(b, ${NIL}::uuid)) DO UPDATE SET c = 1`)'],
    ['a numbered parameter in plain text', "client.unsafe('INSERT INTO t VALUES (1) ON CONFLICT (a) WHERE b = $1 DO NOTHING', [b])"],
  ])('reports %s', (_name, code) => {
    expect(hits(`const a = actionIntents.orgId; ${code}`)).toHaveLength(1);
  });

  it.each([
    ['literal sql', "q.onConflictDoNothing({ target: a, where: sql`${actionIntents.status} IN ('approved')` })", 2],
    ['sql.raw', "q.onConflictDoNothing({ target: a, where: sql.raw('a IS NULL') })", 2],
    ['isNotNull', 'q.onConflictDoUpdate({ target: a, targetWhere: isNotNull(actionIntents.taskId), set: {} })', 2],
    ['an alias of a table', 'const t = actionIntents; q.onConflictDoUpdate({ target: a, targetWhere: isNull(t.taskId), set: {} })', 2],
    ['a table imported under another name', "import { actionIntents as t } from '../db/schema'; q.onConflictDoUpdate({ target: a, targetWhere: isNull(t.taskId), set: {} })", 2],
    ['setWhere, which only filters the update', "q.onConflictDoUpdate({ target: a, set: {}, setWhere: eq(actionIntents.status, 'x') })", 1],
    ['a value outside the conflict clause', 'db.execute(sql`INSERT INTO t VALUES (${v}) ON CONFLICT (a) WHERE b IS NULL DO UPDATE SET c = ${v}`)', 1],
  ])('accepts %s', (_name, code, count) => {
    const found = conflictArbiters(`const a = actionIntents.orgId; ${code}`);
    expect(found.filter(({ reason }) => reason)).toEqual([]);
    expect(found).toHaveLength(count);
  });
});

describe('ON CONFLICT in the server code', () => {
  const found = ROOTS.flatMap(sourceFiles).flatMap((path) => {
    const source = readFileSync(path, 'utf8');
    if (!/onConflictDo|on\s+conflict/i.test(source)) return [];
    const file = relative(repo, path);
    return conflictArbiters(source, path).map((hit) => ({ ...hit, file, key: `${file}::${hit.text}` }));
  });

  it('names its index in literal SQL', () => {
    expect(found.length).toBeGreaterThan(300); // the walk still sees the code
    expect(found.filter((hit) => hit.reason && !REVIEWED[hit.key]).map((hit) => `${hit.file}:${hit.line} ${hit.reason}`)).toEqual([]);
  });

  it('has no reviewed entry that is no longer needed', () => {
    const open = new Set(found.filter((hit) => hit.reason).map((hit) => hit.key));
    expect(Object.keys(REVIEWED).filter((key) => !open.has(key))).toEqual([]);
  });
});

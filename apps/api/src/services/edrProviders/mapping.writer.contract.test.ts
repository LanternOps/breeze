import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// ============================================================================
// EDR W05.1 (#8169): every write that MAPS a vendor tenant takes the guard.
//
// "One live mapping per vendor tenant" is an advisory lock plus a check
// (mappingGuard.ts), not a constraint, so it holds only while every statement
// that can set edr_tenants.org_id runs behind it. This sweep pins the writers:
// a third one, or one that writes before it asks, fails here.
//
// It reads one statement at a time, so a write through another name for the table
// (an alias, a function argument, an object property) would be hidden from it.
// So outside its declaration the table may stand only where a query names it,
// and anything else fails below. A payload built in another function is
// reported as unreadable and must be listed in OPAQUE_WRITERS. "Behind the
// guard" means the call comes first in the same function; that a hit really
// stops the write is proved by mapping.test.ts and the integration suite.
// ============================================================================

const API_SRC = path.resolve(__dirname, '../..');
const GUARD = 'lockAndFindOtherMapping';

/** The only two writers of a mapping. */
const MAPPING_WRITERS = [
  'services/edrProviders/mapping.ts::autoMapEdrTenants',
  'services/edrProviders/mapping.ts::remapEdrTenant',
];

/**
 * Writes whose payload is not one plain object literal, so the sweep cannot read
 * every column off the statement. The function itself must not name org_id as a
 * column; each entry says what it writes instead.
 */
const OPAQUE_WRITERS: Record<string, string> = {
  'services/edrProviders/persist.ts::upsertTenants':
    'Discovery upsert: values built in the function, org_id deliberately left out (the mapping is a human decision).',
  'services/edrProviders/installerMaterial.ts::persistInstallerOutcomes':
    'Sealed installer material and its fetch outcome.',
  'services/edrProviders/installerMaterial.ts::clearTenantInstallerMaterial':
    'Clears the installer material columns.',
};

/**
 * Generic machinery that sets org_id on a table named at run time. None of it
 * can create a second mapping, so none of it takes the guard.
 */
const GENERIC_ORG_WRITERS: Record<string, string> = {
  'services/orgMergeExecutors.ts':
    'Org merge repoint: moves the loser\'s rows to the survivor. A vendor tenant mapped once stays mapped once.',
  'services/deviceOrgMove/moveDeviceOrgInTransaction.ts':
    'Device move: only tables keyed by a device or its tickets. edr_tenants has neither.',
  'services/ticketMerge/movers.ts':
    'Ticket merge: WHERE ticket_id. edr_tenants has no ticket_id.',
  'services/ticketService.ts':
    'Ticket move: WHERE ticket_id. edr_tenants has no ticket_id.',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__' || entry === 'dist') continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

interface WriteSite {
  /** `<file>::<enclosing function>` */
  key: string;
  setsOrg: boolean;
  opaque: boolean;
  /** The guard is called in the same function, before this statement. */
  guardedBefore: boolean;
  functionText: string;
}

const namesTable = (text: string): boolean => /(^|\.)edrTenants$/.test(text.trim());

function enclosingFunction(node: ts.Node): { name: string; node: ts.Node } {
  let named: { name: string; node: ts.Node } | null = null;
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) named = { name: cur.name.text, node: cur };
    else if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur))
      && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)
    ) named = { name: cur.parent.name.text, node: cur };
  }
  return named ?? { name: '<module>', node: node.getSourceFile() };
}

/** Column names a drizzle payload sets, and whether some of them cannot be read here. */
function payloadColumns(arg: ts.Expression | undefined): { columns: string[]; opaque: boolean } {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return { columns: [], opaque: true };
  const columns: string[] = [];
  let opaque = false;
  for (const prop of arg.properties) {
    if (ts.isSpreadAssignment(prop)) opaque = true;
    else if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) columns.push(prop.name.text);
    else opaque = true;
  }
  return { columns, opaque };
}

function findTenantWrites(file: string, text: string): WriteSite[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sites: WriteSite[] = [];

  const add = (node: ts.Node, setsOrg: boolean, opaque: boolean): void => {
    const fn = enclosingFunction(node);
    let guardedBefore = false;
    const visit = (child: ts.Node): void => {
      if (ts.isCallExpression(child) && child.expression.getText() === GUARD && child.getEnd() <= node.getStart()) guardedBefore = true;
      ts.forEachChild(child, visit);
    };
    visit(fn.node);
    sites.push({ key: `${file}::${fn.name}`, setsOrg, opaque, guardedBefore, functionText: fn.node.getText() });
  };

  const visit = (node: ts.Node): void => {
    // db.update(edrTenants).set({...}) / db.insert(edrTenants).values(...).onConflictDoUpdate({ set })
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ['update', 'insert'].includes(node.expression.name.text)
      && node.arguments[0] && namesTable(node.arguments[0].getText())
    ) {
      let setsOrg = false;
      let opaque = false;
      let payloads = 0;
      let link: ts.Node = node;
      while (ts.isPropertyAccessExpression(link.parent) && ts.isCallExpression(link.parent.parent)) {
        const call = link.parent.parent;
        const method = link.parent.name.text;
        let payload: ts.Expression | undefined;
        if (method === 'set' || method === 'values') payload = call.arguments[0];
        if (method === 'onConflictDoUpdate') {
          const config = call.arguments[0];
          const set = config && ts.isObjectLiteralExpression(config)
            ? config.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'set')
            : undefined;
          payload = set?.initializer;
        }
        if (['set', 'values', 'onConflictDoUpdate'].includes(method)) {
          payloads += 1;
          const read = payloadColumns(payload);
          setsOrg ||= read.columns.includes('orgId');
          opaque ||= read.opaque;
        }
        link = call;
      }
      // No payload in the chain: the statement is finished somewhere this sweep does not look.
      add(node, setsOrg, opaque || payloads === 0);
    }
    // Raw SQL naming the table, literally or as ${edrTenants}. Any assignment-shaped org_id counts
    // (SET org_id =, a tuple, ON CONFLICT DO UPDATE); one inside a WHERE does not.
    if (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) {
      const raw = node.getText()
        .replace(/\$\{(?:\w+\.)*edrTenants\}|\$\{sql\.identifier\(\s*['"`]edr_tenants['"`]\s*\)\}/g, 'edr_tenants');
      const update = /UPDATE\s+(?:ONLY\s+)?(?:"?public"?\.)?"?edr_tenants"?[\s\S]*?\bSET\b([\s\S]*)/i.exec(raw);
      const insert = /INSERT\s+INTO\s+(?:"?public"?\.)?"?edr_tenants"?\s*(\()?([\s\S]*)/i.exec(raw);
      if (update) add(node, /(?:\bSET|[,(]|^)\s*"?org_id"?\s*[=,)]/i.test(update[1]!), false);
      if (insert) add(node, !insert[1] || /(?:\bSET|[,(]|^)\s*"?org_id"?\s*[=,)]/i.test(insert[2]!), false);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/** Query methods whose first argument is the table itself. */
const TABLE_ARGUMENT_OF = new Set(['from', 'update', 'insert', 'delete', 'leftJoin', 'innerJoin', 'rightJoin', 'fullJoin']);

/**
 * Every place the table is used as a plain value outside a query, where a write
 * could reach it under a name this sweep does not know. Allowed: its columns, the
 * table argument of a query method, `of:` in a row lock, `typeof` and an import
 * under its own name.
 */
function tableEscapes(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const escapes: string[] = [];
  const allowed = (id: ts.Identifier): boolean => {
    // `schema.edrTenants` is the table too: judge where the whole expression stands.
    const table: ts.Node = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
    const { parent } = table;
    if (ts.isPropertyAccessExpression(parent)) return parent.expression === table;
    if (ts.isImportSpecifier(parent)) return parent.propertyName === undefined;
    if (ts.isPropertyAssignment(parent)) return parent.initializer === table && parent.name.getText() === 'of';
    if (ts.isCallExpression(parent)) {
      return parent.arguments[0] === table
        && ts.isPropertyAccessExpression(parent.expression) && TABLE_ARGUMENT_OF.has(parent.expression.name.text);
    }
    let type: ts.Node = parent;
    while (ts.isQualifiedName(type)) type = type.parent;
    return ts.isTypeQueryNode(type);
  };
  const visit = (node: ts.Node): void => {
    // The string too: `schema['edrTenants']`.
    if ((ts.isIdentifier(node) && node.text === 'edrTenants' && !allowed(node)) || (ts.isStringLiteralLike(node) && node.text === 'edrTenants')) {
      escapes.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return escapes;
}

/** `UPDATE ${<table chosen at run time>} ... SET ... org_id =` */
const GENERIC_ORG_WRITE = /UPDATE\s+"?\$\{(?!sql\.identifier\('[a-z_]+'\)\})[^}]*\}"?(?:\s+(?:AS\s+)?\w+)?\s+SET\s+(?:(?:(?!\b(?:FROM|WHERE)\b)[^;`])*,\s*)?"?org_id"?\s*=/i;

const FILES = walk(API_SRC).map((f) => path.relative(API_SRC, f).split(path.sep).join('/'));
const read = (f: string) => readFileSync(path.join(API_SRC, f), 'utf8');
const SITES = FILES
  .map((f) => ({ f, text: read(f) }))
  .filter(({ text }) => /edrTenants|edr_tenants/.test(text))
  .flatMap(({ f, text }) => findTenantWrites(f, text));

describe('edr_tenants mapping writers', () => {
  it('scans a real file set and recognises every write shape (controls)', () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(SITES.length).toBeGreaterThan(10);

    const one = (body: string) => findTenantWrites('x.ts', `async function f(tx: any, v: any) { ${body} }`)[0];
    expect(one('await tx.update(edrTenants).set({ orgId: v }).where(v);')).toMatchObject({ setsOrg: true, guardedBefore: false });
    expect(one('await tx.update(schema.edrTenants).set({ orgId }).where(v);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.insert(edrTenants).values({ connectionId: v, orgId: v });')).toMatchObject({ setsOrg: true });
    expect(one('await tx.insert(edrTenants).values({ a: 1 }).onConflictDoUpdate({ target: v, set: { orgId: v } });')).toMatchObject({ setsOrg: true });
    expect(one('await tx.update(edrTenants).set({ ...v });')).toMatchObject({ setsOrg: false, opaque: true });
    expect(one('await tx.update(edrTenants).set({ endpointCount: 0 }).where(eq(edrTenants.orgId, v));')).toMatchObject({ setsOrg: false, opaque: false });
    expect(one('await tx.execute(sql`UPDATE edr_tenants AS t SET org_id = ${v} WHERE t.id = ${v}`);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`UPDATE ${edrTenants} SET mapping_source = ${v}, org_id = ${v}`);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`UPDATE edr_tenants SET endpoint_count = 0 WHERE org_id = ${v} AND org_id = ${v}`);')).toMatchObject({ setsOrg: false });
    expect(one('await tx.execute(sql`UPDATE public.edr_tenants SET org_id = ${v}`);')).toMatchObject({ setsOrg: true });
    expect(one("await tx.execute(sql`UPDATE ${sql.identifier('edr_tenants')} SET org_id = ${v}`);")).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`UPDATE edr_tenants SET (org_id, mapping_source) = (${v}, ${v})`);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`UPDATE edr_tenants SET n = (SELECT 1 FROM x WHERE y), org_id = ${v}`);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`INSERT INTO edr_tenants (id) VALUES (${v})`);')).toMatchObject({ setsOrg: false });
    expect(one('await tx.execute(sql`INSERT INTO edr_tenants (id, org_id) VALUES (${v}, ${v})`);')).toMatchObject({ setsOrg: true });
    expect(one('await tx.execute(sql`INSERT INTO edr_tenants (id) VALUES (${v}) ON CONFLICT (id) DO UPDATE SET org_id = ${v}`);')).toMatchObject({ setsOrg: true });
    expect(one('const q = tx.update(edrTenants); await q.set({ orgId: v });')).toMatchObject({ opaque: true });
    expect(one(`await ${GUARD}(tx, v); await tx.update(edrTenants).set({ orgId: v });`)).toMatchObject({ guardedBefore: true });
    expect(one(`await tx.update(edrTenants).set({ orgId: v }); await ${GUARD}(tx, v);`)).toMatchObject({ guardedBefore: false });

    expect(GENERIC_ORG_WRITE.test('sql`UPDATE ${sql.identifier(table)} SET org_id = ${x}`')).toBe(true);
    expect(GENERIC_ORG_WRITE.test("sql`UPDATE ${sql.identifier('tickets')} SET org_id = ${x}`")).toBe(false);
    expect(GENERIC_ORG_WRITE.test('sql`UPDATE ${t} AS c SET updated_at = now(), org_id = ${x}`')).toBe(true);
    expect(GENERIC_ORG_WRITE.test('sql`UPDATE ${t} SET status = 1 WHERE org_id = ${x}`')).toBe(false);
    expect(GENERIC_ORG_WRITE.test('sql`UPDATE ${t} AS c SET x = s.id FROM p s WHERE s.a = 1, org_id = 2`')).toBe(false);
  });

  it('org_id is set in exactly the two mapping functions', () => {
    expect([...new Set(SITES.filter((s) => s.setsOrg).map((s) => s.key))].sort()).toEqual(MAPPING_WRITERS);
  });

  it('both take the vendor-tenant lock and check before they write', () => {
    expect(SITES.filter((s) => s.setsOrg && !s.guardedBefore).map((s) => s.key)).toEqual([]);
  });

  it('a write the sweep cannot fully read is reviewed, and its function names no org_id column', () => {
    const opaque = SITES.filter((s) => s.opaque && !s.setsOrg);
    expect([...new Set(opaque.map((s) => s.key))].sort()).toEqual(Object.keys(OPAQUE_WRITERS).sort());
    expect(opaque.filter((s) => /(?<!\.)\borgId\s*[:,}]|\borg_id\s*=/.test(s.functionText)).map((s) => s.key)).toEqual([]);
  });

  it.each([
    ['passed to a function', 'await setOrg(tx, edrTenants, orgId);'],
    ['passed first, to something that is not a query method', 'await setOrg(edrTenants, tx, orgId);'],
    ['stored as an object property', 'const spec = { table: edrTenants };'],
    ['stored under its own name', 'const tables = { edrTenants };'],
    ['destructured from the schema with a rename', 'const { edrTenants: t } = schema;'],
    ['imported with a rename', "import { edrTenants as t } from 'x';"],
    ['assigned', 'const t = edrTenants;'],
    ['assigned off a namespace', 'const t = schema.edrTenants;'],
    ['put in a list', 'for (const t of [edrTenants]) {}'],
    ['aliased', "const t = alias(edrTenants, 't');"],
    ['returned', 'const f = () => edrTenants;'],
    ['read by string', "const t = schema['edrTenants'];"],
  ])('the table %s is an escape', (_label, code) => {
    expect(tableEscapes('x.ts', code)).toEqual(['x.ts:1']);
  });

  it.each([
    "import { edrConnections, edrTenants } from 'x';",
    'db.select({ id: edrTenants.id }).from(edrTenants).where(eq(edrTenants.orgId, x));',
    'db.select().from(a).innerJoin(edrTenants, eq(edrTenants.id, a.tenantId)).leftJoin(schema.edrTenants, on);',
    'db.update(edrTenants).set({ a: 1 }); db.insert(edrTenants).values({ a: 1 }); db.delete(edrTenants);',
    "q.for('update', { of: edrTenants });",
    'let v: Partial<typeof edrTenants.$inferInsert>; let w: typeof edrTenants;',
  ])('a query position is not: %s', (code) => {
    expect(tableEscapes('x.ts', code)).toEqual([]);
  });

  it('the table is named only where a query names it, so no write can hide from this sweep', () => {
    const SCHEMA = 'db/schema/edrProviders.ts';
    const escapes = FILES.filter((f) => /edrTenants/.test(read(f))).flatMap((f) => tableEscapes(f, read(f)));
    // Exactly one: the declaration.
    expect(escapes.map((e) => e.replace(/:\d+$/, ''))).toEqual([SCHEMA]);
  });

  it('only reviewed generic machinery sets org_id on a table named at run time', () => {
    expect(FILES.filter((f) => GENERIC_ORG_WRITE.test(read(f))).sort()).toEqual(Object.keys(GENERIC_ORG_WRITERS).sort());
  });
});

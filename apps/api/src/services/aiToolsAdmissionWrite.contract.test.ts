/**
 * Contract (#13824 A5, spec §8 ruling 5): no AI or MCP tool admits,
 * dismisses, removes, undismisses or keeps a device in a reviewed group.
 * Those are a person's decisions, made through `POST /groups/:id/admissions`
 * (`routes/groupsAdmissions.ts`: an interactive session, MFA where the
 * deployment requires it, `devices:write` and `devices:execute`), which writes
 * through `decideGroupAdmissions`
 * (`services/groupAdmissions.ts`).
 *
 * The suite reads source, not a list someone keeps: it builds the static
 * import graph (relative `import`, `export … from` and `import()`) from every
 * module that registers or executes an assistant tool, the MCP server route,
 * the chat SDK tool bridge, the intent release worker and Wisp, and checks
 * that:
 *
 *  1. the admission route module is not reachable;
 *  2. no module but `groupAdmissions.ts` names `decideGroupAdmissions`, and
 *     that file never calls it itself;
 *  3. the only statements that create or change an admission row are in
 *     `writeDecisions`, which only `decideGroupAdmissions` calls;
 *  4. every statement that deletes admission rows is in a file listed in
 *     `ADMISSION_DELETES` with what ends them. None is a tool's decision about
 *     a device: an assistant-confirmed move into review clears the group's
 *     admissions for a fresh set, and only a person confirms leaving review.
 *
 * The graph walk and the scans are pure functions over source text, tested
 * on fixtures at the bottom, so the fixtures drive the code that runs
 * against the repo.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { blankComments, functionBody, matchClose } from './__testutils__/aiToolScopeScan';

const SRC = resolve(__dirname, '..');

// ----------------------------------------------------------- pure helpers

const IMPORT_RE = /\b(?:import|export)\s+(type\s+)?(?:[\w*{}\s,$]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

/** The relative modules `source` loads at run time (type-only imports load nothing). */
export function relativeImports(source: string): string[] {
  const specs: string[] = [];
  for (const m of blankComments(source).matchAll(IMPORT_RE)) {
    if (m[1]) continue;
    specs.push((m[2] ?? m[3])!);
  }
  return specs;
}

/**
 * Every module reachable from `entries` (absolute paths). `read` returns a
 * module's source, `resolveSpec` a relative specifier's file or null.
 */
export function reachableModules(
  entries: readonly string[],
  read: (file: string) => string,
  resolveSpec: (from: string, spec: string) => string | null,
): Map<string, string | null> {
  const parent = new Map<string, string | null>(entries.map((e) => [e, null]));
  const stack = [...entries];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of relativeImports(read(file))) {
      const target = resolveSpec(file, spec);
      if (!target || seen.has(target)) continue;
      if (!parent.has(target)) parent.set(target, file);
      stack.push(target);
    }
  }
  return new Map([...parent].filter(([file]) => seen.has(file)));
}

/** The import chain that reaches `file`, entry last. */
function chainTo(file: string, parents: ReadonlyMap<string, string | null>): string {
  const chain: string[] = [];
  for (let at: string | null | undefined = file; at; at = parents.get(at)) chain.push(relative(SRC, at));
  return chain.join(' <- ');
}

const CREATE_OR_CHANGE_RE = /\bINSERT\s+INTO\s+device_group_admissions\b|\bUPDATE\s+device_group_admissions\b|\.(?:insert|update)\(\s*deviceGroupAdmissions\b/gi;
const DELETE_RE = /\bDELETE\s+FROM\s+device_group_admissions\b|\.delete\(\s*deviceGroupAdmissions\b/gi;

/** Offsets of the statements in `source` that create or change an admission row. */
export function admissionCreatesOrChanges(source: string): number[] {
  return [...blankComments(source).matchAll(CREATE_OR_CHANGE_RE)].map((m) => m.index!);
}

/** Offsets of the statements in `source` that delete admission rows. */
export function admissionDeletes(source: string): number[] {
  return [...blankComments(source).matchAll(DELETE_RE)].map((m) => m.index!);
}

/** `[start, end)` of the named function declaration's body in `source`, or null. */
export function functionSpan(source: string, name: string): [number, number] | null {
  const m = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  if (!m) return null;
  const body = functionBody(source, m.index, m[0].length);
  if (body === null) return null;
  const open = source.indexOf(body, m.index);
  return [open, open + body.length];
}

/** Offsets where `source` calls `name(` (not its declaration). */
export function callSites(source: string, name: string): number[] {
  const blanked = blankComments(source);
  return [...blanked.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))]
    .map((m) => m.index!)
    .filter((index) => !/function\s+$/.test(blanked.slice(Math.max(0, index - 20), index)));
}

// ----------------------------------------------------------- the repo

function resolveFromDisk(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec.replace(/\.js$/, ''));
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (candidate.endsWith('.ts') && existsSync(candidate)) return candidate;
  }
  return null;
}

const sources = new Map<string, string>();
const readSource = (file: string): string => {
  let text = sources.get(file);
  if (text === undefined) {
    text = readFileSync(file, 'utf8');
    sources.set(file, text);
  }
  return text;
};

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === '__testutils__' || name === 'node_modules') continue;
      productionFiles(path, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Where an AI or MCP tool starts: every module that registers or executes a
 * tool, the MCP server route, the chat SDK bridge, the intent release worker
 * (it runs approved tool calls) and Wisp.
 */
function toolEntryModules(): string[] {
  const entries = new Set<string>([
    join(SRC, 'routes/mcpServer.ts'),
    join(SRC, 'services/aiAgentSdkTools.ts'),
    join(SRC, 'services/aiTools.ts'),
    join(SRC, 'jobs/intentReleaseWorker.ts'),
  ]);
  for (const file of productionFiles(SRC)) {
    const text = blankComments(readSource(file));
    if (/\bregisterTool\s*\(|\bexecuteTool\s*\(/.test(text) || file.startsWith(join(SRC, 'services/wisp') + '/')) entries.add(file);
  }
  return [...entries];
}

const ADMISSIONS_ROUTE = join(SRC, 'routes/groupsAdmissions.ts');
const ADMISSIONS_SERVICE = join(SRC, 'services/groupAdmissions.ts');

/**
 * The files reachable from a tool that delete admission rows, and what ends
 * them. None is a decision a tool makes about a device.
 */
const ADMISSION_DELETES: Readonly<Record<string, string>> = {
  'services/groupAdmissions.ts': 'remove and undismiss, in writeDecisions (checked below: only decideGroupAdmissions calls it)',
  'services/deviceGroupAdmissionEnd.ts': 'server-controlled ends (spec §4.A.3): device delete, decommission, organization or site move',
  'services/deviceGroupReviewChange.ts': 'clearGroupAdmissions: a confirmed save that moves a group into review (a fresh set) or out of it; only a person in an interactive session confirms leaving',
};

describe('no AI or MCP tool reaches an admission write (#13824 A5)', () => {
  const entries = toolEntryModules();
  const reachable = reachableModules(entries, readSource, resolveFromDisk);

  it('walks the tool modules (control: the registry hub, the fleet tools and the admission service are reached)', () => {
    expect(entries.length).toBeGreaterThan(20);
    for (const file of ['services/aiTools.ts', 'services/aiToolsFleet.ts', 'services/groupAdmissions.ts', 'services/deviceGroupSave.ts']) {
      expect(reachable.has(join(SRC, file)), file).toBe(true);
    }
  });

  it('the admission route module is not reachable from any tool', () => {
    expect(reachable.has(ADMISSIONS_ROUTE), reachable.has(ADMISSIONS_ROUTE) ? chainTo(ADMISSIONS_ROUTE, reachable) : '').toBe(false);
  });

  it('no tool-reachable module but the admission service names decideGroupAdmissions, and the service never calls it', () => {
    const naming = [...reachable.keys()]
      .filter((file) => file !== ADMISSIONS_SERVICE && /\bdecideGroupAdmissions\b/.test(blankComments(readSource(file))))
      .map((file) => chainTo(file, reachable));
    expect(naming).toEqual([]);
    expect(callSites(readSource(ADMISSIONS_SERVICE), 'decideGroupAdmissions')).toEqual([]);
  });

  it('the only statements that create or change an admission row are in writeDecisions, called only from decideGroupAdmissions', () => {
    const service = readSource(ADMISSIONS_SERVICE);
    const writeSpan = functionSpan(service, 'writeDecisions');
    const decideSpan = functionSpan(service, 'decideGroupAdmissions');
    expect(writeSpan).not.toBeNull();
    expect(decideSpan).not.toBeNull();
    const outside: string[] = [];
    for (const file of reachable.keys()) {
      for (const index of admissionCreatesOrChanges(readSource(file))) {
        if (file === ADMISSIONS_SERVICE && index >= writeSpan![0] && index < writeSpan![1]) continue;
        outside.push(`${relative(SRC, file)}@${index}`);
      }
    }
    expect(outside).toEqual([]);
    const calls = callSites(service, 'writeDecisions');
    expect(calls.length).toBeGreaterThan(0);
    for (const index of calls) expect(index >= decideSpan![0] && index < decideSpan![1]).toBe(true);
  });

  it('every tool-reachable admission delete is in a file whose ending is listed', () => {
    const deleting = [...reachable.keys()]
      .filter((file) => admissionDeletes(readSource(file)).length > 0)
      .map((file) => relative(SRC, file))
      .sort();
    expect(deleting).toEqual(Object.keys(ADMISSION_DELETES).sort());
    const service = readSource(ADMISSIONS_SERVICE);
    const writeSpan = functionSpan(service, 'writeDecisions')!;
    for (const index of admissionDeletes(service)) expect(index >= writeSpan[0] && index < writeSpan[1]).toBe(true);
  });
});

const COMPUTED_IMPORT_RE = /\bimport\(\s*(?!['"])[^)\s]/g;

/** Offsets of `import(` calls in `source` whose specifier is not a string literal (the walk cannot follow them). */
export function computedImports(source: string): number[] {
  return [...blankComments(source).replace(/typeof\s+import\(/g, 'typeof _mport(').matchAll(COMPUTED_IMPORT_RE)].map((m) => m.index!);
}

/** The files of `reachable` that name the Drizzle admission table. */
export function filesNamingAdmissionTable(reachable: Iterable<string>, read: (file: string) => string): string[] {
  return [...reachable].filter((file) => /\bdeviceGroupAdmissions\b/.test(blankComments(read(file))));
}

/**
 * The tool-reachable files that name the Drizzle admission table, and why.
 * A new one (an alias such as `const t = deviceGroupAdmissions` would hide a
 * write from the statement scan) must be added here with a reason.
 */
const ADMISSION_TABLE_READERS: Readonly<Record<string, string>> = {
  'db/schema/devices.ts': 'the table definition',
  'services/executionGroupMemberRows.ts': 'reads admitted rows for the execution member reader',
};

describe('the walk sees every reach (#13824 A5)', () => {
  const reachable = reachableModules(toolEntryModules(), readSource, resolveFromDisk);

  it('no tool-reachable module loads a module through a computed import() the walk cannot follow', () => {
    const computed = [...reachable.keys()].flatMap((file) => computedImports(readSource(file)).map((index) => `${relative(SRC, file)}@${index}`));
    expect(computed).toEqual([]);
  });

  it('only the listed tool-reachable files name the Drizzle admission table', () => {
    expect(filesNamingAdmissionTable(reachable.keys(), readSource).map((file) => relative(SRC, file)).sort())
      .toEqual(Object.keys(ADMISSION_TABLE_READERS).sort());
  });
});

// ----------------------------------------------------------- fixtures

describe('admission write scan fixtures', () => {
  const files: Record<string, string> = {
    '/x/tool.ts': "import { a } from './a';\nexport { b } from './b';\nconst c = () => import('./c');\nimport type { T } from './typeOnly';\n// import { z } from './commented';",
    '/x/a.ts': '',
    '/x/b.ts': "import { decideGroupAdmissions } from './admissions';",
    '/x/c.ts': '',
    '/x/admissions.ts': '',
    '/x/typeOnly.ts': '',
    '/x/commented.ts': '',
    '/x/unreached.ts': '',
  };
  const read = (file: string) => files[file] ?? '';
  const res = (from: string, spec: string) => {
    const target = join(dirname(from), `${spec}.ts`);
    return target in files ? target : null;
  };

  it('follows import, export-from and import(), and skips type-only and commented imports', () => {
    const reached = reachableModules(['/x/tool.ts'], read, res);
    expect([...reached.keys()].sort()).toEqual(['/x/a.ts', '/x/admissions.ts', '/x/b.ts', '/x/c.ts', '/x/tool.ts']);
    expect(reached.get('/x/admissions.ts')).toBe('/x/b.ts');
  });

  it('finds creating, changing and deleting statements in SQL and Drizzle, not in comments', () => {
    const source = [
      '// INSERT INTO device_group_admissions in a comment',
      'sql`INSERT INTO device_group_admissions (group_id) VALUES (1)`;',
      'db.update(deviceGroupAdmissions).set({});',
      'sql`update device_group_admissions SET kept_at = now()`;',
      'sql`DELETE FROM device_group_admissions WHERE true`;',
      'db.delete(deviceGroupAdmissions);',
      'sql`SELECT * FROM device_group_admissions`;',
    ].join('\n');
    expect(admissionCreatesOrChanges(source)).toHaveLength(3);
    expect(admissionDeletes(source)).toHaveLength(2);
  });

  it('reports a write in a module a tool reaches through a re-export, and none in one it does not reach', () => {
    const graph: Record<string, string> = {
      '/y/tool.ts': "export * from './barrel';",
      '/y/barrel.ts': "export { write } from './writer';",
      '/y/writer.ts': 'export const write = () => db.insert(deviceGroupAdmissions).values({});',
      '/y/elsewhere.ts': 'sql`UPDATE device_group_admissions SET kept_at = now()`;',
    };
    const reached = reachableModules(['/y/tool.ts'], (f) => graph[f] ?? '', (from, spec) => {
      const target = join(dirname(from), `${spec}.ts`);
      return target in graph ? target : null;
    });
    const writers = [...reached.keys()].filter((file) => admissionCreatesOrChanges(graph[file] ?? '').length > 0);
    expect(writers).toEqual(['/y/writer.ts']);
    expect(filesNamingAdmissionTable(reached.keys(), (f) => graph[f] ?? '')).toEqual(['/y/writer.ts']);
  });

  it('finds an import() whose specifier is computed, not a literal one or a type query', () => {
    expect(computedImports("const a = await import('./a');\nconst b = await import(path);\nconst c = await import(`./${name}`);\ntype T = typeof import('./t');")).toHaveLength(2);
  });

  it('finds a function body and its call sites, not its declaration', () => {
    const source = 'async function writeDecisions(a: string): Promise<void> {\n  sql`UPDATE device_group_admissions`;\n}\nexport async function decide() {\n  await writeDecisions("x");\n}\n';
    const span = functionSpan(source, 'writeDecisions')!;
    expect(source.slice(span[0], span[1])).toContain('UPDATE device_group_admissions');
    expect(callSites(source, 'writeDecisions')).toEqual([source.indexOf('writeDecisions("x")')]);
    expect(matchClose(source, source.indexOf('{'), '{', '}')).toBeGreaterThan(span[0]);
  });
});

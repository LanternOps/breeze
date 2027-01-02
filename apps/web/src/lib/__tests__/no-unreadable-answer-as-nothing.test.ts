/**
 * Guard (rule 15, "Every state is designed"): an answer that cannot be read must
 * not pass for "nothing there". `response.json().catch(() => null)` does that
 * once the status was good: the page then says "none yet" and offers to add the
 * first one. Use `readJsonBody` (`lib/readJsonBody.ts`), which throws.
 *
 * Allowed without an entry: the body of a refusal, read where the status is known
 * to be bad (`if (!res.ok) { ... }`, `if (res.status === 404) { ... }`,
 * `res.ok ? ... : await res.json().catch(...)`, the `else` of `if (res.ok)`, and
 * what follows an `if (res.ok) { ... }` that always leaves).
 *
 * Baseline: baselines/no-unreadable-answer-as-nothing.txt, "path count" per line,
 * shrink-only. Fewer places than its number pass and are only named, so that two
 * branches that each fix one do not turn each other red; a file without any place
 * has to leave the list. Not each entry is a fault: some check for the null themselves, some
 * read the answer to a change, where the status says enough. It cannot see a
 * response that is renamed on its way, nor a shape that parsed but holds no list
 * (`hasList` of `lib/asList.ts` is for that).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { WEB_SRC, listSourceFiles, readBaseline } from './uiCoherenceGuard';

const NAME = 'no-unreadable-answer-as-nothing';

/** Whether nothing after `statement` in its block runs once `statement` did. */
function alwaysLeaves(statement: ts.Statement | undefined): boolean {
  if (!statement) return false;
  if (ts.isBlock(statement)) return statement.statements.some(alwaysLeaves);
  if (ts.isIfStatement(statement)) return alwaysLeaves(statement.thenStatement) && alwaysLeaves(statement.elseStatement);
  return ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || ts.isContinueStatement(statement) || ts.isBreakStatement(statement);
}

/** The lines of a file that swallow an unreadable body of an answer that may be a good one. */
function places(source: string, rel: string): number[] {
  if (!source.includes('.json()')) return [];
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const textOf = (node: ts.Node) => node.getText(file).replace(/\s+/g, '');
  const found: number[] = [];

  /** Whether `node` runs only where the status of `response` is known to be bad, or to be one certain status. */
  const isOfRefusal = (node: ts.Node, response: string): boolean => {
    /** After `if (res.ok) { ...; return; }`, unless another answer was put in its place since. */
    const isAfterTheGoodOne = (statements: readonly ts.Statement[], at: ts.Node): boolean => {
      let after = false;
      for (const statement of statements) {
        if (statement === at) return after;
        if (ts.isIfStatement(statement) && textOf(statement.expression) === `${response}.ok` && alwaysLeaves(statement.thenStatement)) after = true;
        else if (new RegExp(`(?<![\\w.])${response.replace(/[^\w]/g, '\\$&')}=(?!=)`).test(textOf(statement))) after = false;
      }
      return false;
    };
    for (let at = node; at.parent; at = at.parent) {
      const parent = at.parent;
      if ((ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseOrDefaultClause(parent)) && isAfterTheGoodOne(parent.statements, at)) return true;
      if (ts.isIfStatement(parent) && parent.elseStatement === at && textOf(parent.expression) === `${response}.ok`) return true;
      if (ts.isIfStatement(parent) && parent.thenStatement === at) {
        const condition = textOf(parent.expression);
        if (condition.includes(`!${response}.ok`) || condition.includes(`${response}.status===`) && !condition.includes(`${response}.status===2`)) return true;
      }
      if (ts.isConditionalExpression(parent)) {
        const condition = textOf(parent.condition);
        if (parent.whenFalse === at && condition === `${response}.ok`) return true;
        if (parent.whenTrue === at && condition.includes(`!${response}.ok`)) return true;
      }
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch') {
      const read = node.expression.expression;
      if (ts.isCallExpression(read) && ts.isPropertyAccessExpression(read.expression) && read.expression.name.text === 'json'
        && !isOfRefusal(node, textOf(read.expression.expression))) {
        found.push(file.getLineAndCharacterOfPosition(read.expression.name.getStart(file)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** `lines` holds the places of each file that has one. */
function compare(lines: ReadonlyMap<string, readonly number[]>, baseline: readonly string[], exists: (rel: string) => boolean) {
  const allowed = new Map(baseline.map((line) => {
    const [path = '', count] = line.split(' ');
    return [path, Number(count)] as const;
  }));
  const problems: string[] = [];
  const notes: string[] = [];
  for (const [rel, found] of lines) {
    const limit = allowed.get(rel) ?? 0;
    if (found.length > limit) {
      problems.push(`${rel}: ${found.length} places (lines ${found.join(', ')}), ${limit} allowed. Read the body of a good answer with readJsonBody from lib/readJsonBody.ts, which fails when it cannot be read. The body of a refusal holds the server's reason: read it with .json().catch(() => null), but inside if (!res.ok) { ... }. Do not add to the baseline.`);
    } else if (found.length < limit) {
      notes.push(`${rel}: only ${found.length} of ${limit} places are left. Write "${rel} ${found.length}" in baselines/${NAME}.txt.`);
    }
  }
  for (const rel of allowed.keys()) {
    if (lines.has(rel)) continue;
    problems.push(`${rel}: ${exists(rel) ? 'has no place left' : 'is gone'}. Delete it from baselines/${NAME}.txt.`);
  }
  return { problems, notes };
}

describe(NAME, () => {
  it('has no new place and no stale baseline entry', () => {
    const files = listSourceFiles(['.ts', '.tsx']);
    const lines = new Map(files
      .map((rel) => [rel, places(readFileSync(join(WEB_SRC, rel), 'utf8'), rel)] as const)
      .filter(([, found]) => found.length > 0));
    const { problems, notes } = compare(lines, readBaseline(NAME), (rel) => files.includes(rel));
    if (notes.length > 0) console.info(notes.join('\n'));
    expect(problems.join('\n')).toBe('');
  }, 60_000);

  it('sees a swallowed body, also over several lines and after the refusal was dealt with', () => {
    expect(places('const a = await res.json().catch(() => null);', 'a.ts')).toEqual([1]);
    expect(places('const a = (await res\n  .json()\n  .catch(() => ({}))) as X;', 'a.tsx')).toEqual([2]);
    expect(places('if (!res.ok) { return; }\nconst a = await res.json().catch(() => null);', 'a.ts')).toEqual([2]);
    expect(places('if (!res.ok) { return; } else { a = await res.json().catch(() => null); }', 'a.ts')).toEqual([1]);
    expect(places('if (res.status === 200) { a = await res.json().catch(() => null); }', 'a.ts')).toEqual([1]);
    expect(places('if (!other.ok) { a = await res.json().catch(() => null); }', 'a.ts')).toEqual([1]);
  });

  it('leaves the body of a refusal alone', () => {
    expect(places('if (!res.ok) { const a = await res.json().catch(() => null); }', 'a.ts')).toEqual([]);
    expect(places('if (!res.ok) throw f(await res.json().catch(() => null));', 'a.ts')).toEqual([]);
    expect(places('if (res.status === 409) { const a = await res.json().catch(() => null); }', 'a.ts')).toEqual([]);
    expect(places('const a = res.ok ? await readJsonBody(res) : await res.json().catch(() => null);', 'a.ts')).toEqual([]);
  });

  it('knows the refusal in the else of a good answer and after a good one that left', () => {
    const read = 'const a = await res.json().catch(() => null);';
    expect(places(`if (res.ok) { b(); } else { ${read} }`, 'a.ts')).toEqual([]);
    expect(places(`if (res.ok) { b(); } else if (res.status > 499) { c(); } else { ${read} }`, 'a.ts')).toEqual([]);
    expect(places(`async () => { if (res.ok) return; ${read} }`, 'a.ts')).toEqual([]);
    expect(places(`async () => { if (res.ok) { if (x) { return 1; } else { throw y; } } try { ${read} } catch {} }`, 'a.ts')).toEqual([]);
    // Not so: the good one may come here as well, or it is another answer.
    expect(places(`async () => { if (res.ok) { b(); } ${read} }`, 'a.ts')).toEqual([1]);
    expect(places(`async () => { if (res.ok) { if (x) return; } ${read} }`, 'a.ts')).toEqual([1]);
    expect(places(`async () => { if (res.ok && x) return; ${read} }`, 'a.ts')).toEqual([1]);
    expect(places(`if (res.ok && x) { b(); } else { ${read} }`, 'a.ts')).toEqual([1]);
    expect(places(`async () => { if (other.ok) return; ${read} }`, 'a.ts')).toEqual([1]);
    expect(places(`async () => { if (res.ok) return; res = await again(); ${read} }`, 'a.ts')).toEqual([1]);
  });

  it('is red for more than allowed, a file that is gone and a file without a place; fewer are only named', () => {
    const exists = (rel: string) => rel !== 'gone.ts';
    expect(compare(new Map([['a.ts', [3, 9]]]), ['a.ts 2'], exists)).toEqual({ problems: [], notes: [] });
    const fewer = compare(new Map([['a.ts', [3]]]), ['a.ts 2'], exists);
    expect(fewer.problems).toEqual([]);
    expect(fewer.notes).toEqual([expect.stringContaining('Write "a.ts 1"')]);
    expect(compare(new Map([['a.ts', [3, 9]]]), ['a.ts 1'], exists).problems).toEqual([expect.stringContaining('2 places (lines 3, 9), 1 allowed')]);
    expect(compare(new Map([['new.ts', [3]]]), [], exists).problems).toEqual([expect.stringContaining('0 allowed')]);
    expect(compare(new Map(), ['gone.ts 1'], exists).problems).toEqual([expect.stringContaining('is gone')]);
    expect(compare(new Map(), ['a.ts 1'], exists).problems).toEqual([expect.stringContaining('has no place left')]);
  });
});

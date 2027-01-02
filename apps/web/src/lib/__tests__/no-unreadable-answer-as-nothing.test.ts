/**
 * Guard (rule 15, "Every state is designed"): an answer that cannot be read must
 * not pass for "nothing there". `response.json().catch(() => null)` does that
 * once the status was good: the page then says "none yet" and offers to add the
 * first one. Use `readJsonBody` (`lib/readJsonBody.ts`), which throws.
 *
 * Allowed without an entry: the body of a refusal, read where the status is known
 * to be bad (`if (!res.ok) { ... }`, `if (res.status === 404) { ... }`,
 * `res.ok ? ... : await res.json().catch(...)`).
 *
 * Baseline: baselines/no-unreadable-answer-as-nothing.txt, "path count" per line,
 * shrink-only. Not each entry is a fault: some check for the null themselves, some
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

/** The lines of a file that swallow an unreadable body of an answer that may be a good one. */
function places(source: string, rel: string): number[] {
  if (!source.includes('.json()')) return [];
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const textOf = (node: ts.Node) => node.getText(file).replace(/\s+/g, '');
  const found: number[] = [];

  /** Whether `node` runs only where the status of `response` is known to be bad, or to be one certain status. */
  const isOfRefusal = (node: ts.Node, response: string): boolean => {
    for (let at = node; at.parent; at = at.parent) {
      const parent = at.parent;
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

describe(NAME, () => {
  it('has no new place and no stale baseline entry', () => {
    const allowed = new Map(readBaseline(NAME).map((line) => {
      const [path = '', count] = line.split(' ');
      return [path, Number(count)] as const;
    }));
    const problems: string[] = [];
    for (const rel of listSourceFiles(['.ts', '.tsx'])) {
      const lines = places(readFileSync(join(WEB_SRC, rel), 'utf8'), rel);
      const limit = allowed.get(rel) ?? 0;
      allowed.delete(rel);
      if (lines.length > limit) {
        problems.push(`${rel}: ${lines.length} places (lines ${lines.join(', ')}), ${limit} allowed. Read the body of a good answer with readJsonBody from lib/readJsonBody.ts, which fails when it cannot be read. Do not add to the baseline.`);
      } else if (lines.length < limit) {
        problems.push(`${rel}: ${lines.length} places, the baseline says ${limit}. Lower it in baselines/${NAME}.txt, or delete the line at 0.`);
      }
    }
    for (const rel of allowed.keys()) problems.push(`${rel}: is gone. Delete it from baselines/${NAME}.txt.`);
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
});

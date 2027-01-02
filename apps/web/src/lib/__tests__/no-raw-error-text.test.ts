/**
 * Guard: the text of a caught error is not for a person. It is English, and often
 * technical ("Unexpected token '<'", "Request timed out after 30s"). Keep the error
 * in the state and give it to `friendlyFetchError` when drawing; a press goes
 * through `runAction`.
 * Found by its form: `err instanceof Error ? err.message : …`, also with `&&` and
 * over several lines. An error read in another way is not covered: `String(err)`,
 * `(err as Error).message`, `if (err instanceof Error) setError(err.message)`, or the
 * server's sentence that a helper put into an `Error`.
 * Baseline: baselines/no-raw-error-text.txt (shrink-only), one `path: count` for each
 * file, so an old file cannot take a second one either.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, readBaseline, stripComments, WEB_SRC } from './uiCoherenceGuard';

const RAW = /\b(\w+)\s+instanceof\s+Error\s*(?:&&\s*\1\.message(?:\.trim\(\))?\s*)?\)?\s*(?:\?|&&)\s*\(?\s*\1\.message\b/g;

const countIn = (source: string): number => stripComments(source).match(RAW)?.length ?? 0;

/** What is wrong, in words; empty when the files hold exactly what the list allows. */
function compare(found: Map<string, number>, allowed: Map<string, number>): string[] {
  const problems: string[] = [];
  for (const file of [...new Set([...found.keys(), ...allowed.keys()])].sort()) {
    const now = found.get(file) ?? 0;
    const before = allowed.get(file) ?? 0;
    if (now > before) {
      problems.push(`${file}: ${now} places show the text of an error, ${before} allowed. Use friendlyFetchError (lib/utils.ts) when drawing, or runAction for a press. Do not raise the number.`);
    } else if (now < before) {
      problems.push(`${file}: ${now} places left, ${before} in the list. Lower the number in baselines/no-raw-error-text.txt, or take the line out at 0.`);
    }
  }
  return problems;
}

function allowedFromList(): Map<string, number> {
  return new Map(readBaseline('no-raw-error-text').map((line) => {
    const at = line.lastIndexOf(': ');
    return [line.slice(0, at), Number(line.slice(at + 2))];
  }));
}

describe('no-raw-error-text', () => {
  it('finds no new place and no number in the list that is too high', () => {
    const found = new Map<string, number>();
    for (const file of listSourceFiles()) {
      const count = countIn(readFileSync(join(WEB_SRC, file), 'utf8'));
      if (count) found.set(file, count);
    }
    expect(compare(found, allowedFromList()).join('\n')).toBe('');
  }, 30_000);

  it('keeps the list sorted, without a file twice and without a zero', () => {
    const lines = readBaseline('no-raw-error-text');
    const files = lines.map((line) => line.slice(0, line.lastIndexOf(': ')));
    expect(files).toEqual([...new Set(files)].sort());
    expect(lines.filter((line) => !/^\S+: [1-9]\d*$/.test(line))).toEqual([]);
  });

  it.each([
    ["setError(err instanceof Error ? err.message : t('failed'));"],
    ["const text = e instanceof Error\n  ? e.message\n  : 'Failed';"],
    ["setError(err instanceof Error && err.message ? err.message : t('failed'));"],
    ["setError((cause instanceof Error) ? cause.message : '');"],
    ['{error instanceof Error && error.message}'],
  ])('catches %s', (source) => {
    expect(countIn(source)).toBe(1);
  });

  it.each([
    ["friendlyFetchError(err, t('failed'))"],
    ["// err instanceof Error ? err.message : ''"],
    ['if (err instanceof Error) throw err;'],
    ['err instanceof Error ? err.name : null'],
    ['err instanceof ActionError ? err.message : null'],
  ])('passes %s', (source) => {
    expect(countIn(source)).toBe(0);
  });

  it('reports a new file, a second place in an old one and a number that is too high', () => {
    const out = compare(new Map([['new.tsx', 1], ['old.tsx', 2], ['less.tsx', 1]]), new Map([['old.tsx', 1], ['less.tsx', 2], ['gone.tsx', 1]]));
    expect(out).toHaveLength(4);
  });
});

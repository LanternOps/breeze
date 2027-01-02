/**
 * Every place that creates an alert sets the time at which its notices are
 * checked. One that does not is an alert that nobody finds when its job is lost.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');
/** Fixtures and offline evaluation: nobody is to be told. */
const SILENT = new Set(['src/db/seedE2eFixtures.ts', 'src/services/llm/researchEval/runCase.ts']);

describe('alert creators', () => {
  it('set noticesDueAt in the INSERT', () => {
    const files = execFileSync('git', ['grep', '-lE', 'insert\\(alerts\\)|INSERT INTO alerts\\b', '--', 'src'], { cwd: root, encoding: 'utf8' })
      .split('\n').filter((file) => file && !/\.test\.ts$|__tests__|testUtils/.test(file) && !SILENT.has(file));
    expect(files.length).toBeGreaterThanOrEqual(6);
    const missing: string[] = [];
    let inserts = 0;
    for (const file of files) {
      const source = readFileSync(path.join(root, file), 'utf8');
      for (const match of source.matchAll(/(?:^|[^/*`])\s*\.?insert\(alerts\)|INSERT INTO alerts\b/g)) {
        const line = source.slice(source.lastIndexOf('\n', match.index) + 1, source.indexOf('\n', match.index + match[0].length));
        if (/^\s*(?:\/\/|\*)/.test(line)) continue;
        inserts += 1;
        // The statement: up to where its result is read, or the next statement.
        const statement = source.slice(match.index, match.index + 2_500).split(/\n\s*(?:const|let|if|return|await|\/\*\*)\b/)[0]!;
        if (!/noticesDueAt|notices_due_at/.test(statement)) missing.push(`${file}: ${line.trim()}`);
      }
    }
    expect(inserts).toBeGreaterThanOrEqual(7);
    expect(missing).toEqual([]);
  });
});

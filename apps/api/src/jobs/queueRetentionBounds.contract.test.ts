import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every BullMQ job is removed from Redis eventually. `removeOnComplete: false`
 * or `removeOnFail: false` keeps a job forever, so a stream of failures grows
 * Redis without bound; a site that needs history keeps it with a count or an
 * age instead.
 */
const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

describe('queue job retention is bounded', () => {
  it('no job is added with removeOnComplete or removeOnFail set to false', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (/removeOn(Complete|Fail)\s*:\s*false\b/.test(line)) {
          offenders.push(`${relative(SRC, file)}:${index + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

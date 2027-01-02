import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// `text-amber-700` is dark brown: on the dark card it needs a second color of its own.
// `text-warning-ink` has both (apps/web/DESIGN.md, The Ink Rule).
describe('warnings in the settings', () => {
  it('are never written in the dark amber of the light theme alone', () => {
    const files = (readdirSync(__dirname, { recursive: true }) as string[]).filter((file) => /(?<!\.test)\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(100);
    const alone = files.flatMap((file) => readFileSync(join(__dirname, file), 'utf8').split('\n')
      .flatMap((line, i) => (/(?<![:\w-])text-amber-700\b/.test(line) && !/dark:text-/.test(line) ? [`${file}:${i + 1}`] : [])));
    expect(alone).toEqual([]);
  });
});

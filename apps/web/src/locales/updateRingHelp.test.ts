import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The help of an update ring names the fields of the same form by their labels, and says
// from when the days of a patch without a release date count (patchCompliance/evaluate.ts, patchDueAt).

const root = join(process.cwd(), 'src/locales');
const locales = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

describe.each(locales)('the help of an update ring in %s', (locale) => {
  const form = JSON.parse(readFileSync(join(root, locale, 'patches.json'), 'utf8')).updateRingForm;

  it('"Rollout order" names the field of the hold, and the switch without which the field is not there', () => {
    expect(form.help.rolloutOrder).toContain(form.holdAfterRelease);
    expect(form.help.rolloutOrder).toContain(form.approveToggle.autoApprove);
  });

  it('"Deadline" names the field of the hold and the patches that have no release date', () => {
    expect(form.help.deadlineDays).toContain(form.holdAfterRelease);
    for (const source of ['Linux', 'winget', 'Homebrew']) expect(form.help.deadlineDays).toContain(source);
    // Last but one: what follows the first sentence ("After that") speaks of the days, not of this.
    const sentences = form.help.deadlineDays.split('. ') as string[];
    expect(sentences.at(-2)).toContain('Homebrew');
  });
});

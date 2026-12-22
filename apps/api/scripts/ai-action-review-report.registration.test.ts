import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { TOOL_TIERS } from '../src/services/aiAgentSdkTools';
import { aiTools } from '../src/services/aiTools';

const apiRoot = path.resolve(import.meta.dirname, '..');
const NAME = /action[_-]review/;
/** Every production source file that names this feature, with its text. */
const sources = readdirSync(path.join(apiRoot, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('__tests__'))
  .map((f) => ({ file: `src/${f}`, text: readFileSync(path.join(apiRoot, 'src', f), 'utf8') }))
  .filter(({ text }) => /action[-_]?review/i.test(text));

/** #11990: the trial's verdicts reach a person only through this operator script. */
describe('the action review report is CLI only', () => {
  it('exists as a script with a package entry', () => {
    for (const f of ['ai-action-review-report.ts', 'ai-action-review-report.lib.ts']) {
      expect(existsSync(path.join(apiRoot, 'scripts', f))).toBe(true);
    }
    const { scripts } = JSON.parse(readFileSync(path.join(apiRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts['ai:action-review-report']).toBe('tsx scripts/ai-action-review-report.ts');
  });

  it('keeps stdout to its result: the log redirect is imported before anything that logs while loading', () => {
    const script = readFileSync(path.join(apiRoot, 'scripts', 'ai-action-review-report.ts'), 'utf8');
    expect(script.match(/^import .*$/m)?.[0]).toBe("import './ai-action-review-report.stdout';");
    expect(script).not.toContain('console.log(');
  });

  it('is not a tool and has no tool tier', () => {
    expect([...aiTools.keys()].filter((n) => NAME.test(n))).toEqual([]);
    expect(Object.keys(TOOL_TIERS).filter((n) => NAME.test(n))).toEqual([]);
  });

  it('is imported by nothing under src/', () => {
    expect(sources.length).toBeGreaterThan(5);
    expect(sources.filter(({ text }) => /(from|import\()\s*['"][^'"]*ai-action-review-report/.test(text))).toEqual([]);
  });

  it('no route, tool or socket reads the table: every file that names it is listed here', () => {
    expect(sources.filter(({ text }) => /aiActionReviews|ai_action_reviews/.test(text)).map(({ file }) => file).sort()).toEqual([
      'src/db/schema/aiActionReviews.ts',
      'src/db/schema/index.ts',
      'src/jobs/aiTranscriptRetention.ts',
      'src/services/aiActionReview/store.ts',
      'src/services/aiActionReview/subject.ts',
      'src/services/orgMergeRegistry.ts',
      'src/services/tenantCascade.ts',
      'src/services/tenantExportPolicyRegistry.ts',
    ]);
  });
});

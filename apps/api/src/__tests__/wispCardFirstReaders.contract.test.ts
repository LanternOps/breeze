/**
 * CONTRACT TEST — card first (#12956 W03b; plan D2, B1; wave map C11).
 *
 * Creation of a Wisp proposal is unchanged: it stamps every row
 * `human_required`, fans out and notifies approvers, and writes
 * `intent_created`, with NO eligibility and NO promotion read. Whether Wisp
 * may act is decided afterwards, only by the `intent_created` consumer, from
 * the committed row.
 *
 * Static, over the source tree (comments stripped):
 *  1. `services/actionIntents/intentService.ts` (which holds
 *     `createActionIntent`) neither imports the eligibility, promotion or
 *     decision modules nor names their functions;
 *  2. `decideWispUnattended(` is called from exactly one place: the
 *     `intent_created` branch of `processIntentReleaseJob`
 *     (`jobs/intentReleaseWorker.ts`), before that branch's generic
 *     `attemptPolicyDecision`.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC = resolve(import.meta.dirname, '..');
const INTENT_SERVICE = 'services/actionIntents/intentService.ts';
const WORKER = 'jobs/intentReleaseWorker.ts';
const DECISION = 'services/wisp/unattendedDecision.ts';

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => (line.trim().startsWith('//') ? '' : line))
    .join('\n');
}

const read = (rel: string): string => stripComments(readFileSync(join(SRC, rel), 'utf8'));

describe('card first: creation reads no eligibility and no promotion', () => {
  const source = read(INTENT_SERVICE);

  it.each([
    ['the eligibility module', /from\s+['"][^'"]*wisp\/unattendedEligibility['"]/],
    ['the promotion module', /from\s+['"][^'"]*wisp\/promotions['"]/],
    ['the decision module', /from\s+['"][^'"]*wisp\/unattendedDecision['"]/],
    ['the eligibility module (dynamic import)', /import\(\s*['"][^'"]*wisp\/unattendedEligibility['"]/],
    ['the promotion module (dynamic import)', /import\(\s*['"][^'"]*wisp\/promotions['"]/],
    ['the decision module (dynamic import)', /import\(\s*['"][^'"]*wisp\/unattendedDecision['"]/],
  ])('intentService.ts does not import %s', (_label, pattern) => {
    expect(source).not.toMatch(pattern);
  });

  it.each(['evaluateWispUnattended', 'readWispExposure', 'readWispPromotion', 'decideWispUnattended'])(
    'intentService.ts does not name %s',
    (name) => {
      expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    },
  );

  it('createActionIntent still lives in intentService.ts (guards the scan above)', () => {
    expect(source).toMatch(/export async function createActionIntent\(/);
  });
});

describe('the decision is made only by the intent_created consumer', () => {
  it('decideWispUnattended( is called only from jobs/intentReleaseWorker.ts', () => {
    const callers: string[] = [];
    for (const full of walk(SRC)) {
      const rel = relative(SRC, full);
      if (rel === DECISION) continue;
      const text = stripComments(readFileSync(full, 'utf8'));
      if (/\bdecideWispUnattended\s*\(/.test(text)) callers.push(rel);
    }
    expect(callers).toEqual([WORKER]);
  });

  it('the decision module defines it (guards the scan above)', () => {
    expect(read(DECISION)).toMatch(/export async function decideWispUnattended\(/);
  });

  it('in the worker, the one call sits in the intent_created branch, before that branch\'s attemptPolicyDecision', () => {
    const text = read(WORKER);
    const calls = [...text.matchAll(/\bdecideWispUnattended\s*\(/g)].map((m) => m.index!);
    expect(calls).toHaveLength(1);
    const branch = text.indexOf("if (data.eventType === 'intent_created') {");
    expect(branch).toBeGreaterThan(-1);
    const generic = text.indexOf('await attemptPolicyDecision(data.intentId)', branch);
    expect(generic).toBeGreaterThan(branch);
    expect(calls[0]!).toBeGreaterThan(branch);
    expect(calls[0]!).toBeLessThan(generic);
  });
});

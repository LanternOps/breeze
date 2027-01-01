import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: {},
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

import type { SecurityPostureItem } from '../../services/securityPosture';
import { scoreBreakdown } from './scoreAnswers';

/** One device whose every part was measured with this score. */
const device = (score: number) => {
  const keys = ['patch_compliance', 'encryption', 'av_health', 'firewall', 'open_ports', 'password_policy', 'os_currency', 'admin_exposure'];
  return { overallScore: score, factors: Object.fromEntries(keys.map((key) => [key, { score, confidence: 1, evidence: {} }])) } as unknown as SecurityPostureItem;
};

describe('the parts of the score are judged at the limits of the total', () => {
  // Good from 80, needs work from 60, at risk below: the words of the web console.
  it.each([
    [100, 'good', 'A'], [90, 'good', 'A'], [89, 'good', 'B'], [80, 'good', 'B'],
    [79, 'warning', 'C'], [75, 'warning', 'C'], [65, 'warning', 'D'], [60, 'warning', 'D'],
    [59, 'critical', 'F'], [0, 'critical', 'F'],
  ])('a score of %i is %s, with the letter %s', (score, status, grade) => {
    const answer = scoreBreakdown([device(score)]);
    expect(answer).toMatchObject({ overallScore: score, grade });
    expect(new Set(answer.components.map((part) => part.status))).toEqual(new Set([status]));
  });

  it('a part is good exactly when the one device is not affected', () => {
    for (let score = 0; score <= 100; score += 1) {
      for (const part of scoreBreakdown([device(score)]).components) expect(part.status === 'good').toBe(part.affectedDevices === 0);
    }
  });

  // The web module is read as source: the API does not build the web app. A
  // change of either file runs this test (`classify-pr-paths.sh`).
  it('the web console has the same limits for its words and colours', () => {
    const source = readFileSync(resolve(__dirname, '../../../../web/src/components/security/scoreBand.ts'), 'utf8');
    const limits = source.match(/export const SCORE_LIMITS = \{ good: (\d+), warning: (\d+) \} as const;/);
    expect(limits).not.toBeNull();
    const [good, warning] = [Number(limits![1]), Number(limits![2])];
    for (let score = 0; score <= 100; score += 1) {
      const status = score >= good ? 'good' : score >= warning ? 'warning' : 'critical';
      expect(scoreBreakdown([device(score)]).components[0], `score ${score}`).toMatchObject({ status });
    }
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../lib/featureFlags', () => ({ ENABLE_EDR_INTEGRATIONS: false }));

import '@/lib/i18n';
import SecurityPostureCard from '../dashboard/SecurityPostureCard';
import { SCORE_LIMITS, scoreBand, scoreWord } from './scoreBand';
import ScoreDetailPage from './ScoreDetailPage';
import SecurityDashboard from './SecurityDashboard';

const PARTS = ['av_health', 'firewall'];
const grade = (score: number) => (score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F');

/** The same score in every answer; the parts carry a state that an older server judged at other limits. */
function serve(score: number) {
  const overview = { securityScore: score, totalDevices: 3, atRiskDevices: 0, activeThreats: 0, trend: [], recommendations: [] };
  const breakdown = {
    overallScore: score, grade: grade(score), devicesAudited: 3,
    components: PARTS.map((category) => ({ category, label: category, score, weight: 10, status: 'critical', affectedDevices: 0, totalDevices: 3 })),
  };
  fetchWithAuth.mockImplementation(async (input: unknown) => {
    const url = String(input);
    const body = url.startsWith('/security/score-breakdown') ? { data: breakdown } : url.startsWith('/security/dashboard') ? { data: overview } : {};
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body), json: async () => body } as Response;
  });
  return overview;
}

const WORDS = ['Good', 'Needs work', 'At risk', 'Strong', 'Elevated', 'High risk', 'Good standing', 'Warning', 'Critical'];
const wordsIn = (el: HTMLElement) => WORDS.filter((word) => within(el).queryAllByText(word).length > 0);

describe('one word for one score', () => {
  beforeEach(() => fetchWithAuth.mockReset());

  it.each([
    [100, 'Good', 'success'], [80, 'Good', 'success'],
    [79, 'Needs work', 'warning'], [65, 'Needs work', 'warning'], [60, 'Needs work', 'warning'],
    [59, 'At risk', 'destructive'], [0, 'At risk', 'destructive'],
  ])('a score of %i is "%s" on the dashboard, the overview and the score page, for the total and the parts', async (score, word, colour) => {
    const overview = serve(score);
    const dashboard = render(<SecurityPostureCard security={{ data: overview, error: null, isLoading: false, unavailable: false } as never} />);
    expect(wordsIn(screen.getByTestId('dashboard-security-card'))).toEqual([word]);
    dashboard.unmount();

    const overviewPage = render(<SecurityDashboard />);
    const card = await screen.findByTestId('security-overview-score-card');
    expect(wordsIn(card)).toEqual([word]);
    expect(within(card).getByText(word).className).toContain(`text-${colour}-ink`);
    overviewPage.unmount();

    render(<ScoreDetailPage />);
    const total = await screen.findByTestId('security-score-overall');
    expect(wordsIn(total)).toEqual([word]);
    // The letter has the colour of its score.
    expect(within(total).getByText(`${score}/100`).className).toContain(`text-${colour}-ink`);
    expect(within(screen.getByTestId('security-score-grade')).getByText(grade(score)).className).toContain(`text-${colour}-ink`);
    const table = screen.getByRole('table');
    expect(within(table).getAllByText(word)).toHaveLength(PARTS.length);
    expect(wordsIn(table)).toEqual([word]);
  });

  it('follows the number that is shown, not the one before rounding', () => {
    expect(scoreBand(79.6).status).toBe('good');
    expect(scoreBand(59.4).status).toBe('critical');
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])('has a word of its own for each state in %s', (language) => {
    const words = JSON.parse(readFileSync(resolve(__dirname, `../../locales/${language}/security.json`), 'utf8')) as object;
    const t = (key: string) => key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], words) as string;
    expect(new Set([90, 70, 10].map((score) => scoreWord(score, t))).size).toBe(3);
  });
});

// Importing the API module would drag in its DB layer, so it is read as source,
// as `antivirusProviders.apiParity.test.ts` does.
it('the server judges the parts at the same limits', () => {
  const source = readFileSync(resolve(__dirname, '../../../../api/src/routes/security/scoreAnswers.ts'), 'utf8');
  const limits = source.match(/const SCORE_LIMITS = \{ good: (\d+), warning: (\d+) \} as const;/);
  expect(limits).not.toBeNull();
  expect(SCORE_LIMITS).toEqual({ good: Number(limits![1]), warning: Number(limits![2]) });
});

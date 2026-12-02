import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSESSMENT_AUTONOMY_BUILT_LEVELS,
  ASSESSMENT_AUTONOMY_LEVELS,
  ASSESSMENT_AUTONOMY_RANK,
  ASSESSMENT_AUTONOMY_REASON_MAX,
  type AssessmentAutonomyLevel,
} from '@breeze/shared';

const h = vi.hoisted(() => ({
  grantRow: null as null | { status: string; expiresAt?: unknown; assessmentAutonomy: string },
  selectMock: vi.fn(),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db', () => ({
  db: { select: h.selectMock },
  runOutsideDbContext: h.runOutsideDbContext,
  getCurrentDbAccessContext: vi.fn(() => undefined),
  withSystemDbAccessContext: h.withSystemDbAccessContext,
}));

import {
  readLiveAssessmentAutonomy,
  resolveAssessmentAutonomy,
  termsFromCeiling,
  type AssessmentAutonomyTerms,
} from './assessmentAutonomy';

const G = '00000000-0000-4000-8000-0000000000aa';
const FUTURE = () => new Date(Date.now() + 86_400_000);
const PAST = () => new Date(Date.now() - 1_000);

// actingAvailable defaults to false: the safe default, as every deployment ships.
const t = (o: Partial<AssessmentAutonomyTerms> = {}): AssessmentAutonomyTerms =>
  ({ revisionMax: null, live: 'ask', admitted: null, opKey: null, actingAvailable: false, ...o });

beforeEach(() => {
  h.grantRow = null;
  h.selectMock.mockReset();
  h.selectMock.mockImplementation(() => {
    const chain = {
      from: () => chain,
      where: () => chain,
      limit: async () => (h.grantRow ? [h.grantRow] : []),
    };
    return chain;
  });
  h.runOutsideDbContext.mockClear();
  h.withSystemDbAccessContext.mockClear();
});

describe('resolveAssessmentAutonomy', () => {
  it.each([
    [t(), { level: 'ask', limitedBy: null, reason: 'grant_live:ask' }],
    [t({ live: 'record_only' }), { level: 'record_only', limitedBy: null, reason: 'grant_live:record_only' }],
    [t({ admitted: 'record_only' }), { level: 'record_only', limitedBy: 'admission', reason: 'admission:record_only' }],
    [t({ live: 'record_only', admitted: 'ask' }), { level: 'record_only', limitedBy: null, reason: 'grant_live:record_only' }],
    [t({ live: 'act_within_policy', revisionMax: null }), { level: 'ask', limitedBy: 'grant_revision', reason: 'grant_revision:ask' }],
    [t({ live: 'full_auto', revisionMax: 'full_auto' }), { level: 'ask', limitedBy: 'rollout_flag', reason: 'rollout_flag:ask' }],
    [t({ live: 'full_auto', revisionMax: 'full_auto', actingAvailable: true }), { level: 'act_within_policy', limitedBy: 'not_built', reason: 'not_built:full_auto' }],
  ])('resolves %j', (terms, out) => expect(resolveAssessmentAutonomy(terms)).toEqual(out));

  it('names the admission first on a tie below the live level', () => {
    expect(resolveAssessmentAutonomy(t({ live: 'ask', admitted: 'record_only', revisionMax: 'record_only' })))
      .toEqual({ level: 'record_only', limitedBy: 'admission', reason: 'admission:record_only' });
  });

  it('clamps an unbuilt level that every term agrees on to the highest built level, naming the asked-for value', () => {
    expect(resolveAssessmentAutonomy(t({ live: 'full_auto', revisionMax: 'full_auto', admitted: 'full_auto', actingAvailable: true })))
      .toEqual({ level: 'act_within_policy', limitedBy: 'not_built', reason: 'not_built:full_auto' });
  });

  describe('W03b: act_within_policy is built; availability is the rollout_flag term (#12956, C2, D13)', () => {
    const act = { live: 'act_within_policy', revisionMax: 'act_within_policy', admitted: 'act_within_policy' } as const;

    it('act_within_policy on every term, acting available: act_within_policy, limited by nothing', () => {
      expect(resolveAssessmentAutonomy(t({ ...act, actingAvailable: true })))
        .toEqual({ level: 'act_within_policy', limitedBy: null, reason: 'grant_live:act_within_policy' });
    });

    it('act_within_policy at admission itself (admitted null), acting available: act_within_policy', () => {
      expect(resolveAssessmentAutonomy(t({ ...act, admitted: null, actingAvailable: true })))
        .toEqual({ level: 'act_within_policy', limitedBy: null, reason: 'grant_live:act_within_policy' });
    });

    it('act_within_policy on every term, acting not available: ask, limited by rollout_flag', () => {
      expect(resolveAssessmentAutonomy(t({ ...act, actingAvailable: false })))
        .toEqual({ level: 'ask', limitedBy: 'rollout_flag', reason: 'rollout_flag:ask' });
    });

    it('full_auto on every term, acting not available: ask, limited by rollout_flag (before not_built)', () => {
      expect(resolveAssessmentAutonomy(t({ live: 'full_auto', revisionMax: 'full_auto', admitted: 'full_auto' })))
        .toEqual({ level: 'ask', limitedBy: 'rollout_flag', reason: 'rollout_flag:ask' });
    });

    it('acting not available never lifts nor lowers a level at or below ask', () => {
      for (const live of ['record_only', 'ask'] as const) {
        expect(resolveAssessmentAutonomy(t({ live, revisionMax: 'act_within_policy', actingAvailable: false })))
          .toEqual({ level: live, limitedBy: null, reason: `grant_live:${live}` });
      }
    });

    it('a tie at ask names admission before rollout_flag', () => {
      expect(resolveAssessmentAutonomy(t({ ...act, admitted: 'ask', actingAvailable: false })))
        .toEqual({ level: 'ask', limitedBy: 'admission', reason: 'admission:ask' });
    });

    it('a tie at ask names grant_revision before rollout_flag', () => {
      expect(resolveAssessmentAutonomy(t({ live: 'act_within_policy', revisionMax: null, actingAvailable: false })))
        .toEqual({ level: 'ask', limitedBy: 'grant_revision', reason: 'grant_revision:ask' });
      expect(resolveAssessmentAutonomy(t({ live: 'act_within_policy', revisionMax: 'ask', actingAvailable: false })))
        .toEqual({ level: 'ask', limitedBy: 'grant_revision', reason: 'grant_revision:ask' });
    });

    it('a term below ask still wins over rollout_flag', () => {
      expect(resolveAssessmentAutonomy(t({ ...act, revisionMax: 'record_only', actingAvailable: false })))
        .toEqual({ level: 'record_only', limitedBy: 'grant_revision', reason: 'grant_revision:record_only' });
    });

    it('with acting available a lower term still limits: the revision pins ask', () => {
      expect(resolveAssessmentAutonomy(t({ live: 'act_within_policy', revisionMax: 'ask', actingAvailable: true })))
        .toEqual({ level: 'ask', limitedBy: 'grant_revision', reason: 'grant_revision:ask' });
    });
  });

  it('is never above the admitted level, whatever the live value', () => {
    for (const live of ASSESSMENT_AUTONOMY_LEVELS) {
      for (const revisionMax of [null, ...ASSESSMENT_AUTONOMY_LEVELS]) {
        expect(ASSESSMENT_AUTONOMY_RANK[resolveAssessmentAutonomy(t({ live, revisionMax, admitted: 'record_only' })).level]).toBe(0);
      }
    }
  });

  it('is never above the live level, the pinned revision, the admitted level, a built level, or ask while acting is unavailable', () => {
    for (const actingAvailable of [false, true]) {
      for (const live of ASSESSMENT_AUTONOMY_LEVELS) {
        for (const revisionMax of [null, ...ASSESSMENT_AUTONOMY_LEVELS]) {
          for (const admitted of [null, ...ASSESSMENT_AUTONOMY_LEVELS]) {
            const { level } = resolveAssessmentAutonomy(t({ live, revisionMax, admitted, actingAvailable }));
            const label = `live ${live}, revision ${revisionMax}, admitted ${admitted}, available ${actingAvailable}`;
            expect(ASSESSMENT_AUTONOMY_RANK[level], label).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_RANK[live]);
            expect(ASSESSMENT_AUTONOMY_RANK[level], label).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_RANK[revisionMax ?? 'ask']);
            if (admitted !== null) {
              expect(ASSESSMENT_AUTONOMY_RANK[level], label).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_RANK[admitted]);
            }
            expect((ASSESSMENT_AUTONOMY_BUILT_LEVELS as readonly string[]).includes(level), label).toBe(true);
            if (!actingAvailable) {
              expect(ASSESSMENT_AUTONOMY_RANK[level], label).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_RANK.ask);
            }
          }
        }
      }
    }
  });

  it('keeps every reason within the column bound', () => {
    for (const live of ASSESSMENT_AUTONOMY_LEVELS) {
      for (const revisionMax of [null, ...ASSESSMENT_AUTONOMY_LEVELS]) {
        for (const admitted of [null, ...ASSESSMENT_AUTONOMY_LEVELS]) {
          for (const actingAvailable of [false, true]) {
            const { reason } = resolveAssessmentAutonomy(t({ live, revisionMax, admitted, actingAvailable }));
            expect(reason.length).toBeGreaterThan(0);
            expect(reason.length).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_REASON_MAX);
          }
        }
      }
    }
  });

  it('reads a value outside the four levels as record_only (fail closed)', () => {
    const junk = 'x'.repeat(500) as AssessmentAutonomyLevel;
    const out = resolveAssessmentAutonomy(t({ admitted: junk }));
    expect(out.level).toBe('record_only');
    expect(out.reason.length).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_REASON_MAX);
  });
});

describe('termsFromCeiling', () => {
  const ceiling = { assessmentAutonomy: { pinned: 'record_only' as const, live: 'ask' as const } };

  it('takes the pinned and live levels from the ceiling', () => {
    expect(termsFromCeiling(ceiling, { admitted: null, opKey: null, actingAvailable: false }))
      .toEqual({ revisionMax: 'record_only', live: 'ask', admitted: null, opKey: null, actingAvailable: false });
  });

  it('lets a fresh live read override the ceiling\'s live level', () => {
    expect(termsFromCeiling(ceiling, { admitted: 'ask', live: 'record_only', opKey: 'tool:x', actingAvailable: true }))
      .toEqual({ revisionMax: 'record_only', live: 'record_only', admitted: 'ask', opKey: 'tool:x', actingAvailable: true });
  });
});

describe('readLiveAssessmentAutonomy', () => {
  it('reads a missing or inactive grant as record_only', async () => {
    h.grantRow = null;
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
    h.grantRow = { status: 'paused', expiresAt: FUTURE(), assessmentAutonomy: 'ask' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
    h.grantRow = { status: 'revoked', expiresAt: FUTURE(), assessmentAutonomy: 'ask' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
    h.grantRow = { status: 'active', expiresAt: FUTURE(), assessmentAutonomy: 'ask' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('ask');
  });

  it('reads an expired active grant as record_only', async () => {
    h.grantRow = { status: 'active', expiresAt: PAST(), assessmentAutonomy: 'ask' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
    h.grantRow = { status: 'active', expiresAt: null, assessmentAutonomy: 'ask' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
  });

  it('reads a value that is not one of the four levels as record_only', async () => {
    h.grantRow = { status: 'active', expiresAt: FUTURE(), assessmentAutonomy: 'everything' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
  });

  it('returns the stored level of an active grant as is', async () => {
    h.grantRow = { status: 'active', expiresAt: FUTURE(), assessmentAutonomy: 'record_only' };
    expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
  });

  it('reads under system context, outside any request context', async () => {
    h.grantRow = { status: 'active', expiresAt: FUTURE(), assessmentAutonomy: 'ask' };
    await readLiveAssessmentAutonomy(G);
    expect(h.runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(h.withSystemDbAccessContext).toHaveBeenCalledTimes(1);
    expect(h.selectMock).toHaveBeenCalledTimes(1);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupExecutionSummary, ScriptRunGroupPreview } from '@breeze/shared';

vi.mock('../db', () => ({ db: { selectDistinct: vi.fn() } }));
vi.mock('./groupExecutionSummary', () => ({ summarizeGroupExecution: vi.fn() }));
vi.mock('./scriptRunTargets', async (importOriginal) => ({
  ...await importOriginal<typeof import('./scriptRunTargets')>(),
  resolveScriptRunTargets: vi.fn(),
}));

import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import { createExecutionTargetScan } from './executionTargetGating';
import { summarizeGroupExecution } from './groupExecutionSummary';
import {
  previewScriptRunGroups,
  scriptRunConfirmationChange,
  type CountedResolution,
  type ScriptRunConfirmation,
} from './scriptRunGroupPreview';
import { resolveScriptRunTargets } from './scriptRunTargets';

// The preview's numbers and what counts as a change, over given resolutions.
// The resolution itself against PostgreSQL:
// __tests__/integration/scriptRunGroupPreview.integration.test.ts.

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const O1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const O2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const D1 = '00000000-0000-4000-8000-000000000001';
const D2 = '00000000-0000-4000-8000-000000000002';

const auth = { scope: 'partner', partnerId: 'p1', partnerOrgAccess: 'all' } as unknown as AuthContext;
const permissions = undefined;
const target = { type: 'groups' as const, groupIds: [G1, G2] };

type Counted = Extract<CountedResolution, { ok: true }>;
type Part = { devices?: [deviceId: string, orgId: string][]; groups?: [groupId: string, count: number, refused?: boolean][]; outsideSites?: number };
const run = ({ devices = [[D1, O1], [D2, O1]], groups = [[G1, 2], [G2, 1]], outsideSites = 0 }: Part = {}): Counted => ({
  ok: true,
  deviceIds: devices.map(([deviceId]) => deviceId),
  resolvedDeviceOrgIds: Object.fromEntries(devices),
  resolvedGroups: groups.map(([id, memberCount, refused = false]) => ({ id, orgId: O1, memberCount, refused })),
  warnings: [],
  outsideSites,
});

const summaries = (entries: Record<string, GroupExecutionSummary>) =>
  vi.mocked(summarizeGroupExecution).mockResolvedValue(new Map(Object.entries(entries)));

async function previewOf(resolution: CountedResolution): Promise<ScriptRunGroupPreview> {
  vi.mocked(resolveScriptRunTargets).mockResolvedValueOnce(resolution);
  const result = await previewScriptRunGroups({ auth, permissions, target });
  if (!result.ok) throw new Error(result.error);
  return result.preview;
}

/** What a run on `now` answers a person who confirmed `confirmation`. */
const change = (now: CountedResolution, confirmation: ScriptRunConfirmation) =>
  scriptRunConfirmationChange({ auth, permissions, resolution: now, confirmation, scan: createExecutionTargetScan() });

beforeEach(() => {
  vi.clearAllMocks();
  summaries({ [G1]: { source: 'members', memberCount: 2 }, [G2]: { source: 'members', memberCount: 1 } });
  vi.mocked(db.selectDistinct).mockReturnValue({
    from: () => ({ where: async () => [{ osType: 'windows' }] }),
  } as never);
});

describe('what counts as a change of the confirmed preview', () => {
  it.each<[string, Part]>([
    ['a device is in another organization', { devices: [[D1, O1], [D2, O2]] }],
    ['a device took the place of another', { devices: [[D1, O1], ['00000000-0000-4000-8000-000000000003', O1]] }],
    ['the devices of the groups are spread differently', { groups: [[G1, 1], [G2, 2]] }],
    ['a group has another number of devices', { groups: [[G1, 2], [G2, 2]] }],
    ['a group is no target now', { groups: [[G1, 2], [G2, 1, true]] }],
  ])('%s, with the same number of devices in the run', async (_what, part) => {
    const shown = await previewOf(run());
    const now = await change(run(part), { confirmedCount: shown.count, previewDigest: shown.previewDigest! });
    expect(now).toMatchObject({ count: 2 });
    expect(now!.previewDigest).not.toBe(shown.previewDigest);
  });

  it('the order in which the devices and the groups were read is none', async () => {
    const shown = await previewOf(run());
    const now = run({ devices: [[D2, O1], [D1, O1]], groups: [[G2, 1], [G1, 2]] });
    expect(await change(now, { confirmedCount: 2, previewDigest: shown.previewDigest! })).toBeNull();
  });

  it('either of the number and the digest is compared when it comes alone', async () => {
    const { previewDigest } = await previewOf(run());
    expect(await change(run(), { confirmedCount: 2 })).toBeNull();
    expect(await change(run(), { previewDigest: previewDigest! })).toBeNull();
    expect(await change(run(), { confirmedCount: 1 })).toMatchObject({ count: 2, previewDigest });
    expect(await change(run(), { previewDigest: 'f'.repeat(64) })).toMatchObject({ count: 2, previewDigest });
  });

  it('a digest does not make up for a different number', async () => {
    const { previewDigest } = await previewOf(run());
    expect(await change(run(), { confirmedCount: 1, previewDigest: previewDigest! })).toMatchObject({ count: 2 });
  });
});

describe('the numbers of the preview', () => {
  it('a refused group whose summary names no refusal is shown as unavailable', async () => {
    const preview = await previewOf(run({ groups: [[G1, 2], [G2, 0, true]] }));
    expect(preview.groups).toEqual([
      { groupId: G1, count: 2, refused: false, execution: { source: 'members', memberCount: 2 } },
      { groupId: G2, count: 0, refused: true, execution: { source: 'refused', reason: 'unavailable', memberCount: 1 } },
    ]);
  });

  it('more devices than a run takes: the number, the devices at other sites, and no digest', async () => {
    const preview = await previewOf({
      ok: false, status: 400, code: 'TOO_MANY_TARGETS', error: 'resolver text', count: 501, outsideSites: 7,
      resolvedGroups: [{ id: G1, orgId: O1, memberCount: 501, refused: false }],
    });
    expect(preview).toMatchObject({ count: 501, outsideSites: 7, previewDigest: null, organizations: [], osTypes: [] });
    expect(preview.groups).toEqual([expect.objectContaining({ groupId: G1, count: 501 })]);
  });
});

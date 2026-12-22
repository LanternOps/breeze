import {afterEach, expect, it, vi} from 'vitest';
import {createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent, createSeedContinuation, seedCatchUpDue} from './backupJobCreation';
import {db} from '../db';
import {prepareSeedDispatch, seedFingerprints, stampSeedDispatch} from './backupSeedBlock';
import {backupJobs, backupSeedSeries} from '../db/schema';

const {transaction} = vi.hoisted(() => ({transaction: vi.fn()}));
vi.mock('../db', () => ({db: {transaction, select: vi.fn()}}));
vi.mock('./featureConfigResolver', () => ({resolveBackupConfigForDevice: vi.fn()}));

afterEach(() => vi.unstubAllEnvs());
const selection = {orgId: 'org', configId: 'config', deviceId: 'device', featureLinkId: null, helperQueues: true};
const series = {...selection, id: 'series', backupMode: null, hold: null, holdReason: null, consecutiveFailures: 0, reconcileAttempts: 0};
function fixture(overrides: object | null = {}, jobs: object[] = []) {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  const current = overrides === null ? null : {...series, ...overrides};
  const values = vi.fn(row => ({returning: () => [{...row, id: 'job'}]}));
  const open = vi.fn(() => ({returning: () => [{id: 'successor'}]}));
  const set = vi.fn(() => ({where: () => ({returning: () => [{id: 'job'}]})}));
  const tx = {
    execute: vi.fn(async () => [{acquired: true}]),
    insert: (table: unknown) => ({values: table === backupSeedSeries ? open : values}),
    update: () => ({set}),
    select: (fields?: object) => ({from: (table: unknown) => {
      // Creation reads the series nested beside other columns, dispatch reads its
      // columns flat plus laterSeries. This series began without a complete base.
      const seriesRows = !current ? [] : fields && 'series' in fields
        ? [{series: current, capability: 1, status: 'online', laterSeries: false}] : [{...current, laterSeries: false}];
      const rows = table === backupSeedSeries ? seriesRows
        : table === backupJobs ? jobs : [{backupVersion: '0.110.0'}];
      const limit = () => rows;
      const where = () => ({limit, for: limit, orderBy: () => ({limit})});
      return {where, innerJoin: () => ({where})};
    }}),
  };
  transaction.mockImplementation(fn => fn(tx));
  return {values, open, set};
}
it.each(['manual', 'scheduled'])('joins a due series on %s creation', async type => {
  const {values} = fixture();
  if (type === 'manual') await createManualBackupJobIfIdle(selection);
  else await createScheduledBackupJobIfAbsent({...selection, occurrenceKey: 'today'});
  expect(values).toHaveBeenCalledWith(expect.objectContaining({status: 'pending', seedSeriesId: 'series'}));
});
it.each([{pendingSnapshotDbId: 'pending'}, {hold: 'paused'}, {nextEligibleAt: new Date(Date.now() + 3600000)}])(
  'blocks manual work during %j', async state => {
    const {values} = fixture(state);
    await createManualBackupJobIfIdle(selection);
    expect(values).not.toHaveBeenCalled();
  });
it('recovers an unqueued monitor job by id without inserting a second row', async () => {
  const lost = {id: 'pending', type: 'incremental', seedSeriesId: 'series', status: 'pending', seedOrdinal: null};
  const {values} = fixture({}, [lost]);
  expect(await createSeedContinuation({...series, backupVersion: '0.110.0'}, new Date(), vi.fn())).toEqual(lost);
  expect(values).not.toHaveBeenCalled();
});

it('leaves the third non-shrinking reconciliation for stall detection even before the next monitor pass', async () => {
  const {values} = fixture({reconcileAttempts: 3});
  await createManualBackupJobIfIdle(selection);
  expect(values).not.toHaveBeenCalled();
});

it.each(['manual', 'scheduled'])('leaves an ordinary %s insert unstamped with rollout on and no series', async type => {
  const {values} = fixture(null);
  if (type === 'manual') await createManualBackupJobIfIdle(selection);
  else await createScheduledBackupJobIfAbsent({...selection, occurrenceKey: 'today'});
  expect(values).toHaveBeenCalledOnce();
  expect(values.mock.calls[0]![0]).not.toHaveProperty('seedSeriesId');
});

it.each([
  ['ordinary', null, [], true],
  ['eligible', {}, [], true],
  ['pending verification', {pendingSnapshotDbId: 'pending'}, [], false],
  ['operator pause', {hold: 'paused'}, [], false],
  ['another active slice', {}, [{id: 'other'}], false],
] as const)('rechecks catch-up under the selection lock for %s', async (_, state, jobs, expected) => {
  fixture(state, [...jobs]);
  const lookup = (row: object) => ({from: () => ({where: () => ({limit: () => [row]})})}) as never;
  vi.mocked(db.select).mockReturnValueOnce(lookup({...selection, id: 'waiting', seedSeriesId: null}))
    .mockReturnValueOnce(lookup({backupVersion: '0.110.0'}));
  await expect(seedCatchUpDue({...selection, jobId: 'waiting'})).resolves.toBe(expected);
});

it('distinguishes a series that is not due and has no prior job from a failed insert', async () => {
  const {values} = fixture({hold: 'paused'});
  await expect(createManualBackupJobIfIdle({...selection, reportSeedNotDue: true})).resolves.toEqual({created: false, reason: 'seed_not_due', job: null});
  expect(values).not.toHaveBeenCalled();
});

it.each([
  ['manual', 'corrected'], ['scheduled', 'corrected'], ['manual', 'unchanged'], ['scheduled', 'unchanged'],
  ['manual', 'corrected during backoff'],
] as const)('%s creation through dispatch with an unsupported destination (%s)', async (type, scenario) => {
  const layout = {
    storageIdentity: 's3::old', root: {layout: 'legacy_flat', prefix: null} as const,
    incarnationStartedAt: null, payload: {paths: ['data']},
  };
  const jobs: object[] = [];
  const {open, set} = fixture({
    hold: 'unsupported_destination', holdReason: 'unsupported_destination',
    nextEligibleAt: scenario === 'corrected during backoff' ? new Date(Date.now() + 60_000) : null,
    storageIdentity: layout.storageIdentity, ...seedFingerprints(layout), bytesCovered: 512,
  }, jobs);
  const created = type === 'manual' ? await createManualBackupJobIfIdle(selection)
    : await createScheduledBackupJobIfAbsent({...selection, occurrenceKey: 'today'});
  expect(created?.created).toBe(true);
  const job = created!.job;
  expect(job).not.toHaveProperty('seedSeriesId');
  jobs.push({...job, backupVersion: '0.110.0'});
  const input = {...selection, jobId: job.id, ...layout, storageIdentity: scenario === 'unchanged' ? layout.storageIdentity : 's3::new'};
  const block = await db.transaction(async tx => {
    const plan = await prepareSeedDispatch(tx, input);
    return plan && stampSeedDispatch(tx, plan, null);
  });
  if (scenario !== 'corrected') {
    expect(block).toBeUndefined();
    if (scenario === 'unchanged') expect(set).not.toHaveBeenCalled();
    else expect(set).toHaveBeenCalledWith({hold: null, holdReason: null, updatedAt: expect.any(Date)});
    expect(open).not.toHaveBeenCalled();
    return;
  }
  expect(block).toMatchObject({seriesId: 'successor', ordinal: 1, baseEpoch: 0, ...seedFingerprints(input)});
  expect(set).toHaveBeenCalledWith(expect.objectContaining({phase: 'superseded', closeReason: 'layout_changed'}));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({storageIdentity: 's3::new', restartedFromBytes: 512}));
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: 'successor', seedOrdinal: 1}));
});

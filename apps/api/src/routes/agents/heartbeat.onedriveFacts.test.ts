/**
 * What a heartbeat's OneDrive state announces to the device groups (#15690).
 * The reads and the write on real rows, and two reports at once:
 * `heartbeatOneDriveFacts.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beat, heartbeatSavepointDepth, insertMock, requestDeviceGroupReevaluationAfterCommitMock as announce, selectMock, setupHeartbeatHarness,
} from './heartbeatTestHarness';
import { DEVICE_FACTS } from '@breeze/shared';
import { onedriveValuesRead } from '../../services/deviceFacts/onedrive';
import { captureException } from '../../services/sentry';

const readFactValues = vi.hoisted(() => vi.fn());
vi.mock('../../services/deviceFacts/changes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/deviceFacts/changes')>()),
  readFactValues,
}));

const REPORT = { signedIn: true, filesOnDemandOn: true, signedInUpns: ['user@example.test'] };
const FACT_KEYS = DEVICE_FACTS.onedrive.fields.map(({ key }) => key);

/** Fact values as `readFactValues` returns them. */
const facts = (values: Record<string, unknown> = {}) => ({
  'onedrive.reported': true, 'onedrive.signedIn': true, 'onedrive.filesOnDemandOn': true, 'onedrive.kfmProtected': false,
  'onedrive.kfmFolders': 0, 'onedrive.kfmRedirected': 0, 'onedrive.mountedCount': 0, 'onedrive.entitledCount': 0,
  'onedrive.driftCount': 0, 'onedrive.lastReportedAt': '2026-12-01T00:00:00.000Z', ...values,
});
const NOTHING = Object.fromEntries(FACT_KEYS.map((key) => [key, key === 'onedrive.reported' ? false : null]));
const LATER = { 'onedrive.lastReportedAt': '2026-12-01T01:00:00.000Z' };

/** What ran, in order, with the savepoint depth it ran at. */
let steps: Array<[string, number]>;
const step = (name: string) => steps.push([name, heartbeatSavepointDepth()]);

function reads(before: Record<string, unknown>, after: Record<string, unknown>) {
  readFactValues
    .mockImplementationOnce(async () => { step('read'); return before; })
    .mockImplementationOnce(async () => { step('read'); return after; });
}

function writes(outcome: () => Promise<unknown>) {
  insertMock.mockReturnValue({
    values: vi.fn(() => Object.assign(Promise.resolve(undefined), {
      onConflictDoUpdate: vi.fn(() => { step('write'); return outcome(); }),
    })),
  });
}

/** Records the lock on the device's state row; every other read keeps the harness's answer. */
function watchLock() {
  const next = selectMock.getMockImplementation();
  const answers = [selectMock(), selectMock()];
  selectMock.mockReset();
  let call = 0;
  selectMock.mockImplementation((fields?: Record<string, unknown>) => {
    if (fields && Object.values(fields).includes('onedrive_device_state.device_id')) {
      const row = { for: vi.fn(async (strength: string) => { step(`lock ${strength}`); return []; }) };
      return { from: () => ({ where: () => row }) };
    }
    return next ? next(fields) : answers[Math.min(call++, 1)];
  });
}

describe('a heartbeat with a OneDrive state', () => {
  beforeEach(() => {
    setupHeartbeatHarness();
    readFactValues.mockReset();
    steps = [];
    announce.mockReset();
    announce.mockImplementation(() => { step('announce'); });
    writes(async () => undefined);
    watchLock();
  });

  it('an unchanged OneDrive state announces nothing', async () => {
    reads(facts(), facts(LATER));
    expect((await beat({ onedriveDeviceState: REPORT })).status).toBe(200);
    // The time of the report did change: a rule on it is worked out by the time sweep.
    expect(readFactValues).toHaveBeenCalledTimes(2);
    expect(announce).not.toHaveBeenCalled();
  });

  it('a changed one announces only that fact', async () => {
    reads(facts(), facts({ ...LATER, 'onedrive.driftCount': 2 }));
    expect((await beat({ onedriveDeviceState: REPORT })).status).toBe(200);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith({
      deviceId: 'device-1', orgId: 'org-1', eventType: 'device.updated', changedFields: ['onedrive.driftCount'], reason: 'onedrive_state_change',
    });
  });

  it('a value that becomes unknown is a change', async () => {
    reads(facts(), facts({ ...LATER, 'onedrive.driftCount': null }));
    await beat({ onedriveDeviceState: REPORT });
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ changedFields: ['onedrive.driftCount'] }));
  });

  it('a first state announces every fact', async () => {
    // One value was left out: "is unknown" now finds the device.
    reads(NOTHING, facts({ 'onedrive.mountedCount': null }));
    expect((await beat({ onedriveDeviceState: REPORT })).status).toBe(200);
    expect(announce).toHaveBeenCalledTimes(1);
    expect([...announce.mock.calls[0]![0].changedFields].sort()).toEqual([...FACT_KEYS].sort());
  });

  it('locks the state, reads, writes and reads again in one transaction, and announces after it', async () => {
    reads(facts(), facts({ 'onedrive.signedIn': false }));
    await beat({ onedriveDeviceState: REPORT });
    expect(steps).toEqual([['lock update', 1], ['read', 1], ['write', 1], ['read', 1], ['announce', 0]]);
    for (const [values, names, deviceId] of readFactValues.mock.calls) {
      expect(values).toBe(onedriveValuesRead);
      expect(names.map((name: string) => `onedrive.${name}`)).toEqual(FACT_KEYS);
      expect(deviceId).toBe('device-1');
    }
  });

  it('a failed write announces nothing and the heartbeat still answers', async () => {
    reads(facts(), facts({ 'onedrive.driftCount': 2 }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      writes(async () => { throw new Error(`insert failed: ${REPORT.signedInUpns[0]}`, { cause: new Error('disk full') }); });
      const response = await beat({ onedriveDeviceState: REPORT });
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty('commands');
      expect(announce).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'onedrive device state upsert failed: disk full' }));
      // The account names of the report never reach the log.
      expect(JSON.stringify(log.mock.calls)).not.toContain(REPORT.signedInUpns[0]);
    } finally { log.mockRestore(); }
  });

  it('a failed read after the write announces nothing either', async () => {
    readFactValues.mockResolvedValueOnce(facts()).mockRejectedValueOnce(new Error('read failed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await beat({ onedriveDeviceState: REPORT })).status).toBe(200);
      expect(announce).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it('a heartbeat without a OneDrive state reads and announces nothing', async () => {
    expect((await beat()).status).toBe(200);
    expect(steps).toEqual([]);
  });
});

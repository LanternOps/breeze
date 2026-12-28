import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The ingest route seals each queued telemetry job with a server key; the
 * worker verifies the seal and parses the job with a strict schema before the
 * collector-owner check, so the posting device id it checks is the one the
 * route stamped from the agent token.
 */
const { queueAddMock } = vi.hoisted(() => ({ queueAddMock: vi.fn(async () => ({ id: 'job-1' })) }));

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/bullmqQueue', () => ({
  createInstrumentedQueue: vi.fn(() => ({ add: queueAddMock, close: vi.fn() })),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn() }));
vi.mock('bullmq', () => ({ Worker: class { close = vi.fn(); on = vi.fn(); } }));
vi.mock('../services/unifi/unifiTelemetryService', () => ({ reconcileTelemetry: vi.fn(async () => ({})) }));
vi.mock('../services/unifi/unifiCollectorService', () => ({
  getCollectorOwnerDeviceId: vi.fn(),
  markCollectorPoll: vi.fn(async () => undefined),
}));

import { enqueueUnifiTelemetry, processIngest, sealUnifiTelemetryJob, UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS } from './unifiTelemetryWorker';
import * as telemetrySvc from '../services/unifi/unifiTelemetryService';
import * as collectorSvc from '../services/unifi/unifiCollectorService';

const PAYLOAD = {
  collectorId: 'c1',
  polledAt: '2026-06-29T00:00:00Z',
  firmwareOk: true,
  devices: [{ unifiDeviceId: 'u1', unifiSiteId: 's1', mac: 'aa:bb:cc:dd:ee:ff', raw: { model: 'USW' } }],
  clients: [{ mac: '11:22:33:44:55:66', ip: '10.0.0.5', raw: {} }],
  deviceId: 'dev-1',
  poeDetailWindow: false,
};

const owner = (deviceId: string | null) =>
  (collectorSvc.getCollectorOwnerDeviceId as ReturnType<typeof vi.fn>).mockResolvedValue(deviceId);

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe('queued UniFi telemetry is bound to the posting agent', () => {
  it('refuses an unsealed job even when its deviceId owns the collector — no writes', async () => {
    owner('dev-1');
    await processIngest({ ...PAYLOAD });
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
    expect(collectorSvc.markCollectorPoll).not.toHaveBeenCalled();
  });

  it('refuses a sealed job whose deviceId was changed after sealing — no writes', async () => {
    owner('dev-2');
    const sealed = sealUnifiTelemetryJob(PAYLOAD);
    await processIngest({ ...sealed, deviceId: 'dev-2' });
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
    expect(collectorSvc.markCollectorPoll).not.toHaveBeenCalled();
  });

  it('refuses a sealed job with a field the queued shape does not have — no writes', async () => {
    owner('dev-1');
    await processIngest(sealUnifiTelemetryJob({ ...PAYLOAD, orgId: 'org-x' } as never));
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
    expect(collectorSvc.markCollectorPoll).not.toHaveBeenCalled();
  });

  it('refuses a sealed job with no deviceId — no writes', async () => {
    owner('dev-1');
    const { deviceId: _omit, ...withoutDevice } = PAYLOAD;
    await processIngest(sealUnifiTelemetryJob(withoutDevice as never));
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
  });

  it('honest path: the job the route enqueues reconciles as posted', async () => {
    owner('dev-1');
    await enqueueUnifiTelemetry({ ...PAYLOAD, error: undefined });
    expect(queueAddMock).toHaveBeenCalledTimes(1);
    const [, queued] = queueAddMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    // What BullMQ stores and hands back is the JSON form.
    const delivered = JSON.parse(JSON.stringify(queued)) as unknown;

    await processIngest(delivered);

    expect(telemetrySvc.reconcileTelemetry).toHaveBeenCalledWith({}, PAYLOAD, { markStale: true });
    expect(collectorSvc.markCollectorPoll).toHaveBeenCalledWith({}, 'c1', 'connected', true, null);
  });
});

describe('a sealed UniFi telemetry job is accepted only within the queue retention', () => {
  const sealedAt = new Date('2026-06-29T00:00:00Z');
  const sealAt = (at: Date) => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    return JSON.parse(JSON.stringify(sealUnifiTelemetryJob(PAYLOAD))) as Record<string, unknown>;
  };

  it('the queue keeps a finished job no longer than the accepted age', async () => {
    expect(UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS).toBe(15 * 60);
    await enqueueUnifiTelemetry(PAYLOAD);
    const [, , options] = queueAddMock.mock.calls[0] as unknown as [string, unknown, Record<string, { age?: number }>];
    expect(options.removeOnComplete?.age).toBe(UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS);
    expect(options.removeOnFail?.age).toBe(UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS);
  });

  it('refuses a sealed job older than the retention — no writes', async () => {
    owner('dev-1');
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() + (UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS + 1) * 1000);
    await processIngest(job);
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
    expect(collectorSvc.markCollectorPoll).not.toHaveBeenCalled();
  });

  it('refuses a sealed job whose creation time was changed after sealing — no writes', async () => {
    owner('dev-1');
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() + (UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS + 60) * 1000);
    await processIngest({ ...job, sealedAt: Date.now() });
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
  });

  it('refuses a sealed job with no creation time — no writes', async () => {
    owner('dev-1');
    const { sealedAt: _omit, ...job } = sealAt(sealedAt);
    await processIngest(job);
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
  });

  it('honest path: a sealed job just inside the retention reconciles', async () => {
    owner('dev-1');
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() + (UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS - 1) * 1000);
    await processIngest(job);
    expect(telemetrySvc.reconcileTelemetry).toHaveBeenCalledWith({}, PAYLOAD, { markStale: true });
  });
});

describe('a sealed UniFi telemetry job dated ahead of the worker clock', () => {
  const sealedAt = new Date('2026-06-29T00:00:00Z');
  const sealAt = (at: Date) => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    return JSON.parse(JSON.stringify(sealUnifiTelemetryJob(PAYLOAD))) as Record<string, unknown>;
  };

  it('refuses a job sealed more than the tolerated clock skew in the future — no writes', async () => {
    owner('dev-1');
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() - 61 * 1000);
    await processIngest(job);
    expect(telemetrySvc.reconcileTelemetry).not.toHaveBeenCalled();
    expect(collectorSvc.markCollectorPoll).not.toHaveBeenCalled();
  });

  it('honest path: a job sealed within the tolerated clock skew reconciles', async () => {
    owner('dev-1');
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() - 59 * 1000);
    await processIngest(job);
    expect(telemetrySvc.reconcileTelemetry).toHaveBeenCalledWith({}, PAYLOAD, { markStale: true });
  });
});

describe('a refused UniFi telemetry job is logged with its kind and reason, and none of its payload', () => {
  const sealedAt = new Date('2026-06-29T00:00:00Z');
  const sealAt = (at: Date) => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    return JSON.parse(JSON.stringify(sealUnifiTelemetryJob(PAYLOAD))) as Record<string, unknown>;
  };
  /** The single refusal line processIngest logged, parsed. */
  async function refusalFor(data: unknown): Promise<Record<string, unknown>> {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await processIngest(data, 'job-42');
      expect(error).toHaveBeenCalledTimes(1);
      const line = String(error.mock.calls[0]![0]);
      for (const value of ['dev-1', 'c1', 'aa:bb:cc:dd:ee:ff', '11:22:33:44:55:66', '10.0.0.5', 'USW']) {
        expect(line).not.toContain(value);
      }
      return JSON.parse(line) as Record<string, unknown>;
    } finally {
      error.mockRestore();
    }
  }
  const expected = (reason: string) => ({
    event: 'unifi.telemetry.job_refused', queue: 'unifi-telemetry', job: 'ingest', jobId: 'job-42', reason,
  });

  it('an unsealed job: missing_seal', async () => {
    expect(await refusalFor({ ...PAYLOAD })).toEqual(expected('missing_seal'));
  });

  it.each([['null', null], ['a string', 'sealed'], ['an array', [PAYLOAD]]])(
    'job data that is not an object (%s): invalid_shape',
    async (_label, data) => {
      expect(await refusalFor(data)).toEqual(expected('invalid_shape'));
    },
  );

  it('a job changed after sealing: invalid_seal', async () => {
    expect(await refusalFor({ ...sealUnifiTelemetryJob(PAYLOAD), deviceId: 'dev-2' })).toEqual(expected('invalid_seal'));
  });

  it('a job older than the retention: expired', async () => {
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() + (UNIFI_TELEMETRY_JOB_MAX_AGE_SECONDS + 1) * 1000);
    expect(await refusalFor(job)).toEqual(expected('expired'));
  });

  it('a job dated ahead of the worker clock: future_dated', async () => {
    const job = sealAt(sealedAt);
    vi.setSystemTime(sealedAt.getTime() - 61 * 1000);
    expect(await refusalFor(job)).toEqual(expected('future_dated'));
  });

  it('a sealed job that is not the queued shape: invalid_shape', async () => {
    expect(await refusalFor(sealUnifiTelemetryJob({ ...PAYLOAD, orgId: 'org-x' } as never))).toEqual(expected('invalid_shape'));
  });
});

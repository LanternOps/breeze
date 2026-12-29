import { describe, it, expect, vi, beforeEach } from 'vitest';

const { processInboundEmailMock, runOutsideDbContextMock, withSystemDbAccessContextMock, InboundEmailProcessingRecordedMock } = vi.hoisted(() => {
  const withSystemDbAccessContextMock = vi.fn(<T>(fn: () => Promise<T>) => fn());
  const runOutsideDbContextMock = vi.fn(<T>(fn: () => T) => fn());
  // Stand-in for the real sentinel: the worker checks `instanceof` against the
  // class it imports from the (mocked) service, so the mock must export THIS class
  // and the tests must throw instances of it for the identity check to hold.
  class InboundEmailProcessingRecorded extends Error {}
  return {
    processInboundEmailMock: vi.fn().mockResolvedValue(undefined),
    withSystemDbAccessContextMock,
    runOutsideDbContextMock,
    InboundEmailProcessingRecordedMock: InboundEmailProcessingRecorded,
  };
});

vi.mock('bullmq', () => {
  const workerCtorArgs: unknown[][] = [];
  class MockWorker {
    constructor(...args: unknown[]) { workerCtorArgs.push(args); }
    on() { return this; }
    async close() { return undefined; }
  }
  return {
    Queue: vi.fn(() => ({ add: vi.fn() })),
    Worker: MockWorker,
    // Test-only: every Worker construction's positional args, so a test can assert
    // the flood-backpressure limiter is actually installed (finding: a mock that
    // discards ctor args lets the limiter be removed with the test still green).
    __workerCtorArgs: workerCtorArgs,
  };
});
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../db', () => ({
  withSystemDbAccessContext: withSystemDbAccessContextMock,
  runOutsideDbContext: runOutsideDbContextMock
}));
vi.mock('../services/inboundEmail/inboundEmailService', () => ({
  processInboundEmail: processInboundEmailMock,
  InboundEmailProcessingRecorded: InboundEmailProcessingRecordedMock
}));
vi.mock('../services/inboundEmailQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/inboundEmailQueue')>();
  return {
    INBOUND_EMAIL_QUEUE: actual.INBOUND_EMAIL_QUEUE,
    isStoredInboundEmailJob: actual.isStoredInboundEmailJob,
    unwrapInboundEmailJob: actual.unwrapInboundEmailJob,
  };
});
// The rows themselves are proven on real Postgres (ticketEmailIntake.integration.test.ts).
const { claimMock, releaseMock, finishMock, wakeMock } = vi.hoisted(() => ({
  claimMock: vi.fn(),
  releaseMock: vi.fn(async (..._a: unknown[]) => {}),
  finishMock: vi.fn(async (..._a: unknown[]) => {}),
  wakeMock: vi.fn(async (..._a: unknown[]) => {}),
}));
vi.mock('../services/inboundEmail/intake', () => ({ claimIntake: claimMock, releaseIntake: releaseMock }));
vi.mock('../services/inboundEmail/intakeRun', () => ({ finishStoredEmail: finishMock, wakeNextInThread: wakeMock }));
const { prepareMock, discardMock } = vi.hoisted(() => ({
  prepareMock: vi.fn().mockResolvedValue(undefined),
  discardMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/ticketMailbox/fetchInboundAttachments', () => ({
  prepareM365Attachments: prepareMock,
  discardUnpersistedAttachments: discardMock,
}));

// Marking itself must never run on the intake job; it is enqueued instead.
const { markHandledMock, enqueueMarkMock, wantedMock, recordFailureMock } = vi.hoisted(() => ({
  markHandledMock: vi.fn(async () => 'marked'),
  enqueueMarkMock: vi.fn(async (..._a: unknown[]): Promise<'queued' | 'full'> => 'queued'),
  wantedMock: vi.fn(async (..._a: unknown[]) => true),
  recordFailureMock: vi.fn(async (..._a: unknown[]) => {}),
}));
vi.mock('../services/ticketMailbox/markIngestedGmailHandled', () => ({
  markIngestedGmailHandled: markHandledMock,
  isGmailMarkWanted: wantedMock,
  recordGmailHandledFailure: recordFailureMock,
}));
vi.mock('../services/gmailMarkHandledQueue', () => ({ enqueueGmailMarkHandled: enqueueMarkMock }));

import * as workerModule from './inboundEmailWorker';

const makeEmail = (overrides: Partial<{ providerMessageId: string }> = {}) => ({
  provider: 'mailgun' as const,
  providerMessageId: 'mg-abc-123',
  to: 'support@acme.tickets.example.com',
  from: 'user@customer.example.com',
  fromName: 'A User',
  subject: 'Printer broken',
  text: 'Help',
  attachments: [],
  raw: {},
  ...overrides
});

describe('inboundEmailWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withSystemDbAccessContextMock.mockImplementation(<T>(fn: () => Promise<T>) => fn());
    runOutsideDbContextMock.mockImplementation(<T>(fn: () => T) => fn());
    processInboundEmailMock.mockResolvedValue(undefined);
    enqueueMarkMock.mockImplementation(async () => 'queued');
    wantedMock.mockImplementation(async () => true);
  });

  // Drive the REAL exported handleInboundEmail and verify the
  // runOutsideDbContext → withSystemDbAccessContext → processInboundEmail ordering
  // (the #1105 pool-poison guard).
  it('real handleInboundEmail: runOutsideDbContext before withSystemDbAccessContext before processInboundEmail', async () => {
    const callOrder: string[] = [];
    runOutsideDbContextMock.mockImplementation(<T>(fn: () => T): T => {
      callOrder.push('runOutsideDbContext');
      return fn();
    });
    withSystemDbAccessContextMock.mockImplementation(<T>(fn: () => Promise<T>): Promise<T> => {
      callOrder.push('withSystemDbAccessContext');
      return fn();
    });
    processInboundEmailMock.mockImplementation(async () => {
      callOrder.push('processInboundEmail');
    });

    const email = makeEmail();
    await workerModule.handleInboundEmail({ data: { email } } as any);

    expect(runOutsideDbContextMock).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContextMock).toHaveBeenCalledTimes(1);
    expect(processInboundEmailMock).toHaveBeenCalledWith(email, undefined);
    expect(callOrder.indexOf('runOutsideDbContext')).toBeLessThan(callOrder.indexOf('withSystemDbAccessContext'));
    expect(callOrder.indexOf('withSystemDbAccessContext')).toBeLessThan(callOrder.indexOf('processInboundEmail'));
  });

  it('SWALLOWS the recorded-failure sentinel (no BullMQ retry — the durable failed row is terminal)', async () => {
    processInboundEmailMock.mockRejectedValue(new InboundEmailProcessingRecordedMock('recorded'));
    const email = makeEmail({ providerMessageId: 'mg-fail-1' });
    // Resolves (does not reject) so BullMQ marks the job done rather than retrying;
    // processInboundEmail already recorded the durable failed row and rolled back.
    await expect(workerModule.handleInboundEmail({ data: { email } } as any)).resolves.toBeUndefined();
  });

  it('RETHROWS a genuine infra error so BullMQ retries the job', async () => {
    const infra = new Error('redis connection reset');
    processInboundEmailMock.mockRejectedValue(infra);
    const email = makeEmail({ providerMessageId: 'mg-fail-2' });
    await expect(workerModule.handleInboundEmail({ data: { email } } as any)).rejects.toBe(infra);
  });

  it('real handleInboundEmail: resolves without throwing when processInboundEmail succeeds', async () => {
    const email = makeEmail({ providerMessageId: 'mg-xyz-999' });
    await expect(workerModule.handleInboundEmail({ data: { email } } as any)).resolves.toBeUndefined();
    expect(processInboundEmailMock).toHaveBeenCalledWith(email, undefined);
  });

  it('an older job fails without the mail in the text as well', async () => {
    processInboundEmailMock.mockRejectedValue(Object.assign(new Error('Failed query: insert ...\nparams: Printer broken'), {
      query: 'insert ...', params: ['Printer broken'], cause: { code: '08006', message: 'connection failure' },
    }));
    const thrown = await workerModule.handleInboundEmail({ data: { email: makeEmail() } } as any).then(() => null, (e: Error) => e);
    expect(thrown?.message).toContain('08006');
    expect(thrown?.message).not.toContain('Printer broken');
  });

  it('gmail: enqueues mark-handled AFTER the pipeline, outside any DB context, and never calls Gmail inline', async () => {
    const order: string[] = [];
    runOutsideDbContextMock.mockImplementation(<T>(fn: () => T): T => { order.push('outside'); return fn(); });
    enqueueMarkMock.mockImplementation(async () => { order.push('enqueue'); return 'queued'; });
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m1' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any);
    expect(enqueueMarkMock).toHaveBeenCalledWith('gmail:sub:m1', gen);
    expect(enqueueMarkMock.mock.invocationCallOrder[0]!).toBeGreaterThan(processInboundEmailMock.mock.invocationCallOrder[0]!);
    // The enqueue runs inside its own runOutsideDbContext (the last one, after the pipeline's).
    expect(order.slice(-2)).toEqual(['outside', 'enqueue']);
    expect(markHandledMock).not.toHaveBeenCalled();
  });

  it('gmail: an infra failure in the pipeline rethrows and never enqueues a mark', async () => {
    processInboundEmailMock.mockRejectedValue(new Error('db down'));
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m2' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any)).rejects.toThrow('db down');
    expect(enqueueMarkMock).not.toHaveBeenCalled();
    expect(markHandledMock).not.toHaveBeenCalled();
  });

  it('gmail: a failed enqueue never fails the (already ticketed) job and is recorded as not_queued', async () => {
    const redisDown = new Error('redis down');
    enqueueMarkMock.mockRejectedValueOnce(redisDown);
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m3' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any)).resolves.toBeUndefined();
    expect(processInboundEmailMock).toHaveBeenCalledTimes(1);
    expect(recordFailureMock).toHaveBeenCalledWith(gen, 'not_queued', redisDown);
  });

  it('gmail: an enqueue that hangs (Redis unreachable) is abandoned after its timeout and recorded as not_queued', async () => {
    enqueueMarkMock.mockImplementationOnce(() => new Promise(() => {}));
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m8' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    const started = Date.now();
    await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any)).resolves.toBeUndefined();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(workerModule.GMAIL_MARK_ENQUEUE_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(workerModule.GMAIL_MARK_ENQUEUE_TIMEOUT_MS + 1_500);
    expect(recordFailureMock).toHaveBeenCalledWith(gen, 'not_queued', expect.objectContaining({ message: 'mark-handled enqueue timed out' }));
  }, 8_000);

  it('gmail: a full mark queue skips the message and records not_queued', async () => {
    enqueueMarkMock.mockResolvedValueOnce('full');
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m5' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any)).resolves.toBeUndefined();
    expect(recordFailureMock).toHaveBeenCalledWith(gen, 'not_queued', expect.any(Error));
  });

  it('gmail: nothing is queued or recorded when the mailbox has no label or the message is not a ticket', async () => {
    wantedMock.mockResolvedValueOnce(false);
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m6' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any);
    expect(wantedMock).toHaveBeenCalledWith('gmail:sub:m6', gen);
    expect(enqueueMarkMock).not.toHaveBeenCalled();
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('gmail: a failed pre-check still queues the mark (the job re-checks)', async () => {
    wantedMock.mockRejectedValueOnce(new Error('db blip'));
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m7' }), provider: 'gmail' as const };
    const gen = { provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'a-1' };
    await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration: gen } } as any)).resolves.toBeUndefined();
    expect(enqueueMarkMock).toHaveBeenCalledWith('gmail:sub:m7', gen);
  });

  it('gmail without a gmail generation, and non-gmail jobs, never enqueue a mark', async () => {
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m4' }), provider: 'gmail' as const };
    await workerModule.handleInboundEmail({ data: { email } } as any);
    await workerModule.handleInboundEmail({ data: { email: makeEmail() } } as any);
    expect(enqueueMarkMock).not.toHaveBeenCalled();
    expect(markHandledMock).not.toHaveBeenCalled();
  });

  it('passes an exact M365 mailbox generation to the transactional ingestion service', async () => {
    const email = makeEmail({ providerMessageId: 'graph-1' });
    const mailboxGeneration = {
      connectionId: '44444444-4444-4444-8444-444444444444',
      partnerId: '22222222-2222-4222-8222-222222222222',
      tenantId: '11111111-1111-4111-8111-111111111111',
      consentAttemptId: '66666666-6666-4666-8666-666666666666',
    };

    await workerModule.handleInboundEmail({ data: { email, mailboxGeneration } } as any);

    expect(processInboundEmailMock).toHaveBeenCalledWith(email, mailboxGeneration);
  });

  it('continues to consume legacy raw-email jobs queued before the contract rollout', async () => {
    const email = makeEmail({ providerMessageId: 'legacy-raw' });

    await workerModule.handleInboundEmail({ data: email } as any);

    expect(processInboundEmailMock).toHaveBeenCalledWith(email, undefined);
  });

  describe('M365 attachments (#6688)', () => {
    const mailboxGeneration = {
      connectionId: '44444444-4444-4444-8444-444444444444',
      partnerId: '22222222-2222-4222-8222-222222222222',
      tenantId: '11111111-1111-4111-8111-111111111111',
      consentAttemptId: '66666666-6666-4666-8666-666666666666',
    };
    const m365 = (hasAttachments: boolean) => ({ ...makeEmail(), provider: 'm365' as const, hasAttachments });

    it('fetches attachments BEFORE opening the DB transaction, then discards unpersisted blobs', async () => {
      const callOrder: string[] = [];
      prepareMock.mockImplementationOnce(async () => { callOrder.push('prepare'); });
      withSystemDbAccessContextMock.mockImplementation(<T>(fn: () => Promise<T>) => {
        callOrder.push('withSystemDbAccessContext');
        return fn();
      });
      discardMock.mockImplementationOnce(async () => { callOrder.push('discard'); });
      const email = m365(true);

      await workerModule.handleInboundEmail({
        data: { email, mailboxGeneration }, attemptsMade: 0, opts: { attempts: 3 },
      } as any);

      expect(prepareMock).toHaveBeenCalledWith(email, { tenantId: mailboxGeneration.tenantId, finalAttempt: false });
      expect(callOrder).toEqual(['prepare', 'withSystemDbAccessContext', 'discard']);
    });

    it('flags the final BullMQ attempt so a Graph failure degrades instead of dropping the email', async () => {
      const email = m365(true);
      await workerModule.handleInboundEmail({
        data: { email, mailboxGeneration }, attemptsMade: 2, opts: { attempts: 3 },
      } as any);
      expect(prepareMock).toHaveBeenCalledWith(email, { tenantId: mailboxGeneration.tenantId, finalAttempt: true });
    });

    it('still discards unpersisted blobs when processing throws', async () => {
      processInboundEmailMock.mockRejectedValueOnce(new Error('boom'));
      const email = m365(true);
      await expect(workerModule.handleInboundEmail({ data: { email, mailboxGeneration } } as any)).rejects.toThrow('boom');
      expect(discardMock).toHaveBeenCalledWith(email);
    });

    it('a failed attachment prep propagates (BullMQ retries) and never creates the ticket without its files', async () => {
      prepareMock.mockRejectedValueOnce(new Error('Graph 503'));
      await expect(workerModule.handleInboundEmail({
        data: { email: m365(true), mailboxGeneration }, attemptsMade: 0, opts: { attempts: 3 },
      } as any)).rejects.toThrow('Graph 503');
      expect(withSystemDbAccessContextMock).not.toHaveBeenCalled();
      expect(processInboundEmailMock).not.toHaveBeenCalled();
    });

    it('makes no attachment call when hasAttachments is false', async () => {
      await workerModule.handleInboundEmail({ data: { email: m365(false), mailboxGeneration } } as any);
      expect(prepareMock).not.toHaveBeenCalled();
      expect(discardMock).not.toHaveBeenCalled();
    });

    it('makes no attachment call for a job without a mailbox generation (Mailgun / legacy)', async () => {
      await workerModule.handleInboundEmail({ data: { email: makeEmail() } } as any);
      expect(prepareMock).not.toHaveBeenCalled();
    });
  });
});

describe('a stored message (#15358)', () => {
  const m365Generation = { provider: 'm365', connectionId: 'c-1', partnerId: 'p-1', tenantId: 't-1', consentAttemptId: 'a-1' };
  const claimOf = (over: Record<string, unknown> = {}) => ({
    id: 'row-1', token: 'tok', attempt: 1, fileFetchFailures: 0, partnerId: 'p-1', threadKeys: [], email: makeEmail(), generation: undefined, ...over,
  });
  const run = () => workerModule.handleInboundEmail({ data: { intakeId: 'row-1' } } as any);

  beforeEach(() => {
    vi.clearAllMocks();
    claimMock.mockImplementation(async () => ({ kind: 'claimed', claim: claimOf() }));
    finishMock.mockImplementation(async () => {});
    enqueueMarkMock.mockImplementation(async () => 'queued');
    wantedMock.mockImplementation(async () => true);
  });

  it('is claimed, finished, and lets the next message of its conversation go', async () => {
    await run();
    expect(claimMock).toHaveBeenCalledWith('row-1');
    expect(finishMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'row-1', token: 'tok' }));
    expect(wakeMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it.each(['gone', 'held', 'spent', 'waiting'])('does nothing when it is %s', async (kind) => {
    claimMock.mockResolvedValueOnce({ kind });
    await expect(run()).resolves.toBeUndefined();
    expect(finishMock).not.toHaveBeenCalled();
    expect(wakeMock).not.toHaveBeenCalled();
  });

  it('gives the claim back and rethrows when an attempt fails, and wakes nobody', async () => {
    const fault = new Error('connection closed');
    finishMock.mockRejectedValueOnce(fault);
    await expect(run()).rejects.toBe(fault);
    expect(releaseMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'row-1' }), fault, { fileFetchFailed: false });
    expect(wakeMock).not.toHaveBeenCalled();
  });

  it('fails without the mail in the text when a database error carries the statement', async () => {
    const fault = Object.assign(new Error('Failed query: insert ...\nparams: Printer broken'), {
      query: 'insert ...', params: ['Printer broken'], cause: { code: '08006', message: 'connection failure' },
    });
    finishMock.mockRejectedValueOnce(fault);
    const thrown = await run().then(() => null, (e: Error) => e);
    expect(thrown?.message).toContain('08006');
    expect(thrown?.message).not.toContain('Printer broken');
    expect(releaseMock).toHaveBeenCalledWith(expect.anything(), fault, expect.anything());
  });

  it.each([[1, 0, false], [5, 0, false], [9, 1, false], [3, 2, true]])('attempt %i after %i failed fetches of a Microsoft 365 message: last try for its files %s', async (attempt, fileFetchFailures, finalAttempt) => {
    const email = { ...makeEmail(), provider: 'm365' as const, hasAttachments: true };
    claimMock.mockResolvedValueOnce({ kind: 'claimed', claim: claimOf({ attempt, fileFetchFailures, email, generation: m365Generation }) });
    await run();
    expect(prepareMock).toHaveBeenCalledWith(email, { tenantId: 't-1', finalAttempt });
    expect(prepareMock.mock.invocationCallOrder[0]!).toBeLessThan(finishMock.mock.invocationCallOrder[0]!);
    expect(discardMock).toHaveBeenCalledWith(email);
  });

  it('files that cannot be fetched yet give the claim back too', async () => {
    const email = { ...makeEmail(), provider: 'm365' as const, hasAttachments: true };
    claimMock.mockResolvedValueOnce({ kind: 'claimed', claim: claimOf({ email, generation: m365Generation }) });
    prepareMock.mockRejectedValueOnce(new Error('Graph 503'));
    await expect(run()).rejects.toThrow('Graph 503');
    expect(finishMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), { fileFetchFailed: true });
  });

  it('a Gmail message is marked after it is finished', async () => {
    const generation = { ...m365Generation, provider: 'gmail', tenantId: null };
    const email = { ...makeEmail({ providerMessageId: 'gmail:sub:m1' }), provider: 'gmail' as const };
    claimMock.mockResolvedValueOnce({ kind: 'claimed', claim: claimOf({ email, generation }) });
    await run();
    expect(enqueueMarkMock).toHaveBeenCalledWith('gmail:sub:m1', generation);
    expect(enqueueMarkMock.mock.invocationCallOrder[0]!).toBeGreaterThan(finishMock.mock.invocationCallOrder[0]!);
  });
});

describe('inboundEmailWorker exports', () => {
  it('exports initializeInboundEmailWorker', () => {
    expect(typeof workerModule.initializeInboundEmailWorker).toBe('function');
  });

  it('exports shutdownInboundEmailWorker', () => {
    expect(typeof workerModule.shutdownInboundEmailWorker).toBe('function');
  });

  it('exports handleInboundEmail', () => {
    expect(typeof workerModule.handleInboundEmail).toBe('function');
  });

  it('initializeInboundEmailWorker resolves without throwing', async () => {
    await expect(workerModule.initializeInboundEmailWorker()).resolves.toBeUndefined();
  });

  it('installs the flood-backpressure rate limiter on the Worker', async () => {
    const bullmq = (await import('bullmq')) as unknown as { __workerCtorArgs: unknown[][] };
    const { inboundQueueMaxPerSec } = await import('../config/env');
    // Force a fresh Worker construction (the module holds a singleton) and capture
    // the options it is built with.
    await workerModule.shutdownInboundEmailWorker();
    bullmq.__workerCtorArgs.length = 0;
    await workerModule.initializeInboundEmailWorker();

    const args = bullmq.__workerCtorArgs.at(-1);
    expect(args, 'a Worker was constructed').toBeTruthy();
    const opts = args![2] as { limiter?: { max: number; duration: number }; concurrency?: number };
    expect(opts.limiter).toEqual({ max: inboundQueueMaxPerSec(), duration: 1000 });
    await workerModule.shutdownInboundEmailWorker();
  });

  it('shutdownInboundEmailWorker resolves without throwing', async () => {
    await workerModule.initializeInboundEmailWorker();
    await expect(workerModule.shutdownInboundEmailWorker()).resolves.toBeUndefined();
  });
});

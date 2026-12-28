/**
 * Unit tests for the audit-chain external anchor worker (issue #916).
 *
 * Mirrors auditChainVerify.test.ts: BullMQ, the db module, the event bus and
 * Sentry are stubbed so we assert scheduling, the per-org anchor+verify loop,
 * the anchor-write path, and incident-raising on divergence — without a real
 * Postgres.
 *
 * The SQL functions themselves (audit_chain_anchor_head /
 * audit_chain_verify_anchor) and the append-only grants are exercised by the
 * audit-chain integration tests, not here.
 *
 * Per-sweep dbExecute call order: 1 enumeration, then for EACH target (system
 * chain first, then each org) three calls in order: verify, readHead,
 * writeAnchor. mockSweep() wires this up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  getRepeatableJobsMock,
  removeRepeatableByKeyMock,
  queueCloseMock,
  workerCloseMock,
  withSystemDbAccessContextMock,
  runOutsideDbContextMock,
  dbExecuteMock,
  dbInsertMock,
  insertValuesMock,
  insertReturningMock,
  publishEventMock,
  captureExceptionMock,
  captureMessageMock,
  capturedWorkerProcessor,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(),
  removeRepeatableByKeyMock: vi.fn(),
  queueCloseMock: vi.fn(),
  workerCloseMock: vi.fn(),
  withSystemDbAccessContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  dbExecuteMock: vi.fn(),
  dbInsertMock: vi.fn(),
  insertValuesMock: vi.fn(),
  insertReturningMock: vi.fn(),
  publishEventMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  captureMessageMock: vi.fn(),
  capturedWorkerProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    add = (...args: unknown[]) => addMock(...(args as []));
    getRepeatableJobs = () => getRepeatableJobsMock();
    removeRepeatableByKey = (...args: unknown[]) => removeRepeatableByKeyMock(...(args as []));
    close = () => queueCloseMock();
  },
  Worker: class {
    name: string;
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      this.name = name;
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = () => workerCloseMock();
  },
  Job: class {},
}));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    withSystemDbAccessContext: (fn: () => Promise<unknown>) => withSystemDbAccessContextMock(fn),
    runOutsideDbContext: (fn: () => Promise<unknown>) => runOutsideDbContextMock(fn),
    db: {
      execute: (...args: unknown[]) => dbExecuteMock(...(args as [])),
      insert: (...args: unknown[]) => dbInsertMock(...(args as [])),
    },
  };
});

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
  captureMessage: (...args: unknown[]) => captureMessageMock(...(args as [])),
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: (...args: unknown[]) => publishEventMock(...(args as [])),
}));

import {
  __testOnly,
  scheduleAuditChainAnchor,
  shutdownAuditChainAnchorWorker,
  runAnchorSweep,
} from './auditChainAnchor';
import { getAnchorSigningKeyId, getAnchorSigningPublicKey } from '../services/auditAnchorSigning';
import { createPublicKey, verify } from 'node:crypto';

async function sweepAndReadAnchorLine(): Promise<Record<string, unknown>> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  let loggedArgs: unknown[];
  try {
    await runAnchorSweep();
  } finally {
    loggedArgs = logSpy.mock.calls.map((c) => c[0]);
    logSpy.mockRestore();
  }
  const line = loggedArgs
    .filter((a): a is string => typeof a === 'string')
    .map((s) => {
      try {
        return JSON.parse(s) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find((o) => o !== null && o.evt === 'audit_chain_anchor');
  if (!line) throw new Error('no evt:audit_chain_anchor line was logged');
  return line;
}

const ORIGINAL_FLAG = process.env.AUDIT_CHAIN_ANCHOR_ENABLED;
const ORIGINAL_SIGN_KEY = process.env.AUDIT_ANCHOR_SIGNING_KEY;

/** Re-arm the chained Drizzle insert builder for one .insert() call. */
function primeInsert(returnedId = 'incident-1') {
  insertReturningMock.mockResolvedValue([{ id: returnedId }]);
  insertValuesMock.mockReturnValue({ returning: insertReturningMock });
  dbInsertMock.mockReturnValue({ values: insertValuesMock });
}

type HeadRow = { head_chain_seq: number; head_chain_checksum: string | null; entry_count: number };
type DivRow = Record<string, unknown>;

/** Default intact head + anchor-write result for a target. */
const intactHead: HeadRow = { head_chain_seq: 10, head_chain_checksum: 'head10', entry_count: 10 };
function anchorWriteRow(signed = false) {
  return [
    {
      anchor_seq: 1,
      head_chain_seq: 10,
      head_chain_checksum: 'head10',
      entry_count: 10,
      anchored_at: '2026-06-13T04:45:00.000Z',
      signed,
    },
  ];
}

/**
 * Wire dbExecute for one full sweep. `targets` describes, in order (system
 * chain is the implicit first target with no org id), the verify result and
 * head for each. The enumeration result is derived from the org ids.
 */
function mockSweep(
  orgIds: string[],
  perTarget: Array<{ verify: DivRow[]; head?: HeadRow; signed?: boolean }>,
) {
  // 1) enumeration
  dbExecuteMock.mockResolvedValueOnce(orgIds.map((id) => ({ id })));
  // 2) per target: verify, readHead, writeAnchor
  for (const t of perTarget) {
    dbExecuteMock.mockResolvedValueOnce(t.verify);
    dbExecuteMock.mockResolvedValueOnce([t.head ?? intactHead]);
    dbExecuteMock.mockResolvedValueOnce(anchorWriteRow(t.signed ?? false));
  }
}

describe('auditChainAnchor worker', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    runOutsideDbContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    getRepeatableJobsMock.mockResolvedValue([]);
    addMock.mockResolvedValue(undefined);
    removeRepeatableByKeyMock.mockResolvedValue(undefined);
    queueCloseMock.mockResolvedValue(undefined);
    workerCloseMock.mockResolvedValue(undefined);
    dbExecuteMock.mockResolvedValue([]);
    publishEventMock.mockResolvedValue('evt-1');
    primeInsert();
    capturedWorkerProcessor.current = null;
    delete process.env.AUDIT_CHAIN_ANCHOR_ENABLED;
    delete process.env.AUDIT_ANCHOR_SIGNING_KEY;
  });

  afterEach(async () => {
    await shutdownAuditChainAnchorWorker();
    if (ORIGINAL_FLAG === undefined) delete process.env.AUDIT_CHAIN_ANCHOR_ENABLED;
    else process.env.AUDIT_CHAIN_ANCHOR_ENABLED = ORIGINAL_FLAG;
    if (ORIGINAL_SIGN_KEY === undefined) delete process.env.AUDIT_ANCHOR_SIGNING_KEY;
    else process.env.AUDIT_ANCHOR_SIGNING_KEY = ORIGINAL_SIGN_KEY;
  });

  it('exposes a daily cron offset after the in-chain verifier', () => {
    expect(__testOnly.DAILY_CRON).toBe('48 4 * * *');
    expect(__testOnly.JOB_NAME).toBe('audit-chain-anchor');
    expect(__testOnly.REPEAT_JOB_ID).toBe('audit-chain-anchor');
  });

  it('isEnabled defaults ON and accepts standard falsy values', () => {
    delete process.env.AUDIT_CHAIN_ANCHOR_ENABLED;
    expect(__testOnly.isEnabled()).toBe(true);
    process.env.AUDIT_CHAIN_ANCHOR_ENABLED = 'false';
    expect(__testOnly.isEnabled()).toBe(false);
    process.env.AUDIT_CHAIN_ANCHOR_ENABLED = '0';
    expect(__testOnly.isEnabled()).toBe(false);
    process.env.AUDIT_CHAIN_ANCHOR_ENABLED = 'true';
    expect(__testOnly.isEnabled()).toBe(true);
  });

  describe('scheduleAuditChainAnchor', () => {
    it('registers a daily repeatable with a stable jobId', async () => {
      await scheduleAuditChainAnchor();
      expect(addMock).toHaveBeenCalledTimes(1);
      const [, , opts] = addMock.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
      expect((opts.repeat as { pattern: string }).pattern).toBe('48 4 * * *');
      expect(opts.jobId).toBe('audit-chain-anchor');
    });

    it('clears any prior repeatable before registering', async () => {
      getRepeatableJobsMock.mockResolvedValue([
        { name: 'audit-chain-anchor', key: 'old-key' },
        { name: 'something-else', key: 'keep' },
      ]);
      await scheduleAuditChainAnchor();
      expect(removeRepeatableByKeyMock).toHaveBeenCalledWith('old-key');
      expect(removeRepeatableByKeyMock).not.toHaveBeenCalledWith('keep');
    });

    it('skips registration when disabled by env flag', async () => {
      process.env.AUDIT_CHAIN_ANCHOR_ENABLED = 'false';
      await scheduleAuditChainAnchor();
      expect(addMock).not.toHaveBeenCalled();
    });
  });

  describe('runAnchorSweep', () => {
    it('anchors the system chain plus every org and raises no incident when consistent', async () => {
      // system chain has no anchor yet (no_anchor), org-1 consistent (empty divergence).
      mockSweep(
        ['org-1'],
        [
          { verify: [{ reason: 'no_anchor' }] }, // system chain
          { verify: [] }, // org-1 consistent
        ],
      );

      const stats = await runAnchorSweep();

      // 2 targets anchored (system + org-1).
      expect(stats.orgsAnchored).toBe(2);
      expect(stats.divergencesFound).toBe(0); // no_anchor is informational, not counted
      expect(stats.incidentsRaised).toBe(0);
      expect(dbInsertMock).not.toHaveBeenCalled();
      expect(publishEventMock).not.toHaveBeenCalled();
    });

    it('raises a P1 incident when an org chain regressed below its anchor', async () => {
      mockSweep(
        ['org-1', 'org-2'],
        [
          { verify: [] }, // system chain consistent
          { verify: [] }, // org-1 consistent
          {
            // org-2: head moved backwards → tamper
            verify: [
              {
                reason: 'seq_regressed',
                anchor_seq: 7,
                anchored_head_seq: 100,
                anchored_entry_count: 100,
                live_head_seq: 40,
                live_entry_count: 40,
                anchored_head_checksum: 'h100',
                live_head_checksum: 'h40',
              },
            ],
          },
        ],
      );

      const stats = await runAnchorSweep();

      expect(stats.divergencesFound).toBe(1);
      expect(stats.incidentsRaised).toBe(1);
      expect(stats.orgsAnchored).toBe(3); // system + org-1 + org-2 all still anchored forward

      // Exactly one incident, for org-2, p1 / detected / audit_integrity.
      expect(dbInsertMock).toHaveBeenCalledTimes(1);
      const values = insertValuesMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(values.orgId).toBe('org-2');
      expect(values.severity).toBe('p1');
      expect(values.status).toBe('detected');
      expect(values.classification).toBe('audit_integrity');
      expect(String(values.summary)).toContain('seq_regressed');

      // incident.created published once for org-2 with the divergence reason.
      expect(publishEventMock).toHaveBeenCalledTimes(1);
      const [type, orgId, payload, source] = publishEventMock.mock.calls[0] as [
        string,
        string,
        Record<string, unknown>,
        string,
      ];
      expect(type).toBe('incident.created');
      expect(orgId).toBe('org-2');
      expect(source).toBe('audit-chain-anchor');
      expect(payload.reason).toBe('seq_regressed');

      // Sentry captures the divergence too.
      expect(captureExceptionMock).toHaveBeenCalled();
    });

    it('detects a deleted sealed head (anchored_head_missing) as tamper', async () => {
      mockSweep(
        ['org-1'],
        [
          { verify: [] }, // system
          {
            verify: [
              {
                reason: 'anchored_head_missing',
                anchor_seq: 3,
                anchored_head_seq: 50,
                anchored_entry_count: 50,
                live_head_seq: 49,
                live_entry_count: 49,
                anchored_head_checksum: 'h50',
                live_head_checksum: 'h49',
              },
            ],
          },
        ],
      );

      const stats = await runAnchorSweep();
      expect(stats.incidentsRaised).toBe(1);
      expect(__testOnly.TAMPER_REASONS.has('anchored_head_missing')).toBe(true);
    });

    it('treats count_shrank with an intact head as benign retention (no incident)', async () => {
      mockSweep(
        ['org-1'],
        [
          { verify: [] }, // system
          {
            verify: [
              {
                reason: 'count_shrank',
                anchor_seq: 4,
                anchored_head_seq: 80,
                anchored_entry_count: 80,
                live_head_seq: 80, // head unchanged → just a shorter prefix
                live_entry_count: 60,
                anchored_head_checksum: 'h80',
                live_head_checksum: 'h80',
              },
            ],
          },
        ],
      );

      const stats = await runAnchorSweep();
      // Counted as a divergence observation but NOT a tamper incident.
      expect(stats.divergencesFound).toBe(1);
      expect(stats.incidentsRaised).toBe(0);
      expect(stats.chainsEmptied).toBe(0);
      expect(captureMessageMock).not.toHaveBeenCalled();
      expect(dbInsertMock).not.toHaveBeenCalled();
      expect(__testOnly.TAMPER_REASONS.has('count_shrank')).toBe(false);
    });

    it('signs anchors and counts them when a signing key is configured', async () => {
      // 32-byte base64 seed (deterministic for the test).
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      mockSweep(
        ['org-1'],
        [
          { verify: [{ reason: 'no_anchor' }], signed: true }, // system
          { verify: [], signed: true }, // org-1
        ],
      );

      const stats = await runAnchorSweep();
      expect(stats.orgsAnchored).toBe(2);
      expect(stats.anchorsSigned).toBe(2);
    });

    it('treats a fully-pruned (empty) live chain as benign retention, not tamper', async () => {
      // A now-inactive org whose retention window passed its newest row: the
      // prune deleted THROUGH the anchored head and emptied the chain, so the
      // SQL verifier returns count_shrank (NOT seq_regressed) per branch (a0).
      // The worker must treat that as benign (no incident), same as any other
      // count_shrank.
      mockSweep(
        ['org-1'],
        [
          { verify: [] }, // system
          {
            verify: [
              {
                reason: 'count_shrank',
                anchor_seq: 9,
                anchored_head_seq: 120,
                anchored_entry_count: 120,
                live_head_seq: 0, // chain fully pruned away
                live_entry_count: 0,
                anchored_head_checksum: 'h120',
                live_head_checksum: null,
              },
            ],
          },
        ],
      );

      const stats = await runAnchorSweep();
      expect(stats.divergencesFound).toBe(1);
      expect(stats.incidentsRaised).toBe(0);
      expect(dbInsertMock).not.toHaveBeenCalled();
      // Still not a tamper incident, but an emptied chain alerts the operator.
      expect(stats.chainsEmptied).toBe(1);
      expect(captureMessageMock).toHaveBeenCalledTimes(1);
      expect(captureMessageMock.mock.calls[0]![1]).toMatchObject({ eventCode: 'audit_chain_emptied' });
      expect(publishEventMock).not.toHaveBeenCalled();
      // count_shrank is explicitly NOT a tamper reason.
      expect(__testOnly.TAMPER_REASONS.has('count_shrank')).toBe(false);
    });

    it('emitAnchorLog writes one single-line evt:audit_chain_anchor JSON record per target', async () => {
      // Spy console.log; assert the structured anchor line (signed) carries the
      // signed/signingKeyId/canonical/digest fields the off-box forwarder reads.
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      mockSweep(
        ['org-1'],
        [
          { verify: [{ reason: 'no_anchor' }], signed: true }, // system chain
          { verify: [], signed: true }, // org-1
        ],
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let loggedArgs: unknown[];
      try {
        await runAnchorSweep();
      } finally {
        // Snapshot before mockRestore (which clears mock.calls).
        loggedArgs = logSpy.mock.calls.map((c) => c[0]);
        logSpy.mockRestore();
      }

      // Collect every console.log arg that parses as an evt:audit_chain_anchor line.
      const anchorLines = loggedArgs
        .filter((a): a is string => typeof a === 'string')
        .map((s) => {
          try {
            return JSON.parse(s) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(
          (o): o is Record<string, unknown> =>
            o !== null && o.evt === 'audit_chain_anchor',
        );

      // One per target: system chain + org-1.
      expect(anchorLines).toHaveLength(2);
      for (const rec of anchorLines) {
        // Single-line JSON (no embedded newline) for forwarder ingestion.
        expect(JSON.stringify(rec)).not.toContain('\n');
        // Off-box-relevant fields are present.
        expect(rec.signed).toBe(true);
        expect(rec.signingKeyId).toMatch(/^anchor-[0-9a-f]{16}$/);
        expect(typeof rec.canonical).toBe('string');
        expect(String(rec.canonical)).toContain('"v":1');
        expect(rec.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(typeof rec.anchorSeq).toBe('number');
        expect(rec).toHaveProperty('headChainSeq');
        expect(rec).toHaveProperty('entryCount');
        expect(rec).toHaveProperty('anchoredAt');
      }
      // org-1 line carries its org id; system line is null.
      const orgIds = anchorLines.map((r) => r.orgId).sort();
      expect(orgIds).toEqual([null, 'org-1']);
    });

    it('carries the signature itself, verifiable off-box with only the public key (#7470)', async () => {
      // Without the signature on the forwarded line, an off-box copy only says
      // "this was signed" — it cannot be checked against the published key.
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      mockSweep([], [{ verify: [{ reason: 'no_anchor' }], signed: true }]); // system only

      const anchorLine = await sweepAndReadAnchorLine();
      expect(typeof anchorLine.signature).toBe('string');

      const publicKeyB64 = getAnchorSigningPublicKey();
      expect(publicKeyB64).not.toBeNull();
      const publicKey = createPublicKey({
        key: Buffer.from(publicKeyB64!, 'base64'),
        format: 'der',
        type: 'spki',
      });
      expect(
        verify(
          null,
          Buffer.from(String(anchorLine.canonical), 'utf8'),
          publicKey,
          Buffer.from(String(anchorLine.signature), 'base64'),
        ),
      ).toBe(true);
    });

    it('omits the signature when the DB declined to stamp it (head moved mid-sign)', async () => {
      // audit_chain_anchor_head() only stores the signature when the re-read
      // head still matches what was signed; otherwise the row is unsigned and
      // the log line must not claim a signature the DB never kept.
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      mockSweep([], [{ verify: [{ reason: 'no_anchor' }], signed: false }]);

      const anchorLine = await sweepAndReadAnchorLine();
      expect(anchorLine.signed).toBe(false);
      expect(anchorLine.signature).toBeNull();
      expect(anchorLine.signingKeyId).toBeNull();
    });

    it('emits an UNSIGNED anchor line (signed:false, signingKeyId:null) when no key is set', async () => {
      delete process.env.AUDIT_ANCHOR_SIGNING_KEY;
      mockSweep([], [{ verify: [{ reason: 'no_anchor' }], signed: false }]); // system only

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let loggedArgs: unknown[];
      try {
        await runAnchorSweep();
      } finally {
        loggedArgs = logSpy.mock.calls.map((c) => c[0]);
        logSpy.mockRestore();
      }

      const anchorLine = loggedArgs
        .filter((a): a is string => typeof a === 'string')
        .map((s) => {
          try {
            return JSON.parse(s) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((o) => o !== null && o.evt === 'audit_chain_anchor');

      expect(anchorLine).toBeDefined();
      expect(anchorLine!.signed).toBe(false);
      expect(anchorLine!.signingKeyId).toBeNull();
      expect(anchorLine!.signature).toBeNull();
      // Even unsigned, the canonical/digest are emitted so the off-box record is
      // self-describing.
      expect(typeof anchorLine!.canonical).toBe('string');
      expect(anchorLine!.digest).toMatch(/^[0-9a-f]{64}$/);
    });

    it('isolates a per-target failure without aborting the sweep', async () => {
      dbExecuteMock.mockResolvedValueOnce([{ id: 'org-1' }]); // enumeration
      // system chain target: verify throws.
      dbExecuteMock.mockRejectedValueOnce(new Error('verify boom'));
      // org-1 target proceeds normally: verify, readHead, writeAnchor.
      dbExecuteMock.mockResolvedValueOnce([]);
      dbExecuteMock.mockResolvedValueOnce([intactHead]);
      dbExecuteMock.mockResolvedValueOnce(anchorWriteRow(false));

      const stats = await runAnchorSweep();

      expect(stats.errors).toBe(1);
      expect(stats.orgsAnchored).toBe(1); // org-1 still anchored
      expect(captureExceptionMock).toHaveBeenCalled();
    });

    it('counts an unreadable verify result as an error, not as an intact chain, and writes no anchor over it', async () => {
      dbExecuteMock.mockResolvedValueOnce([]); // enumeration: no orgs
      // system chain target: verify returns something that is not a row list.
      dbExecuteMock.mockResolvedValueOnce({ unexpected: true });

      const stats = await runAnchorSweep();

      expect(stats.errors).toBe(1);
      expect(stats.orgsAnchored).toBe(0);
      expect(captureExceptionMock).toHaveBeenCalled();
      // Only the enumeration and the verify ran: no head read, no anchor write.
      expect(dbExecuteMock).toHaveBeenCalledTimes(2);
    });

    it('runs the per-target sweep outside the long-held enumeration txn', async () => {
      mockSweep(['org-1'], [{ verify: [] }, { verify: [] }]);
      await runAnchorSweep();
      expect(runOutsideDbContextMock).toHaveBeenCalled();
    });

    it('does not raise an org incident for a divergence on the system chain', async () => {
      // System chain (orgId null) regressed — surfaced via Sentry, but no
      // org-scoped incident row can be created for it.
      dbExecuteMock.mockResolvedValueOnce([]); // enumeration: no orgs
      dbExecuteMock.mockResolvedValueOnce([
        {
          reason: 'seq_regressed',
          anchor_seq: 1,
          anchored_head_seq: 5,
          anchored_entry_count: 5,
          live_head_seq: 2,
          live_entry_count: 2,
          anchored_head_checksum: 'h5',
          live_head_checksum: 'h2',
        },
      ]); // system verify → tamper
      dbExecuteMock.mockResolvedValueOnce([intactHead]); // readHead
      dbExecuteMock.mockResolvedValueOnce(anchorWriteRow(false)); // writeAnchor

      const stats = await runAnchorSweep();

      expect(stats.divergencesFound).toBe(1);
      expect(stats.incidentsRaised).toBe(0); // no org incident for the system chain
      expect(dbInsertMock).not.toHaveBeenCalled();
      expect(captureExceptionMock).toHaveBeenCalled(); // but Sentry still fires
    });
  });

  describe('anchor signing status log (#7470)', () => {
    async function sweepLogs(): Promise<{ log: string[]; warn: string[]; error: string[] }> {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await runAnchorSweep();
        const text = (spy: typeof logSpy) => spy.mock.calls.map((c) => c.map(String).join(' '));
        return { log: text(logSpy), warn: text(warnSpy), error: text(errorSpy) };
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    }

    it('names the key id and public key when signing is enabled, so operators can pin it off-box', async () => {
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      mockSweep([], [{ verify: [{ reason: 'no_anchor' }], signed: true }]);

      const { log } = await sweepLogs();
      const line = log.find((l) => l.includes('Anchor signing enabled'));
      expect(line).toBeDefined();
      expect(line).toContain(getAnchorSigningKeyId()!);
      expect(line).toContain(getAnchorSigningPublicKey()!);
    });

    it('also logs the key at boot, not only at the 04:45 UTC sweep', async () => {
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64');
      const { initializeAuditChainAnchorWorker } = await import('./auditChainAnchor');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let lines: string[];
      try {
        await initializeAuditChainAnchorWorker();
      } finally {
        lines = logSpy.mock.calls.map((c) => c.map(String).join(' '));
        logSpy.mockRestore();
      }
      expect(lines.some((l) => l.includes('Anchor signing enabled') && l.includes(getAnchorSigningPublicKey()!))).toBe(true);
      expect(dbExecuteMock).not.toHaveBeenCalled(); // boot log only — no sweep ran
    });

    it('warns (and names the variable) when no key is configured', async () => {
      mockSweep([], [{ verify: [{ reason: 'no_anchor' }] }]);
      const { warn } = await sweepLogs();
      expect(warn.some((l) => l.includes('AUDIT_ANCHOR_SIGNING_KEY is NOT set'))).toBe(true);
    });

    it('errors loudly when the configured key is not a 32-byte seed', async () => {
      process.env.AUDIT_ANCHOR_SIGNING_KEY = Buffer.alloc(16, 7).toString('base64');
      // writeAnchor throws on the malformed key before its DB call, so only the
      // enumeration + verify + readHead calls are consumed.
      dbExecuteMock.mockResolvedValueOnce([]);
      dbExecuteMock.mockResolvedValueOnce([{ reason: 'no_anchor' }]);
      dbExecuteMock.mockResolvedValueOnce([intactHead]);

      const { error } = await sweepLogs();
      expect(
        error.some((l) => l.includes('AUDIT_ANCHOR_SIGNING_KEY is set but is not a base64 32-byte Ed25519 seed')),
      ).toBe(true);
    });
  });

  describe('worker processor', () => {
    it('runs the sweep for the scheduled job name', async () => {
      const { createAuditChainAnchorWorker } = await import('./auditChainAnchor');
      createAuditChainAnchorWorker();
      expect(capturedWorkerProcessor.current).toBeTypeOf('function');

      mockSweep([], [{ verify: [{ reason: 'no_anchor' }] }]); // just the system chain

      const result = await capturedWorkerProcessor.current!({ name: 'audit-chain-anchor' });
      expect((result as { orgsAnchored: number }).orgsAnchored).toBe(1);
    });

    it('ignores unknown job names', async () => {
      const { createAuditChainAnchorWorker } = await import('./auditChainAnchor');
      createAuditChainAnchorWorker();
      const result = await capturedWorkerProcessor.current!({ name: 'bogus' });
      expect((result as { skipped: boolean }).skipped).toBe(true);
      expect(dbExecuteMock).not.toHaveBeenCalled();
    });
  });
});

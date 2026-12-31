import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  encryptSecret: vi.fn((v: string) => `enc(${v})`),
  decryptForColumn: vi.fn((_t: string, _c: string, v: string | null | undefined) =>
    v?.startsWith('enc(') ? v.slice(4, -1) : (v ?? null)
  ),
  isPrivateIp: vi.fn((_ip: string) => false),
  lookup: vi.fn(async (_host: string, _opts?: unknown) => [{ address: '203.0.113.10' }]),
  sftpConnect: vi.fn(async (_opts?: { hostVerifier?: (k: Buffer) => boolean }): Promise<undefined> => undefined),
  sftpList: vi.fn(async () => [{ name: '123456.zip', size: 1024 }]),
  sftpFastGet: vi.fn(async () => undefined),
  sftpEnd: vi.fn(async () => undefined),
  zipEntries: vi.fn(),
  zipEntryData: vi.fn(),
  zipClose: vi.fn(async () => undefined),
  writeAuditEvent: vi.fn(),
}));

vi.mock('../db', () => ({
  db: mocks.db,
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withDbAccessContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('./secretCrypto', () => ({
  encryptSecret: mocks.encryptSecret,
  decryptForColumn: mocks.decryptForColumn,
}));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: mocks.writeAuditEvent,
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));
vi.mock('./urlSafety', () => ({ isPrivateIp: (ip: string) => mocks.isPrivateIp(ip) }));
vi.mock('node:dns', () => ({ promises: { lookup: mocks.lookup } }));
vi.mock('ssh2-sftp-client', () => ({
  default: class {
    connect = mocks.sftpConnect;
    list = mocks.sftpList;
    fastGet = mocks.sftpFastGet;
    end = mocks.sftpEnd;
  },
}));
vi.mock('node-stream-zip', () => ({
  default: {
    async: class {
      entries = mocks.zipEntries;
      entryData = mocks.zipEntryData;
      close = mocks.zipClose;
    },
  },
}));

import {
  sftpUsername,
  remoteFileName,
  REGION_HOSTS,
  SFTP_MASKED_SECRET,
  TdSynnexSftpError,
  syncSftpPriceFile,
  saveSftpConfig,
  testSftpConnection,
  getSftpStatus,
  acceptSftpHostKey,
} from './tdSynnexSftpSync';
import { isSelfManagedDbContextRoute } from '../middleware/selfManagedDbContextRoutes';

const SAMPLE_HDR = 'SAMPLE846~HDR~190227~190227~C~~~~~';
const SAMPLE_DTL =
  'SAMPLE846~DTL~C8061ARPC~PCI-C8061ARPC~2558723~A~PCI TONER~PCI~34189~120~0~0~36.62~62.76~0~0~Y~0~Y~0~36.62~0~ ~0~009088334~0~2260~4.15~N~0~~US~35.02~845161022245~44103103~COMPHP~091029~NNY~~A~S~35.02~34.06~35.02~Y~~N~~~LONG1~LONG2~LONG3~15.30~6.60~9.50~0~~~~~0~0~0~0~~~~US         N~0~120';

function apFile(qualifier: 'C' | 'U'): Buffer {
  const hdr = SAMPLE_HDR.replace('~190227~C~', `~190227~${qualifier}~`);
  return Buffer.from(`${hdr}\n${SAMPLE_DTL}\n`, 'latin1');
}

/** Integration row as stored: account number plain, password encrypted. */
const INTEGRATION = {
  id: 'int-1',
  partnerId: 'partner-1',
  region: 'US',
  accountNumber: '123456',
  credentials: { password: 'enc(s3cret)' },
  enabled: true,
};

/** Every row-lock mode a read asked for, in order. */
const lockModes: string[] = [];

/**
 * A plain read returns `row`; a read under `FOR UPDATE` returns `lockedRow`,
 * the row as it is once every earlier writer has committed.
 */
function selectChain(row: unknown, lockedRow: unknown = row) {
  const rows = row ? [row] : [];
  const lockedRows = lockedRow ? [lockedRow] : [];
  return {
    from: () => ({
      where: () => Object.assign(Promise.resolve(rows), {
        for: (mode: string) => {
          lockModes.push(mode);
          return Promise.resolve(mode === 'update' ? lockedRows : rows);
        },
      }),
    }),
  };
}

function stubSelect(row: unknown) {
  mocks.db.select.mockReturnValue(selectChain(row));
}

/**
 * A plain read returns `first`. Only a read under the row lock sees `later`,
 * the settings another writer committed meanwhile.
 */
function stubSelectThen(first: unknown, later: unknown) {
  mocks.db.select.mockReturnValue(selectChain(first, later));
}

function stubWrites() {
  mocks.db.update.mockReturnValue({ set: () => ({ where: () => Promise.resolve([]) }) });
  const insertedBatches: unknown[][] = [];
  mocks.db.insert.mockReturnValue({
    values: (batch: unknown[]) => {
      insertedBatches.push(batch);
      return { onConflictDoUpdate: () => Promise.resolve([]) };
    },
  });
  const deleteCalls: unknown[] = [];
  mocks.db.delete.mockReturnValue({
    where: (w: unknown) => {
      deleteCalls.push(w);
      return { returning: () => Promise.resolve([{ id: 'stale-1' }]) };
    },
  });
  return { insertedBatches, deleteCalls };
}

beforeEach(() => {
  // clearAllMocks resets calls but NOT implementations, so every stub that any
  // test overrides with mockRejectedValue must be re-primed here — otherwise a
  // rejection leaks into the next test and it fails for the wrong reason.
  vi.clearAllMocks();
  lockModes.length = 0;
  mocks.isPrivateIp.mockReturnValue(false);
  mocks.lookup.mockResolvedValue([{ address: '203.0.113.10' }]);
  mocks.sftpConnect.mockResolvedValue(undefined);
  mocks.sftpFastGet.mockResolvedValue(undefined);
  mocks.sftpEnd.mockResolvedValue(undefined);
  mocks.sftpList.mockResolvedValue([{ name: '123456.zip', size: 1024 }]);
  mocks.zipEntries.mockResolvedValue({ '123456.AP': { name: '123456.AP', size: 2048, isDirectory: false } });
  mocks.zipEntryData.mockResolvedValue(apFile('C'));
  mocks.zipClose.mockResolvedValue(undefined);
});

describe('derived identifiers', () => {
  it("derives the US username as 'u' + account number", () => {
    expect(sftpUsername('US', '123456')).toBe('u123456');
  });

  it("derives the Canada username as 'c' + account number", () => {
    expect(sftpUsername('CA', '123456')).toBe('c123456');
  });

  it('derives the remote filename from the account number', () => {
    expect(remoteFileName('123456')).toBe('123456.zip');
  });

  it('pins the host per region — it is never partner-supplied', () => {
    expect(REGION_HOSTS.US.host).toBe('sftp.us.tdsynnex.com');
    expect(REGION_HOSTS.CA.host).toBe('sftp.ca.tdsynnex.com');
  });
});

describe('syncSftpPriceFile — full vs delta', () => {
  it('upserts rows and PRUNES stale ones after a full file (HDR "C")', async () => {
    stubSelect(INTEGRATION);
    const { insertedBatches, deleteCalls } = stubWrites();
    mocks.zipEntryData.mockResolvedValue(apFile('C'));

    const res = await syncSftpPriceFile('int-1');

    expect(res.isFullFile).toBe(true);
    expect(res.rowsWritten).toBe(1);
    expect(insertedBatches).toHaveLength(1);
    // A full file is an authoritative snapshot: rows absent from it are gone.
    expect(deleteCalls).toHaveLength(1);
    expect(res.rowsPruned).toBe(1);
  });

  it('does NOT prune after a delta file (HDR "U") — pruning would wipe the catalog', async () => {
    stubSelect(INTEGRATION);
    const { insertedBatches, deleteCalls } = stubWrites();
    mocks.zipEntryData.mockResolvedValue(apFile('U'));

    const res = await syncSftpPriceFile('int-1');

    expect(res.isFullFile).toBe(false);
    expect(res.rowsWritten).toBe(1);
    expect(insertedBatches).toHaveLength(1);
    expect(deleteCalls).toHaveLength(0); // the whole point
    expect(res.rowsPruned).toBe(0);
  });

  it('persists every parsed field — manufacturer/UPC/ABC-code were silently dropped before', async () => {
    stubSelect(INTEGRATION);
    const { insertedBatches } = stubWrites();

    await syncSftpPriceFile('int-1');

    const row = (insertedBatches[0] as Array<Record<string, unknown>>)[0]!;
    // These are the searchable/quote-critical fields. manufacturer + upc are what
    // a tech actually searches by; abcCode is what says "this SKU is EOL".
    expect(row.manufacturer).toBe('PCI');            // field 08
    expect(row.upc).toBe('845161022245');            // field 34
    expect(row.unspsc).toBe('44103103');             // field 35
    expect(row.abcCode).toBe('A');                   // field 40
    expect(row.tdPartNo).toBe('PCI-C8061ARPC');      // field 04
    expect(row.costWithoutPromo).toBe('36.62');      // field 21
    expect(row.cost).toBe('36.62');                  // field 13 — the quotable one
  });

  it('downloads the file named after the account number', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    await syncSftpPriceFile('int-1');
    expect(mocks.sftpFastGet).toHaveBeenCalledWith('123456.zip', expect.stringContaining('123456.zip'));
  });

  it('authenticates with the derived username and decrypted password', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    await syncSftpPriceFile('int-1');
    expect(mocks.sftpConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'sftp.us.tdsynnex.com',
        username: 'u123456',
        password: 's3cret',
      })
    );
  });
});

describe('syncSftpPriceFile — failure handling', () => {
  it('refuses to sync a disabled integration', async () => {
    stubSelect({ ...INTEGRATION, enabled: false });
    stubWrites();
    await expect(syncSftpPriceFile('int-1')).rejects.toThrow(/disabled/i);
  });

  it('fails when the file is not on the server yet', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    mocks.sftpList.mockResolvedValue([]); // account provisioned, file not generated yet
    await expect(syncSftpPriceFile('int-1')).rejects.toThrow(TdSynnexSftpError);
    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_FILE_NOT_FOUND' });
  });

  it('maps an auth rejection to SFTP_AUTH_FAILED without echoing provider text', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    mocks.sftpConnect.mockRejectedValue(new Error('All configured authentication methods failed'));
    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_AUTH_FAILED' });
  });

  it('refuses to connect when the host resolves only to private IPs', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    mocks.lookup.mockResolvedValue([{ address: '10.0.0.5' }]);
    mocks.isPrivateIp.mockReturnValue(true);
    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_BLOCKED' });
    expect(mocks.sftpConnect).not.toHaveBeenCalled();
  });

  it('never writes the password into last_sync_error', async () => {
    stubSelect(INTEGRATION);
    mocks.db.insert.mockReturnValue({ values: () => ({ onConflictDoUpdate: () => Promise.resolve([]) }) });
    mocks.db.delete.mockReturnValue({ where: () => ({ returning: () => Promise.resolve([]) }) });

    const setCalls: Array<Record<string, unknown>> = [];
    mocks.db.update.mockReturnValue({
      set: (v: Record<string, unknown>) => {
        setCalls.push(v);
        return { where: () => Promise.resolve([]) };
      },
    });
    // A transport error that leaks the password in its message.
    mocks.sftpConnect.mockRejectedValue(new Error('connect failed for password s3cret'));

    await expect(syncSftpPriceFile('int-1')).rejects.toThrow();

    const errorWrite = setCalls.find((s) => s.lastSyncStatus === 'error');
    expect(errorWrite).toBeDefined();
    const persisted = String(errorWrite!.lastSyncError);
    expect(persisted).not.toContain('s3cret');
    expect(persisted).toContain(SFTP_MASKED_SECRET);
  });
});

describe('testSftpConnection', () => {
  const actor = { partnerId: 'partner-1', userId: 'user-1', scope: 'partner' } as never;
  const ctx = { partnerId: 'partner-1', scope: 'partner' } as never;

  it('must NOT hold a pooled DB connection across the SSH handshake (#1448)', () => {
    // runOutsideDbContext alone does not close the transaction the auth
    // middleware opens, so the route has to opt out of the ambient txn entirely.
    // If this entry is ever dropped, a 30s SFTP timeout pins a PG connection.
    expect(
      isSelfManagedDbContextRoute('POST', '/api/v1/catalog/distributors/td-synnex-sftp/test')
    ).toBe(true);
  });

  it('reports success-but-no-file for a freshly provisioned account', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    mocks.sftpList.mockResolvedValue([]); // authenticates, file not generated yet

    const res = await testSftpConnection(actor, ctx);

    expect(res.success).toBe(true);
    expect(res.fileFound).toBe(false);
    expect(res.message).toMatch(/24 hours/);
  });

  it('reports the file as found once TD SYNNEX has generated it', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    const res = await testSftpConnection(actor, ctx);
    expect(res.success).toBe(true);
    expect(res.fileFound).toBe(true);
  });

  it('reports a failure without leaking the password', async () => {
    stubSelect(INTEGRATION);
    stubWrites();
    mocks.sftpConnect.mockRejectedValue(new Error('boom s3cret'));

    const res = await testSftpConnection(actor, ctx);

    expect(res.success).toBe(false);
    expect(String(res.error)).not.toContain('s3cret');
  });
});

describe('saveSftpConfig', () => {
  const actor = { partnerId: 'partner-1', userId: 'user-1', scope: 'partner' } as never;

  function stubUpsert() {
    const saved: Array<Record<string, unknown>> = [];
    mocks.db.insert.mockReturnValue({
      values: (v: Record<string, unknown>) => {
        saved.push(v);
        return {
          onConflictDoUpdate: () => ({
            returning: () => Promise.resolve([{ ...INTEGRATION, ...v }]),
          }),
        };
      },
    });
    return saved;
  }

  it('encrypts the password and never returns it in plaintext', async () => {
    stubSelect(undefined);
    const saved = stubUpsert();

    const res = await saveSftpConfig(actor, { region: 'US', accountNumber: '123456', password: 'hunter2' });

    expect((saved[0]!.credentials as Record<string, unknown>).password).toBe('enc(hunter2)');
    expect(res.credentials.password).toBe(SFTP_MASKED_SECRET);
    expect(JSON.stringify(res)).not.toContain('hunter2');
  });

  it('does not overwrite the stored password when the UI echoes the mask back', async () => {
    stubSelect(INTEGRATION);
    const saved = stubUpsert();

    await saveSftpConfig(actor, { accountNumber: '123456', password: SFTP_MASKED_SECRET });

    // Still the ORIGINAL ciphertext, not enc('********').
    expect((saved[0]!.credentials as Record<string, unknown>).password).toBe('enc(s3cret)');
  });

  it('rejects a non-numeric account number (it derives the username and filename)', async () => {
    stubSelect(undefined);
    stubUpsert();
    await expect(saveSftpConfig(actor, { accountNumber: 'u123456' }))
      .rejects.toMatchObject({ code: 'SFTP_CREDENTIALS_INVALID' });
  });

  it('surfaces the derived username and filename so a typo is visible', async () => {
    stubSelect(undefined);
    stubUpsert();
    const res = await saveSftpConfig(actor, { region: 'US', accountNumber: '123456', password: 'x' });
    expect(res.username).toBe('u123456');
    expect(res.remoteFileName).toBe('123456.zip');
    expect(res.host).toBe('sftp.us.tdsynnex.com');
  });
});

describe('server host key', () => {
  const CA_HOST = 'sftp.ca.tdsynnex.com';
  const actor = { partnerId: 'partner-1', userId: 'user-1', scope: 'partner' } as never;
  const ctx = { partnerId: 'partner-1', scope: 'partner' } as never;
  const KEY_A = Buffer.from('synthetic-host-key-a');
  const KEY_B = Buffer.from('synthetic-host-key-b');
  const fingerprintOf = (key: Buffer) =>
    `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  const FP_A = fingerprintOf(KEY_A);
  const FP_B = fingerprintOf(KEY_B);
  const pinnedA = {
    hostKey: { host: 'sftp.us.tdsynnex.com', fingerprint: FP_A, pinnedAt: '2026-12-01T00:00:00.000Z' },
  };
  const presentedB = {
    hostKeyPresented: { host: 'sftp.us.tdsynnex.com', fingerprint: FP_B, seenAt: '2026-12-02T00:00:00.000Z' },
  };

  /** Emulates ssh2: the connection is refused when the verifier returns false. */
  function serverPresents(key: Buffer) {
    mocks.sftpConnect.mockImplementation(async (opts?: { hostVerifier?: (k: Buffer) => boolean }) => {
      if (typeof opts?.hostVerifier !== 'function') return undefined; // accepts any key
      if (opts.hostVerifier(key) === false) throw new Error('connect: Host denied (verification failed)');
      return undefined;
    });
  }

  function captureUpdates() {
    const setCalls: Array<Record<string, unknown>> = [];
    mocks.db.update.mockReturnValue({
      set: (v: Record<string, unknown>) => {
        setCalls.push(v);
        const where = () => Object.assign(Promise.resolve([{ ...INTEGRATION, ...v }]), {
          returning: () => Promise.resolve([{ ...INTEGRATION, ...v }]),
        });
        return { where };
      },
    });
    mocks.db.insert.mockReturnValue({ values: () => ({ onConflictDoUpdate: () => Promise.resolve([]) }) });
    mocks.db.delete.mockReturnValue({ where: () => ({ returning: () => Promise.resolve([]) }) });
    return setCalls;
  }

  const settingsOf = (s: Record<string, unknown>) => s.settings as Record<string, Record<string, unknown> | undefined> | undefined;

  it('supplies a host-key check to the SSH client', async () => {
    stubSelect(INTEGRATION);
    captureUpdates();
    await testSftpConnection(actor, ctx);
    expect(mocks.sftpConnect).toHaveBeenCalledWith(expect.objectContaining({ hostVerifier: expect.any(Function) }));
  });

  it('pins the server key on the first successful connection of an existing integration', async () => {
    stubSelect({ ...INTEGRATION, settings: {} });
    const setCalls = captureUpdates();
    serverPresents(KEY_A);

    const res = await testSftpConnection(actor, ctx);

    expect(res.success).toBe(true);
    const pin = setCalls.find((s) => settingsOf(s)?.hostKey);
    expect(pin).toBeDefined();
    expect(settingsOf(pin!)!.hostKey).toMatchObject({ host: 'sftp.us.tdsynnex.com', fingerprint: FP_A });
  });

  it('does not pin a key when authentication fails', async () => {
    stubSelect({ ...INTEGRATION, settings: {} });
    const setCalls = captureUpdates();
    mocks.sftpConnect.mockImplementation(async (opts?: { hostVerifier?: (k: Buffer) => boolean }) => {
      opts?.hostVerifier?.(KEY_A);
      throw new Error('All configured authentication methods failed');
    });

    const res = await testSftpConnection(actor, ctx);

    expect(res.success).toBe(false);
    expect(setCalls.some((s) => settingsOf(s)?.hostKey)).toBe(false);
  });

  it('connects when the server presents the pinned key', async () => {
    stubSelect({ ...INTEGRATION, settings: pinnedA });
    captureUpdates();
    serverPresents(KEY_A);
    const res = await testSftpConnection(actor, ctx);
    expect(res.success).toBe(true);
  });

  it('refuses a server whose key differs from the pinned key and names both fingerprints', async () => {
    stubSelect({ ...INTEGRATION, settings: pinnedA });
    const setCalls = captureUpdates();
    serverPresents(KEY_B);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({
      code: 'SFTP_HOST_KEY_MISMATCH',
      message: expect.stringContaining(FP_A),
    });
    await expect(syncSftpPriceFile('int-1')).rejects.toThrow(FP_B);
    expect(mocks.sftpList).not.toHaveBeenCalled();
    expect(mocks.sftpFastGet).not.toHaveBeenCalled();

    // The presented key is recorded so an administrator can review and accept
    // it; the pinned key is left unchanged.
    const recorded = setCalls.find((s) => settingsOf(s)?.hostKeyPresented);
    expect(recorded).toBeDefined();
    expect(settingsOf(recorded!)!.hostKey).toMatchObject({ fingerprint: FP_A });
    expect(settingsOf(recorded!)!.hostKeyPresented).toMatchObject({ host: 'sftp.us.tdsynnex.com', fingerprint: FP_B });
  });

  it('records a refused key on top of the settings as they are now, keeping a key accepted meanwhile', async () => {
    // The connection started with A pinned; while it was refused for B, an
    // administrator accepted B and another setting was added.
    const acceptedB = { hostKey: { host: 'sftp.us.tdsynnex.com', fingerprint: FP_B, pinnedAt: '2026-12-03T00:00:00.000Z' }, note: 'kept' };
    stubSelectThen({ ...INTEGRATION, settings: pinnedA }, { ...INTEGRATION, settings: acceptedB });
    const setCalls = captureUpdates();
    serverPresents(KEY_B);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });

    // Nothing writes the stale pin back.
    expect(setCalls.some((s) => settingsOf(s)?.hostKey?.fingerprint === FP_A)).toBe(false);
    expect(setCalls.some((s) => settingsOf(s)?.hostKeyPresented)).toBe(false);
  });

  it('keeps settings written after the connection started when it records a refused key', async () => {
    stubSelectThen({ ...INTEGRATION, settings: pinnedA }, { ...INTEGRATION, settings: { ...pinnedA, note: 'kept' } });
    const setCalls = captureUpdates();
    serverPresents(KEY_B);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });

    const recorded = setCalls.find((s) => settingsOf(s)?.hostKeyPresented);
    expect(recorded).toBeDefined();
    expect(settingsOf(recorded!)).toMatchObject({ note: 'kept', hostKeyPresented: { fingerprint: FP_B } });
  });

  describe('two first connections at once', () => {
    const pinnedMeanwhile = (fingerprint: string) => ({
      hostKey: { host: 'sftp.us.tdsynnex.com', fingerprint, pinnedAt: '2026-12-03T00:00:00.000Z' },
    });

    it('does not pin over a key another connection pinned meanwhile, and refuses this connection when its key differs', async () => {
      stubSelectThen({ ...INTEGRATION, settings: {} }, { ...INTEGRATION, settings: pinnedMeanwhile(FP_B) });
      const setCalls = captureUpdates();
      serverPresents(KEY_A);

      const res = await testSftpConnection(actor, ctx);

      expect(res.success).toBe(false);
      expect(res.error).toContain(FP_A);
      expect(res.error).toContain(FP_B);
      expect(mocks.sftpList).not.toHaveBeenCalled();
      expect(setCalls.some((s) => settingsOf(s)?.hostKey?.fingerprint === FP_A)).toBe(false);
      // The key this connection saw is kept for an administrator to review.
      const recorded = setCalls.find((s) => settingsOf(s)?.hostKeyPresented);
      expect(settingsOf(recorded!)).toMatchObject({ hostKey: { fingerprint: FP_B }, hostKeyPresented: { fingerprint: FP_A } });
    });

    it('a sync whose key differs from the one pinned meanwhile downloads nothing', async () => {
      stubSelectThen({ ...INTEGRATION, settings: {} }, { ...INTEGRATION, settings: pinnedMeanwhile(FP_B) });
      captureUpdates();
      serverPresents(KEY_A);

      await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });
      expect(mocks.sftpFastGet).not.toHaveBeenCalled();
    });

    it('a first connection to the old region does not replace the pin of the region the integration moved to meanwhile', async () => {
      const caPin = { hostKey: { host: CA_HOST, fingerprint: FP_B, pinnedAt: '2026-12-03T00:00:00.000Z' } };
      stubSelectThen({ ...INTEGRATION, region: 'US', settings: {} }, { ...INTEGRATION, region: 'CA', settings: caPin });
      const setCalls = captureUpdates();
      serverPresents(KEY_A);

      await testSftpConnection(actor, ctx);

      expect(setCalls.some((s) => settingsOf(s)?.hostKey)).toBe(false);
    });

    it('carries on when the key pinned meanwhile is the one this connection saw', async () => {
      stubSelectThen({ ...INTEGRATION, settings: {} }, { ...INTEGRATION, settings: pinnedMeanwhile(FP_A) });
      const setCalls = captureUpdates();
      serverPresents(KEY_A);

      const res = await testSftpConnection(actor, ctx);

      expect(res.success).toBe(true);
      expect(setCalls.some((s) => settingsOf(s)?.hostKey || settingsOf(s)?.hostKeyPresented)).toBe(false);
    });
  });

  it('audits a refused host key once, when the presented key changes', async () => {
    stubSelect({ ...INTEGRATION, settings: pinnedA });
    captureUpdates();
    serverPresents(KEY_B);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });

    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: null,
      partnerId: 'partner-1',
      actorType: 'system',
      action: 'catalog.td_synnex_sftp.host_key_refused',
      resourceType: 'td_synnex_sftp_integration',
      resourceId: 'int-1',
      result: 'failure',
      details: expect.objectContaining({ host: 'sftp.us.tdsynnex.com', presentedFingerprint: FP_B, pinnedFingerprint: FP_A }),
    }));
  });

  it('does not audit or rewrite again when the server keeps presenting the key already recorded', async () => {
    stubSelect({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } });
    const setCalls = captureUpdates();
    serverPresents(KEY_B);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });

    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
    expect(setCalls.some((s) => settingsOf(s)?.hostKeyPresented)).toBe(false);
  });

  it('audits again when the server presents yet another key', async () => {
    const KEY_C = Buffer.from('synthetic-host-key-c');
    stubSelect({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } });
    const setCalls = captureUpdates();
    serverPresents(KEY_C);

    await expect(syncSftpPriceFile('int-1')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_MISMATCH' });

    expect(mocks.writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ presentedFingerprint: fingerprintOf(KEY_C), previousPresentedFingerprint: FP_B }),
    }));
    expect(setCalls.find((s) => settingsOf(s)?.hostKeyPresented)).toBeDefined();
  });

  it('shows the pinned and the refused fingerprint in the integration status', async () => {
    stubSelect({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } });
    const status = await getSftpStatus(actor);
    expect(status.hostKey).toMatchObject({ fingerprint: FP_A, pinnedAt: '2026-12-01T00:00:00.000Z' });
    expect(status.hostKeyPresented).toMatchObject({ fingerprint: FP_B });
  });

  it('lets an administrator accept the key the server presented', async () => {
    stubSelect({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } });
    const setCalls = captureUpdates();

    const res = await acceptSftpHostKey(actor, FP_B);

    // Built from the row read under its lock.
    expect(lockModes).toEqual(['update']);
    const settings = settingsOf(setCalls[0]!)!;
    expect(settings.hostKey).toMatchObject({ host: 'sftp.us.tdsynnex.com', fingerprint: FP_B, acceptedBy: 'user-1' });
    expect(settings.hostKeyPresented).toBeUndefined();
    expect(res.previousFingerprint).toBe(FP_A);
    expect(res.status.hostKey).toMatchObject({ fingerprint: FP_B });
    expect(res.status.hostKeyPresented).toBeNull();
  });

  it('decides an accept from the row read under its lock, not from an earlier copy', async () => {
    // A newer refusal (key A presented again) committed before this accept took the lock.
    const presentedA = { hostKeyPresented: { host: 'sftp.us.tdsynnex.com', fingerprint: FP_A, seenAt: '2026-12-03T00:00:00.000Z' } };
    stubSelectThen({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } }, { ...INTEGRATION, settings: { hostKey: pinnedA.hostKey, ...presentedA } });
    const setCalls = captureUpdates();

    await expect(acceptSftpHostKey(actor, FP_B)).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_NOT_PRESENTED' });
    expect(setCalls).toHaveLength(0);
  });

  it('refuses to accept a fingerprint the server did not present', async () => {
    stubSelect({ ...INTEGRATION, settings: { ...pinnedA, ...presentedB } });
    const setCalls = captureUpdates();

    await expect(acceptSftpHostKey(actor, 'SHA256:somethingElse')).rejects.toMatchObject({ code: 'SFTP_HOST_KEY_NOT_PRESENTED' });
    expect(setCalls).toHaveLength(0);
  });
});

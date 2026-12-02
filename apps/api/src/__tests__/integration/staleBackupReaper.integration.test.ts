import './setup';

import net from 'node:net';
import { beforeEach, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  devices,
  organizations,
  partners,
  sites,
} from '../../db/schema';
import { reapStaleBackupJobs } from '../../jobs/staleCommandReaper';
import { resetSignalRecordingWindowForTests, signalRecordingWindowStart } from '../../jobs/backupSignalRecording';
import { applyBackupProgress } from '../../services/backupProgress';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// #11766: a fresh process discounts silence before its first reaper cycle.
// These cases are about the reap rules, so recording is open throughout unless
// a case says otherwise.
beforeEach(() => {
  resetSignalRecordingWindowForTests(0);
});

// Real-Postgres proof that the reaper's WHERE guard is honoured — the chainable
// Drizzle mock in the unit suite swallows `.where()`, so deleting the
// status='running' / inArray(status, in-flight) guards passes every unit test.
// This exercises the actual predicate: a terminal (completed) job is NOT reaped,
// while an in-flight stalled job IS. The device is left `offline` so the stall
// reap takes the no-stop-command branch (no Redis/command-queue dependency).
runDb('reaps an in-flight stalled backup job but leaves a terminal (completed) job untouched', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const staleProgress = new Date(Date.now() - 20 * 60 * 1000); // 20min > 15min stall window
  const started = new Date(Date.now() - 40 * 60 * 1000);

  const ids = await withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Reap Partner ${unique}`, slug: `reap-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Reap Org ${unique}`, slug: `reap-org-${unique}`, type: 'customer', status: 'active' })
      .returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Reap Site ${unique}` }).returning({ id: sites.id });
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org!.id,
        siteId: site!.id,
        agentId: `reap-agent-${unique}`,
        hostname: `reap-host-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning({ id: devices.id });
    const [config] = await db
      .insert(backupConfigs)
      .values({ orgId: org!.id, name: `Reap Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
      .returning({ id: backupConfigs.id });

    const base = { orgId: org!.id, configId: config!.id, deviceId: device!.id, startedAt: started, lastProgressAt: staleProgress };
    const [runningJob] = await db
      .insert(backupJobs)
      .values({ ...base, status: 'running' })
      .returning({ id: backupJobs.id });
    const [completedJob] = await db
      .insert(backupJobs)
      .values({ ...base, status: 'completed', completedAt: new Date(Date.now() - 19 * 60 * 1000) })
      .returning({ id: backupJobs.id });

    return { runningJob: runningJob!.id, completedJob: completedJob!.id };
  });

  const reaped = await withSystemDbAccessContext(() => reapStaleBackupJobs());
  // Shared DB may have other stalled jobs; assert on our specific rows.
  expect(reaped).toBeGreaterThanOrEqual(1);

  await withSystemDbAccessContext(async () => {
    const [runningRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.runningJob));
    expect(runningRow!.status).toBe('failed');
    expect(runningRow!.errorLog ?? '').toContain('[stale-backup-reaper]');

    const [completedRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.completedJob));
    // The terminal job MUST be untouched — if the status guard were dropped, the
    // reaper would clobber this completed job to failed.
    expect(completedRow!.status).toBe('completed');
    expect(completedRow!.errorLog ?? '').not.toContain('[stale-backup-reaper]');
  });
});

// #2798: a live agent (keepalive fresh) whose transfer counters stopped moving
// used to be unreapable, because the keepalive refreshed last_progress_at. The
// no-transfer rule keys on last_progress_at alone, with a window sized so a
// legitimately slow single large file is not killed.
runDb('reaps a live-but-wedged job on the no-transfer rule, but spares a live job that may still be uploading a large file', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fresh = new Date(Date.now() - 60 * 1000);
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const GiB = 1024 * 1024 * 1024;

  const ids = await withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Wedge Partner ${unique}`, slug: `wedge-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Wedge Org ${unique}`, slug: `wedge-org-${unique}`, type: 'customer', status: 'active' })
      .returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Wedge Site ${unique}` }).returning({ id: sites.id });
    // Offline status keeps the reap on the no-stop-command branch (no Redis);
    // the fresh keepalive keeps rule B (offline grace) from firing first.
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org!.id,
        siteId: site!.id,
        agentId: `wedge-agent-${unique}`,
        hostname: `wedge-host-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning({ id: devices.id });
    const [config] = await db
      .insert(backupConfigs)
      .values({ orgId: org!.id, name: `Wedge Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
      .returning({ id: backupConfigs.id });

    const base = {
      orgId: org!.id, configId: config!.id, deviceId: device!.id, status: 'running' as const,
      startedAt: threeHoursAgo, lastProgressAt: threeHoursAgo, lastKeepaliveAt: fresh,
    };
    // 1 GiB left: the 2h floor applies, 3h without a transfer is a wedge.
    const [wedged] = await db
      .insert(backupJobs)
      .values({ ...base, totalSize: 10 * GiB, transferredSize: 9 * GiB })
      .returning({ id: backupJobs.id });
    // 90 GiB left: at the 512 KiB/s floor rate one remaining file could still
    // legitimately be in flight after 3h, so this must be spared.
    const [bigFile] = await db
      .insert(backupJobs)
      .values({ ...base, totalSize: 100 * GiB, transferredSize: 10 * GiB })
      .returning({ id: backupJobs.id });
    return { wedged: wedged!.id, bigFile: bigFile!.id };
  });

  await withSystemDbAccessContext(() => reapStaleBackupJobs());

  await withSystemDbAccessContext(async () => {
    const [wedgedRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.wedged));
    expect(wedgedRow!.status).toBe('failed');
    expect(wedgedRow!.errorLog ?? '').toContain('no data transferred');

    const [bigRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.bigFile));
    expect(bigRow!.status).toBe('running');
  });
});

// #11014: a resumed multi-TB snapshot re-reads everything an earlier run
// already uploaded before its first upload, so transferred_size sits at 0 for
// hours. The agent now reports the files/bytes it has checked; their movement
// advances last_progress_at through the real progress path, which keeps the
// job alive past 24 h. A job whose checked counters stop moving is still
// reaped on the same rule.
runDb('a resume pass whose verified counters keep moving is spared past 24 h; one whose counters froze is reaped', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fresh = new Date(Date.now() - 60 * 1000);
  const thirtyHoursAgo = new Date(Date.now() - 30 * 60 * 60 * 1000);
  const GiB = 1024 * 1024 * 1024;
  const agentId = `verify-agent-${unique}`;

  const ids = await withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Verify Partner ${unique}`, slug: `verify-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Verify Org ${unique}`, slug: `verify-org-${unique}`, type: 'customer', status: 'active' })
      .returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Verify Site ${unique}` }).returning({ id: sites.id });
    // Offline keeps the reap on the no-stop-command branch (no Redis); the
    // fresh keepalive keeps rule B (offline grace) from firing first.
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org!.id,
        siteId: site!.id,
        agentId,
        hostname: `verify-host-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning({ id: devices.id });
    const [config] = await db
      .insert(backupConfigs)
      .values({ orgId: org!.id, name: `Verify Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
      .returning({ id: backupConfigs.id });

    // 30 h into a resume of a 2.4 TB selection, nothing uploaded yet, 400 GiB
    // of the earlier run's files checked so far.
    const base = {
      orgId: org!.id, configId: config!.id, deviceId: device!.id, status: 'running' as const,
      startedAt: thirtyHoursAgo, lastProgressAt: thirtyHoursAgo, lastKeepaliveAt: fresh,
      totalSize: 2400 * GiB, transferredSize: 0, fileCount: 0, totalFiles: 1_100_000,
      verifiedSize: 400 * GiB, verifiedFiles: 180_000,
    };
    const [moving] = await db.insert(backupJobs).values(base).returning({ id: backupJobs.id });
    const [filesOnly] = await db.insert(backupJobs).values(base).returning({ id: backupJobs.id });
    const [frozen] = await db.insert(backupJobs).values(base).returning({ id: backupJobs.id });
    return { moving: moving!.id, filesOnly: filesOnly!.id, frozen: frozen!.id };
  });

  const report = (jobId: string, verifiedBytes: number, verifiedFiles: number) =>
    withSystemDbAccessContext(() => applyBackupProgress({
      agentId,
      commandId: jobId,
      progress: {
        phase: 'uploading', current: 0, total: 2400 * GiB, filesDone: 0, filesTotal: 1_100_000,
        verifiedBytes, verifiedFiles,
      },
    }));
  expect(await report(ids.moving, 401 * GiB, 180_400)).toEqual({ applied: true });
  // Many small files: the count moves even when the byte total barely does.
  // Either counter alone is progress.
  expect(await report(ids.filesOnly, 400 * GiB, 180_050)).toEqual({ applied: true });
  // The keepalive re-sends unchanged counters: liveness, not progress.
  expect(await report(ids.frozen, 400 * GiB, 180_000)).toEqual({ applied: true });

  await withSystemDbAccessContext(() => reapStaleBackupJobs());

  await withSystemDbAccessContext(async () => {
    const [movingRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.moving));
    expect(movingRow!.status).toBe('running');
    expect(movingRow!.verifiedSize).toBe(401 * GiB);
    expect(movingRow!.verifiedFiles).toBe(180_400);
    expect(movingRow!.lastProgressAt!.getTime()).toBeGreaterThan(Date.now() - 5 * 60 * 1000);

    const [filesOnlyRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.filesOnly));
    expect(filesOnlyRow!.status).toBe('running');

    const [frozenRow] = await db.select().from(backupJobs).where(eq(backupJobs.id, ids.frozen));
    expect(frozenRow!.status).toBe('failed');
    expect(frozenRow!.errorLog ?? '').toContain('no data transferred or verified');
  });
});

// #11766: after a server-side outage the first reaper cycle used to fail every
// running job, because keepalives the agents kept sending could not be written.
// Real Postgres proves the read-only probe's SQL runs as the app role, that a
// read-only transaction reaps nothing, and that the cycle after recovery waits
// a full stall window before judging silence.
runDb('a read-only database reaps nothing, and the first cycle after it does not fail a silent job', async () => {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outageStart = new Date(Date.now() - 344 * 60 * 1000);

  const jobId = await withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Outage Partner ${unique}`, slug: `outage-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Outage Org ${unique}`, slug: `outage-org-${unique}`, type: 'customer', status: 'active' })
      .returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Outage Site ${unique}` }).returning({ id: sites.id });
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org!.id,
        siteId: site!.id,
        agentId: `outage-agent-${unique}`,
        hostname: `outage-host-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning({ id: devices.id });
    const [config] = await db
      .insert(backupConfigs)
      .values({ orgId: org!.id, name: `Outage Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
      .returning({ id: backupConfigs.id });
    const [job] = await db
      .insert(backupJobs)
      .values({
        orgId: org!.id,
        configId: config!.id,
        deviceId: device!.id,
        status: 'running',
        startedAt: new Date(outageStart.getTime() - 30 * 60 * 1000),
        lastProgressAt: outageStart,
        lastKeepaliveAt: outageStart,
      })
      .returning({ id: backupJobs.id });
    return job!.id;
  });

  const status = async () => withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupJobs).where(eq(backupJobs.id, jobId));
    return row!;
  });

  // During the outage: the reaper's transaction cannot write.
  const duringOutage = await withSystemDbAccessContext(async () => {
    await db.execute(sql`SET TRANSACTION READ ONLY`);
    return reapStaleBackupJobs();
  });
  expect(duringOutage).toBe(0);
  expect(signalRecordingWindowStart()).toBeNull();
  expect((await status()).status).toBe('running');

  // First cycle after recovery: the window opens now, so 344 minutes of
  // unrecordable silence do not count.
  await withSystemDbAccessContext(() => reapStaleBackupJobs());
  expect(signalRecordingWindowStart()).not.toBeNull();
  expect((await status()).status).toBe('running');

  // A full window of recording later with still no signal: the job is dead,
  // and the reason names the signal that was missing.
  resetSignalRecordingWindowForTests(Date.now() - 16 * 60 * 1000);
  await withSystemDbAccessContext(() => reapStaleBackupJobs());
  const reaped = await status();
  expect(reaped.status).toBe('failed');
  expect(reaped.errorLog ?? '').toContain(`no agent signal since ${outageStart.toISOString()}`);
});

/**
 * A TCP forwarder to the test Postgres that can be taken down (every proxied
 * connection dropped, new ones refused) and brought back on the same port:
 * the database becoming unreachable from the API process, and recovering.
 */
async function startOutageSwitch(target: { host: string; port: number }) {
  const sockets = new Set<net.Socket>();
  let server: net.Server | null = null;
  let port = 0;
  const up = () => new Promise<void>((resolve, reject) => {
    const next = net.createServer((client) => {
      const upstream = net.connect(target.port, target.host);
      sockets.add(client);
      sockets.add(upstream);
      client.pipe(upstream);
      upstream.pipe(client);
      const teardown = () => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      client.on('close', teardown);
      upstream.on('close', teardown);
      client.on('error', () => {});
      upstream.on('error', () => {});
    });
    next.once('error', reject);
    next.listen(port, '127.0.0.1', () => {
      port = (next.address() as net.AddressInfo).port;
      server = next;
      resolve();
    });
  });
  const down = async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    const closing = server;
    server = null;
    if (closing) await new Promise<void>((resolve) => closing.close(() => resolve()));
  };
  await up();
  return {
    urlFor(url: string): string {
      const parsed = new URL(url);
      parsed.hostname = '127.0.0.1';
      parsed.port = String(port);
      return parsed.toString();
    },
    up,
    down,
  };
}

// #11766 review: with the database unreachable, the reaper's system context
// (pool slot, BEGIN, RLS setup queries) fails before reapStaleBackupJobs runs,
// so the pass's own catch never closes the window. The cycle must. Drives the
// whole reaper cycle through a fresh db module whose pool reaches Postgres
// through a switch this test can turn off.
runDb('database unreachable: a cycle whose transaction setup fails closes the window, and the cycle after recovery spares a job silent since before the outage', async () => {
  const appUrl = process.env.DATABASE_URL_APP;
  expect(appUrl, 'DATABASE_URL_APP').toBeTruthy();
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // Silent for 20 minutes: past the 15-minute stall limit and the 10-minute
  // offline grace, so only the outage discount keeps it alive.
  const lastSignal = new Date(Date.now() - 20 * 60 * 1000);

  const jobId = await withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Unreach Partner ${unique}`, slug: `unreach-partner-${unique}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: `Unreach Org ${unique}`, slug: `unreach-org-${unique}`, type: 'customer', status: 'active' })
      .returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `Unreach Site ${unique}` }).returning({ id: sites.id });
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org!.id,
        siteId: site!.id,
        agentId: `unreach-agent-${unique}`,
        hostname: `unreach-host-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning({ id: devices.id });
    const [config] = await db
      .insert(backupConfigs)
      .values({ orgId: org!.id, name: `Unreach Config ${unique}`, type: 'file', provider: 'local', providerConfig: {} })
      .returning({ id: backupConfigs.id });
    const [job] = await db
      .insert(backupJobs)
      .values({
        orgId: org!.id,
        configId: config!.id,
        deviceId: device!.id,
        status: 'running',
        startedAt: new Date(lastSignal.getTime() - 30 * 60 * 1000),
        lastProgressAt: lastSignal,
        lastKeepaliveAt: lastSignal,
      })
      .returning({ id: backupJobs.id });
    return job!.id;
  });

  // Read through this file's own pool, which never goes through the switch.
  const status = async () => withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(backupJobs).where(eq(backupJobs.id, jobId));
    return row!;
  });

  const target = new URL(appUrl!);
  const outage = await startOutageSwitch({ host: target.hostname, port: Number(target.port || 5432) });
  const savedAppUrl = process.env.DATABASE_URL_APP;
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let fresh: typeof import('../../db') | null = null;
  try {
    vi.resetModules();
    process.env.DATABASE_URL_APP = outage.urlFor(appUrl!);
    fresh = await import('../../db');
    const reaper = await import('../../jobs/staleCommandReaper');
    const recording = await import('../../jobs/backupSignalRecording');
    // Recording since the epoch: without the outage handling nothing would
    // discount the 20 minutes of silence.
    recording.resetSignalRecordingWindowForTests(0);
    // The pool holds a live connection when the database drops away.
    await fresh.withSystemDbAccessContext(() => fresh!.db.execute(sql`select 1`));

    await outage.down();
    await expect(reaper.runStaleCommandReaperCycle()).rejects.toThrow('All reaper domains failed');
    // The backup domain failed before its pass ran (in the transaction setup).
    const backupFailure = errorSpy.mock.calls.find(([m]) => String(m).includes('Error reaping backupJobs'));
    expect(backupFailure, 'backupJobs domain error').toBeDefined();
    expect(recording.signalRecordingWindowStart()).toBeNull();
    expect((await status()).status).toBe('running');

    // First cycle after recovery: the window opens now.
    await outage.up();
    // postgres.js 4 keeps failing fast with the last connect error until its
    // reconnect backoff elapses; wait for the pool to reach Postgres again.
    await vi.waitFor(() => fresh!.withSystemDbAccessContext(() => fresh!.db.execute(sql`select 1`)), { timeout: 30_000, interval: 250 });
    const recovered = await reaper.runStaleCommandReaperCycle();
    expect(recovered.backupJobs).toBeGreaterThanOrEqual(0);
    expect(recording.signalRecordingWindowStart()).not.toBeNull();
    expect((await status()).status).toBe('running');

    // Control: once a full stall window has been recorded, the same cycle path
    // does fail the job, so the spare above was the outage discount at work.
    recording.resetSignalRecordingWindowForTests(Date.now() - 16 * 60 * 1000);
    await reaper.runStaleCommandReaperCycle();
    expect((await status()).status).toBe('failed');
  } finally {
    errorSpy.mockRestore();
    vi.restoreAllMocks();
    if (fresh) await Promise.race([fresh.closeDb(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    await outage.down();
    process.env.DATABASE_URL_APP = savedAppUrl;
    vi.resetModules();
  }
}, 60_000);

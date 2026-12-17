/**
 * #13656 W4f — N API containers booting together must leave the database as
 * one boot would, and no boot may fail because another process got there first.
 * Real Postgres; every pair of runs below is truly concurrent (two pooled
 * connections, started in the same tick).
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { auditBaselines, auditLogs, c2cConnections, scripts, users } from '../../db/schema';
import {
  SYSTEM_LIBRARY_SCRIPTS,
  ensureSystemLibraryScripts,
  ensureSystemLibraryScriptsAtBoot,
} from '../../services/systemScriptLibrary';
import { seedDefaultAuditBaselines, seedDefaultAuditBaselinesAtBoot } from '../../services/auditBaselineService';
import { bootstrapPlatformAdmins } from '../../services/platformAdminBootstrap';
import { backfillC2cConnectionSecrets, backfillC2cConnectionSecretsAtBoot } from '../../services/c2cSecrets';
import { seedBuiltInPlaybooks } from '../../services/builtInPlaybooks';
import { withBootAdvisoryLock } from '../../db/bootAdvisoryLock';
import { runLegacyAlertingRetirementAtBoot } from '../../services/monitors/conversion/retirementSweep';
import { createOrganization, createPartner, createUser } from './db-utils';

const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

describe('boot seeds with two concurrent boots', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('two concurrent ensureSystemLibraryScripts runs insert each script once', async () => {
    await system(() => db.delete(scripts).where(eq(scripts.isSystem, true)));

    const outcomes = await Promise.all([ensureSystemLibraryScriptsAtBoot(), ensureSystemLibraryScriptsAtBoot()]);
    expect(outcomes.some((o) => o.ran)).toBe(true);

    const rows = await system(() =>
      db.select({ name: scripts.name }).from(scripts).where(eq(scripts.isSystem, true)),
    );
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
    expect(rows).toHaveLength(SYSTEM_LIBRARY_SCRIPTS.length);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
  }, 60_000);

  it('two concurrent seedDefaultAuditBaselines runs create each baseline once and neither throws', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });

    const results = await Promise.allSettled([
      seedDefaultAuditBaselinesAtBoot(),
      seedDefaultAuditBaselinesAtBoot(),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);

    const rows = await system(() =>
      db.select({ osType: auditBaselines.osType, profile: auditBaselines.profile })
        .from(auditBaselines).where(eq(auditBaselines.orgId, org.id)),
    );
    const keys = rows.map((r) => `${r.osType}:${r.profile}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeGreaterThan(0);
  }, 60_000);

  it('two concurrent bootstrapPlatformAdmins runs promote the account once and write one audit row', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, orgId: undefined } as never);
    await system(() => db.update(users).set({ isPlatformAdmin: false, status: 'active', emailVerifiedAt: new Date() }).where(eq(users.id, user.id)));
    vi.stubEnv('BREEZE_PLATFORM_ADMINS', user.email);
    try {
      const results = await Promise.allSettled([bootstrapPlatformAdmins(), bootstrapPlatformAdmins()]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    } finally {
      vi.unstubAllEnvs();
    }
    const audit = await system(() =>
      db.select({ id: auditLogs.id }).from(auditLogs)
        .where(and(eq(auditLogs.action, 'platform_admin.bootstrap_promote'), eq(auditLogs.resourceId, user.id))),
    );
    expect(audit).toHaveLength(1);
  }, 60_000);

  it('two concurrent seedBuiltInPlaybooks runs neither throw nor duplicate', async () => {
    const results = await Promise.allSettled([
      system(() => seedBuiltInPlaybooks()),
      system(() => seedBuiltInPlaybooks()),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const dup = await system(() =>
      db.execute(sql`select lower(name) from playbook_definitions where org_id is null group by lower(name) having count(*) > 1`),
    );
    expect(dup.length).toBe(0);
  }, 60_000);

  it('two concurrent C2C backfills encrypt each connection once between them', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const [row] = await system(() =>
        db.insert(c2cConnections).values({
          orgId: org.id, provider: 'microsoft_365', displayName: `c${i}`, clientSecret: `plain-${i}`,
        } as never).returning({ id: c2cConnections.id }),
      );
      ids.push(row!.id);
    }

    const results = await Promise.all([backfillC2cConnectionSecretsAtBoot(), backfillC2cConnectionSecretsAtBoot()]);
    const updated = results.reduce((n, r) => n + (r.ran ? r.value.updated : 0), 0);
    expect(updated).toBe(ids.length);
    const rows = await system(() =>
      db.select({ s: c2cConnections.clientSecret }).from(c2cConnections).where(eq(c2cConnections.orgId, org.id)),
    );
    expect(rows.every((r) => String(r.s).startsWith('enc:'))).toBe(true);
  }, 60_000);

  describe('one process does what main did', () => {
    const scriptState = () => system(() =>
      db.select({
        name: scripts.name, description: scripts.description, category: scripts.category, osTypes: scripts.osTypes,
        language: scripts.language, content: scripts.content, parameters: scripts.parameters,
        timeoutSeconds: scripts.timeoutSeconds, runAs: scripts.runAs, version: scripts.version, origin: scripts.origin,
      }).from(scripts).where(eq(scripts.isSystem, true)).orderBy(scripts.name),
    );

    it('the boot entry point leaves the same scripts and result as ensureSystemLibraryScripts itself', async () => {
      await system(() => db.delete(scripts).where(eq(scripts.isSystem, true)));
      const direct = await system(() => ensureSystemLibraryScripts());
      const directState = await scriptState();
      await system(() => db.delete(scripts).where(eq(scripts.isSystem, true)));
      const boot = await ensureSystemLibraryScriptsAtBoot();
      expect(boot).toEqual({ ran: true, value: direct, locked: true });
      expect(await scriptState()).toEqual(directState);
      // A second boot finds nothing to do, exactly as before.
      expect(await ensureSystemLibraryScriptsAtBoot()).toMatchObject({
        ran: true, value: { created: 0, updated: 0, skipped: 0 },
      });
    }, 60_000);

    it('the audit baseline entry point returns main\'s result', async () => {
      const partner = await createPartner();
      await createOrganization({ partnerId: partner.id });
      const boot = await seedDefaultAuditBaselinesAtBoot();
      expect(boot).toMatchObject({ ran: true, locked: true });
      expect(await system(() => seedDefaultAuditBaselines())).toEqual({ created: 0 });
    }, 60_000);

    it('the C2C entry point returns main\'s result', async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      await system(() => db.insert(c2cConnections).values({
        orgId: org.id, provider: 'microsoft_365', displayName: 'one', clientSecret: 'plain',
      } as never));
      const boot = await backfillC2cConnectionSecretsAtBoot();
      expect(boot).toMatchObject({ ran: true, locked: true });
      expect(await system(() => backfillC2cConnectionSecrets())).toEqual({ scanned: 0, updated: 0 });
    }, 60_000);
  });

  describe('a process that does not get the lock skips and boot goes on', () => {
    const cases: Array<[string, () => Promise<{ ran: boolean }>]> = [
      ['system-script-library', () => ensureSystemLibraryScriptsAtBoot()],
      ['audit-baseline-templates', () => seedDefaultAuditBaselinesAtBoot()],
      ['c2c-secrets-backfill', () => backfillC2cConnectionSecretsAtBoot()],
      ['legacy-alerting-retirement', () => runLegacyAlertingRetirementAtBoot()],
    ];
    it.each(cases)('%s', async (lockName, boot) => {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let started!: () => void;
      const running = new Promise<void>((r) => { started = r; });
      const holder = withBootAdvisoryLock(lockName, async () => { started(); await held; });
      await running;
      expect(await boot()).toMatchObject({ ran: false, reason: 'held' });
      release();
      await holder;
      expect(await boot()).toMatchObject({ ran: true });
    }, 60_000);
  });

  it('a retirement sweep that lost the first pass runs on its retry once the holder is done', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const holder = withBootAdvisoryLock('legacy-alerting-retirement', async () => { started(); await held; });
    await running;
    const loser = runLegacyAlertingRetirementAtBoot({ retryDelaysMs: [200] });
    setTimeout(release, 50);
    await holder;
    expect(await loser).toMatchObject({ ran: true, value: { failed: 0, attempts: 1 } });
  }, 60_000);
});

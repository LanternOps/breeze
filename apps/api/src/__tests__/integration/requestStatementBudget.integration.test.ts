/**
 * The request statement budget against real Postgres.
 *
 * `db/accessContextGucs.test.ts` and `db/requestStatementTimeoutNesting.test.ts`
 * prove which prologue the app SENDS under the budget. This file proves what
 * Postgres DOES with it: `current_setting('statement_timeout')` inside each
 * kind of transaction a user-facing request can open, a real cancellation
 * surfacing as an error `isStatementTimeoutError` accepts, and that the limit
 * is transaction-local on the very backend that carried it (commit and
 * rollback alike). Then the user-visible outcomes through the real
 * middlewares: a self-managed route whose own context runs past the limit
 * answers 503 `DB_STATEMENT_TIMEOUT`, and a partner API write's own context
 * carries the limit.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  db,
  runOutsideDbContext,
  systemDbAccessContext,
  withArchivedOrgReadContext,
  withDbAccessContext,
  withDbTransaction,
  withSystemDbAccessContext,
  type Database,
  type DbAccessContext,
} from '../../db';
import { getRequestStatementBudgetMs, runWithRequestStatementBudget } from '../../db/requestStatementBudget';
import { isStatementTimeoutError } from '../../db/requestStatementTimeout';
import { authMiddleware, withAuthDbAccessContext } from '../../middleware/auth';
import { dbStatementTimeoutResponse } from '../../middleware/dbStatementTimeoutResponse';
import { partnerApiAuthMiddleware } from '../../middleware/partnerApiAuth';
import { inPartnerContext } from '../../routes/partnerApi/dbContext';
import { partnerServicePrincipals } from '../../db/schema';
import { issuePartnerServicePrincipalKey } from '../../services/partnerServicePrincipalKeys';
import {
  createPartner,
  createUser,
  ensurePartnerServicePrincipalOwner,
  setupTestEnvironment,
  userEpochs,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_APP));

const KNOB = 'DB_REQUEST_STATEMENT_TIMEOUT_MS';
const originalKnob = process.env[KNOB];

type SettingRow = { value: string; pid: number };

async function readSetting(): Promise<SettingRow> {
  const rows = (await db.execute(
    sql`select current_setting('statement_timeout') as value, pg_backend_pid() as pid`,
  )) as unknown as SettingRow[];
  return rows[0]!;
}

const ORG = randomUUID();
const PARTNER = randomUUID();
const orgContext = (): DbAccessContext => ({
  scope: 'organization',
  orgId: ORG,
  accessibleOrgIds: [ORG],
  accessiblePartnerIds: [],
  currentPartnerId: null,
  userId: null,
});
const partnerContext = (): DbAccessContext => ({
  scope: 'partner',
  orgId: null,
  accessibleOrgIds: [ORG],
  accessiblePartnerIds: [PARTNER],
  currentPartnerId: PARTNER,
  userId: null,
});
const BUDGET_MS = 2_000;
const marked = <T>(fn: () => Promise<T>) => runWithRequestStatementBudget(BUDGET_MS, fn);

/**
 * Opens unbounded system contexts until one lands on backend `pid`, and
 * returns that backend's `statement_timeout`. The pool hands connections out
 * in its own order, so sample until the same backend comes back.
 */
async function settingOnBackend(pid: number): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = await withSystemDbAccessContext(readSetting, 'requestStatementBudgetTest');
    if (row.pid === pid) return row.value;
  }
  throw new Error(`backend ${pid} was not handed out again in 200 transactions`);
}

describe('request statement budget (live database)', () => {
  afterEach(() => {
    if (originalKnob === undefined) delete process.env[KNOB];
    else process.env[KNOB] = originalKnob;
  });

  describe('current_setting(statement_timeout) inside each kind of transaction', () => {
    runDb('baseline: an unmarked transaction has no limit', async () => {
      expect((await withDbAccessContext(orgContext(), readSetting)).value).toBe('0');
    });

    runDb('a marked org-scope transaction opened through runOutsideDbContext (the withAuthDbAccessContext shape)', async () => {
      const value = await marked(() =>
        withDbAccessContext(partnerContext(), () =>
          runOutsideDbContext(() => withDbAccessContext(orgContext(), readSetting)),
        ),
      );
      expect(value.value).toBe('2s');
    });

    runDb('a marked partner-scope transaction opened through runOutsideDbContext', async () => {
      const value = await marked(() =>
        withSystemDbAccessContext(() =>
          runOutsideDbContext(() => withDbAccessContext(partnerContext(), readSetting)),
        ),
      );
      expect(value.value).toBe('2s');
    });

    runDb('a marked fresh system-scope transaction stays unlimited', async () => {
      expect((await marked(() => withSystemDbAccessContext(readSetting, 'requestStatementBudgetTest'))).value).toBe('0');
    });

    runDb('an explicit positive limit wins over the budget', async () => {
      const value = await marked(() => withDbAccessContext(orgContext(), readSetting, { statementTimeoutMs: 5_000 }));
      expect(value.value).toBe('5s');
    });

    runDb('an explicit 0 wins over the budget: unlimited', async () => {
      const value = await marked(() => withDbAccessContext(orgContext(), readSetting, { statementTimeoutMs: 0 }));
      expect(value.value).toBe('0');
    });

    runDb('options with only an isolation level still inherit the budget', async () => {
      const value = await marked(() =>
        withDbAccessContext(orgContext(), readSetting, { isolationLevel: 'repeatable read' }),
      );
      expect(value.value).toBe('2s');
    });

    runDb('joining a held context keeps that context\'s limit (here: none)', async () => {
      const value = await withDbAccessContext(orgContext(), () =>
        marked(() => withDbAccessContext(partnerContext(), readSetting)),
      );
      expect(value.value).toBe('0');
    });

    runDb('a savepoint (withDbTransaction) inside a marked transaction sees the same limit', async () => {
      const value = await marked(() => withDbAccessContext(orgContext(), () => withDbTransaction(readSetting)));
      expect(value.value).toBe('2s');
    });

    runDb('an archived-organization read opened inside a marked request carries it, and stays READ ONLY', async () => {
      const value = await marked(() =>
        withArchivedOrgReadContext([randomUUID()], async () => {
          const rows = (await db.execute(
            sql`select current_setting('statement_timeout') as value, current_setting('transaction_read_only') as read_only`,
          )) as unknown as Array<{ value: string; read_only: string }>;
          return rows[0]!;
        }),
      );
      expect(value).toEqual({ value: '2s', read_only: 'on' });
    });

    runDb('withAuthDbAccessContext inside a marked request carries it; outside one it does not', async () => {
      const env = await setupTestEnvironment();
      const auth = {
        scope: 'organization',
        orgId: env.organization.id,
        partnerId: env.partner.id,
        accessibleOrgIds: [env.organization.id],
        user: { id: env.user.id },
      } as unknown as Parameters<typeof withAuthDbAccessContext>[0];
      expect((await marked(() => withAuthDbAccessContext(auth, readSetting))).value).toBe('2s');
      expect((await withAuthDbAccessContext(auth, readSetting)).value).toBe('0');
    });
  });

  describe('cancellation and transaction-locality on the same backend', () => {
    runDb('a statement past a 1 s budget is cancelled with a statement-timeout error', async () => {
      let caught: unknown;
      try {
        await runWithRequestStatementBudget(1_000, () =>
          withDbAccessContext(orgContext(), async () => {
            await db.execute(sql`select pg_sleep(3)`);
          }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught, 'pg_sleep(3) under a 1 s budget must reject').toBeDefined();
      expect(isStatementTimeoutError(caught)).toBe(true);
    });

    runDb('after a limited transaction COMMITS, the same backend shows the baseline again', async () => {
      const baseline = (await withSystemDbAccessContext(readSetting, 'requestStatementBudgetTest')).value;
      const inside = await marked(() => withDbAccessContext(orgContext(), readSetting));
      expect(inside.value).toBe('2s');
      expect(await settingOnBackend(inside.pid)).toBe(baseline);
    });

    runDb('after a limited transaction ROLLS BACK, the same backend shows the baseline again', async () => {
      const baseline = (await withSystemDbAccessContext(readSetting, 'requestStatementBudgetTest')).value;
      let inside: SettingRow | undefined;
      await expect(
        marked(() =>
          withDbAccessContext(orgContext(), async () => {
            inside = await readSetting();
            throw new Error('roll back');
          }),
        ),
      ).rejects.toThrow('roll back');
      expect(inside?.value).toBe('2s');
      expect(await settingOnBackend(inside!.pid)).toBe(baseline);
    });

    runDb('after a statement-timeout cancellation, the same backend shows the baseline again', async () => {
      const baseline = (await withSystemDbAccessContext(readSetting, 'requestStatementBudgetTest')).value;
      let pid = -1;
      await expect(
        runWithRequestStatementBudget(1_000, () =>
          withDbAccessContext(orgContext(), async () => {
            pid = (await readSetting()).pid;
            await db.execute(sql`select pg_sleep(3)`);
          }),
        ),
      ).rejects.toSatisfy(isStatementTimeoutError);
      expect(await settingOnBackend(pid)).toBe(baseline);
    });
  });

  describe('user-visible outcomes through the real middlewares', () => {
    /** The global onError's statement-timeout mapping, as index.ts wires it. */
    function withOnError(app: Hono): Hono {
      app.onError((err, c) => {
        const timedOut = dbStatementTimeoutResponse(err, c);
        if (timedOut) return timedOut;
        if (err instanceof HTTPException) return err.getResponse();
        return c.json({ error: 'Internal Server Error', message: String(err) }, 500);
      });
      return app;
    }

    runDb('a self-managed route whose own context runs past a lowered limit answers 503 DB_STATEMENT_TIMEOUT', async () => {
      process.env[KNOB] = '1000';
      const env = await setupTestEnvironment();
      let ambientBudget: number | undefined;
      const app = withOnError(new Hono());
      app.use('*', authMiddleware);
      // A route in SELF_MANAGED_DB_CONTEXT_ROUTES: no request-long transaction,
      // the handler opens its own context.
      app.post('/api/v1/invoices/:id/pay-link', async (c) => {
        ambientBudget = getRequestStatementBudgetMs();
        await withAuthDbAccessContext(c.get('auth'), () => db.execute(sql`select pg_sleep(3)`));
        return c.json({ ok: true });
      });

      const res = await app.request(`/api/v1/invoices/${randomUUID()}/pay-link`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.token}` },
      });

      expect(ambientBudget).toBe(1000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'DB_STATEMENT_TIMEOUT' });
    }, 20_000);

    runDb('a partner API write\'s own context (inPartnerContext) carries the limit', async () => {
      process.env[KNOB] = '2000';
      const partner = await createPartner();
      const user = await createUser({ partnerId: partner.id });
      const rawKey = await issueKey(partner.id, user.id);
      const app = withOnError(new Hono());
      app.use('*', partnerApiAuthMiddleware);
      app.post('/probe', async (c) =>
        c.json(await inPartnerContext(c.get('partnerApiPrincipal'), async () => (await readSetting()).value)));

      const res = await app.request('/probe', { method: 'POST', headers: { 'X-API-Key': rawKey } });

      expect(res.status).toBe(200);
      expect(await res.json()).toBe('2s');
    }, 20_000);
  });
});

async function issueKey(partnerId: string, userId: string): Promise<string> {
  const testDb = getTestDb();
  const [principal] = await testDb.insert(partnerServicePrincipals).values({
    partnerId,
    name: `Statement budget integration ${randomUUID()}`,
    scopes: ['organizations:read'],
    createdBy: userId,
    updatedBy: userId,
  }).returning();
  if (!principal) throw new Error('service principal insert failed');
  await ensurePartnerServicePrincipalOwner(userId, partnerId);
  const issued = await issuePartnerServicePrincipalKey(testDb as unknown as Database, {
    partnerServicePrincipalId: principal.id,
    partnerId,
    name: 'Integration key',
    actorId: userId,
    actorSessionEpochs: await userEpochs(userId),
  });
  return issued.rawKey;
}

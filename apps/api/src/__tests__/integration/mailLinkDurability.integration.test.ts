/**
 * Links sent by mail (password reset, sign-up, invitations, portal access
 * requests) on real Postgres and Redis, through the public routes.
 *
 * For every kind of link:
 *   - it works when Redis lost everything between the mail and the click;
 *   - when the job that would have sent the mail is gone, the sweep finds the
 *     request and the mail still goes out;
 *   - a worker that dies while it mails is taken over, the first link ends, and
 *     no request leads to more than two mails;
 *   - two uses at the same moment: one of them works.
 *
 * Only the mail transport is replaced (it records every message). The queue is
 * the real one; its jobs are taken off it and run by the real processors, so a
 * test decides when, and whether, a job runs.
 *
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/mailLinkDurability.integration.test.ts
 */
import './setup';

const env = vi.hoisted(() => {
  process.env.PORTAL_STATE_BACKEND = 'redis';
  process.env.ENABLE_REGISTRATION = 'true';
  process.env.IS_HOSTED = 'true';
  process.env.APP_ENCRYPTION_KEY ||= 'integration-test-app-encryption-key-not-a-real-secret';
  process.env.MFA_ENCRYPTION_KEY ||= 'integration-test-mfa-encryption-key-not-a-real-secret';
  process.env.PUBLIC_PORTAL_URL = 'https://portal.example.test/portal';
  return {};
});

interface Mail { kind: string; to: string; [key: string]: unknown }
const outbox = vi.hoisted(() => ({
  mails: [] as Mail[],
  /** Replaces the transport for the next message(s). */
  transport: null as null | ((mail: Mail) => Promise<void>),
}));

vi.mock('../../services/email', async (importOriginal) => {
  const service = new Proxy({}, {
    get: (_target, kind) => (kind === 'then' ? undefined : async (params: Record<string, unknown>) => {
      const mail = { kind: String(kind), ...params } as Mail;
      if (outbox.transport) await outbox.transport(mail);
      outbox.mails.push(mail);
    }),
  });
  return { ...(await importOriginal<typeof import('../../services/email')>()), getEmailService: () => service };
});

/** Runs between the new generation of the account-locked notice and its link. */
const lockedNotice = vi.hoisted(() => ({ beforeLink: null as null | (() => Promise<unknown>) }));
vi.mock('../../services/passwordResetGrant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/passwordResetGrant')>();
  return {
    ...actual,
    issuePasswordResetGrant: async (...args: Parameters<typeof actual.issuePasswordResetGrant>) => {
      await lockedNotice.beforeLink?.();
      return actual.issuePasswordResetGrant(...args);
    },
  };
});

import { createHash, randomUUID } from 'node:crypto';
import { Queue, type Job } from 'bullmq';
import { eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../../config/validate';
import { db, runOutsideDbContext } from '../../db';
import { clientAiTenantMappings, customerEmailDomains, mailLinks, organizations, organizationUsers, partners, partnerUsers, portalAccessPolicies, portalUsers, refreshTokenFamilies, users } from '../../db/schema';
import { handleAuthEmailJob } from '../../jobs/authEmailWorker';
import { authMiddleware } from '../../middleware/auth';
import { authRoutes } from '../../routes/auth';
import { notifyAccountLocked } from '../../routes/auth/login';
import { registerOrgPortalUsersRoutes } from '../../routes/orgPortalUsers';
import { portalRoutes } from '../../routes/portal';
import { userRoutes } from '../../routes/users';
import { AUTH_EMAIL_QUEUE, type AuthEmailJob } from '../../services/authEmailQueue';
import { createAccessToken } from '../../services/jwt';
import { verifyPassword } from '../../services/password';
import { __testOnly as policyTestOnly } from '../../services/portalAccessPolicy';
import { openMailLinkPayload } from '../../services/mailLinks/payload';
import { adoptMailLink } from '../../services/mailLinks/store';
import { sweepMailLinks } from '../../services/mailLinks/sweep';
import { processPortalSelfRegistrationJob } from '../../services/portalSelfRegistration/worker';
import { getBullMQConnection } from '../../services/redis';
import { issueStaffInviteGrant } from '../../services/staffInviteGrant';
import {
  previousAccessRequest,
  previousPasswordReset,
  previousPortalLink,
  previousSignup,
  previousStaffInvite,
  type PreviousVersionEntry,
} from '../../testUtils/previousVersionLinks';
import { bootstrapAuthBinding, createOrganization, createPartner, createUser, setupTestEnvironment } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

void env;
const NEW_PASSWORD = 'Replacement-Passw0rd!';
const JSON_HEADERS = { 'content-type': 'application/json' };
const uniq = () => randomUUID().slice(0, 8);

const app = new Hono();
app.route('/auth', authRoutes);
app.route('/users', userRoutes);
app.route('/portal', portalRoutes);
const mspApp = new Hono();
mspApp.use('*', authMiddleware);
registerOrgPortalUsersRoutes(mspApp);
/** The same routes, in requests whose transaction cannot commit: a statement in it failed. */
const uncommittedApp = new Hono();
uncommittedApp.use('*', authMiddleware, async (_c, next) => {
  await next();
  await db.execute(sql`SELECT 1 / 0`).catch(() => undefined);
});
registerOrgPortalUsersRoutes(uncommittedApp);

const post = (path: string, body: unknown, headers: Record<string, string> = {}, target: Hono = app) =>
  target.request(path, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });

const mailQueues = [
  { name: AUTH_EMAIL_QUEUE, run: (job: Job) => handleAuthEmailJob(job.data as AuthEmailJob) },
  { name: 'portal-self-registration', run: (job: Job) => processPortalSelfRegistrationJob(job as never) },
].map((q) => ({ ...q, queue: new Queue(q.name, { connection: getBullMQConnection() }) }));

afterAll(async () => { for (const { queue } of mailQueues) await queue.close(); });

/** Take every job off the mail queues and run it once. Returns how many there were. */
async function runMailJobs(): Promise<number> {
  let ran = 0;
  for (const { queue, run } of mailQueues) {
    for (const job of await queue.getJobs(['waiting', 'delayed', 'prioritized'])) {
      await job.remove();
      ran += 1;
      await run(job).catch(() => undefined);
    }
  }
  return ran;
}

/** The pass of the timer, a while after everything that happened so far. */
async function laterPass(): Promise<number> {
  await getTestDb().execute(sql`
    UPDATE mail_links SET created_at = created_at - interval '4 minutes', mail_claimed_at = mail_claimed_at - interval '4 minutes',
      mail_not_before = mail_not_before - interval '4 minutes'`);
  return (await sweepMailLinks()).queued;
}

/**
 * Run `callers` while another transaction holds the rows of `lock`, and let go
 * once that many of them wait for a lock: they then really are in there together.
 * `meanwhile` runs in the holding transaction before it commits.
 */
async function behindLock<T>(lock: SQL, callers: Array<() => Promise<T>>, meanwhile?: (tx: { execute(query: SQL): PromiseLike<unknown> }) => Promise<unknown>): Promise<T[]> {
  let started!: Promise<T[]>;
  await getTestDb().transaction(async (tx) => {
    await tx.execute(lock);
    started = Promise.all(callers.map((call) => call()));
    started.catch(() => undefined);
    await vi.waitFor(async () => {
      const waiting = await getTestDb().execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(waiting).toHaveLength(callers.length);
    }, { timeout: 10_000, interval: 50 });
    await meanwhile?.(tx);
  });
  return started;
}

/** Redis comes back with nothing in it. */
const loseRedis = () => getTestRedis().flushdb();

function tokenIn(mail: Mail): string {
  const url = String(mail.resetUrl ?? mail.verificationUrl ?? mail.inviteUrl ?? mail.verifyUrl);
  const token = /[?#&]token=([^&]+)/.exec(url)?.[1];
  if (!token) throw new Error(`no token in the ${mail.kind} mail`);
  return decodeURIComponent(token);
}
const mailsTo = (to: string) => outbox.mails.filter((m) => m.to === to);
function onlyMail(to: string): Mail {
  const mails = mailsTo(to);
  expect(mails.map((m) => m.kind)).toHaveLength(1);
  return mails[0]!;
}

// ---------------------------------------------------------------------------
// One entry per link: how it is asked for and how it is finished.
// ---------------------------------------------------------------------------

interface LinkFlow {
  name: string;
  /** The same link as the previous version left it in Redis, from what the new one stored. */
  previous(token: string, stored: { claims: never; mail: never }): PreviousVersionEntry[];
  /** The mail is made by a job, not by the request. */
  byJob: boolean;
  /** Ask for the link. Resolves with the address the mail goes to and how to finish. */
  request(): Promise<{ to: string; finish(token: string): Promise<Response>; done(): Promise<boolean> }>;
}

async function staffActor() {
  const actor = await setupTestEnvironment({
    scope: 'partner',
    userOptions: { mfaEnabled: true },
    rolePermissions: [{ resource: 'users', action: 'invite' }, { resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }],
  });
  const token = await createAccessToken({
    sub: actor.user.id, email: actor.user.email, roleId: actor.role.id, orgId: null,
    partnerId: actor.partner.id, scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { ...actor, auth: { Authorization: `Bearer ${token}` } };
}

const userByEmail = async (email: string) =>
  (await getTestDb().select().from(users).where(eq(users.email, email)))[0];
const portalUserByEmail = async (email: string) =>
  (await getTestDb().select().from(portalUsers).where(eq(portalUsers.email, email)))[0];

const flows: LinkFlow[] = [
  {
    name: 'password reset',
    previous: (token, { claims }) => previousPasswordReset(token, claims),
    byJob: true,
    async request() {
      const partner = await createPartner();
      const to = `reset-${uniq()}@example.com`;
      await createUser({ partnerId: partner.id, email: to, password: 'Original-Passw0rd!', status: 'active', withMembership: true });
      expect((await post('/auth/forgot-password', { email: to })).status).toBe(200);
      return {
        to,
        finish: async (token) => post('/auth/reset-password', { token, password: NEW_PASSWORD }),
        done: async () => verifyPassword((await userByEmail(to))!.passwordHash!, NEW_PASSWORD),
      };
    },
  },
  {
    name: 'sign-up',
    previous: (token, { mail }) => previousSignup(token, mail),
    byJob: true,
    async request() {
      const to = `signup-${uniq()}@example.com`;
      const companyName = `Signup ${uniq()}`;
      const res = await post('/auth/register-partner', { companyName, email: to, password: NEW_PASSWORD, name: 'New Admin', acceptTerms: true });
      expect(res.status, await res.clone().text()).toBe(200);
      return {
        to,
        finish: async (token) => post('/auth/verify-email', { token, password: NEW_PASSWORD }, { cookie: (await bootstrapAuthBinding()).cookie }),
        done: async () => (await getTestDb().select().from(partners).where(eq(partners.name, companyName))).length === 1,
      };
    },
  },
  {
    name: 'staff invitation',
    previous: (token, { claims }) => previousStaffInvite(token, (claims as { userId: string }).userId),
    byJob: false,
    async request() {
      const actor = await staffActor();
      const to = `staff-${uniq()}@example.com`;
      const res = await post('/users/invite', { email: to, name: 'Invited Tech', roleId: actor.role.id, orgAccess: 'none' }, actor.auth);
      expect(res.status, await res.clone().text()).toBe(201);
      return {
        to,
        finish: async (token) => post('/auth/accept-invite', { token, password: NEW_PASSWORD }, { cookie: (await bootstrapAuthBinding()).cookie }),
        done: async () => (await userByEmail(to))?.status === 'active',
      };
    },
  },
  {
    name: 'portal invitation',
    previous: (token, { claims }) => previousPortalLink('invite', token, claims),
    byJob: false,
    async request() {
      const actor = await staffActor();
      const to = `portal-${uniq()}@example.com`;
      const res = await post(`/organizations/${actor.organization.id}/portal-users/invite`, { email: to }, actor.auth, mspApp);
      expect(res.status, await res.clone().text()).toBe(200);
      return {
        to,
        finish: async (token) => post('/portal/auth/accept-invite', { token, password: NEW_PASSWORD }),
        done: async () => (await portalUserByEmail(to))?.status === 'active',
      };
    },
  },
  {
    name: 'portal access request',
    previous: (token, { claims }) => previousAccessRequest(token, claims),
    byJob: true,
    async request() {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const domain = `selfreg-${uniq()}.example.com`;
      const at = new Date(Date.now() - 60_000);
      await getTestDb().insert(portalAccessPolicies).values({ orgId: org.id, selfRegistrationMode: 'instant' });
      await getTestDb().insert(customerEmailDomains).values({
        partnerId: partner.id, orgId: org.id, domain, isActive: true, verificationToken: `tok-${randomUUID()}`,
        verifiedAt: at, verifiedMethod: 'dns_txt', verifiedEvidence: { via: 'dns_txt', recordName: `_breeze-verify.${domain}` },
        lastCheckedAt: at, lastPassedAt: at, lastCheckStatus: 'pass',
      });
      const to = `pat@${domain}`;
      expect((await post('/portal/auth/self-register', { email: to, name: 'Pat Person' })).status).toBe(200);
      return {
        to,
        finish: async (token) => post('/portal/auth/self-register/verify', { token }),
        done: async () => (await portalUserByEmail(to))?.status === 'invited',
      };
    },
  },
  {
    name: 'portal password reset',
    previous: (token, { claims }) => previousPortalLink('reset', token, claims),
    byJob: true,
    async request() {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const to = `portal-reset-${uniq()}@example.com`;
      await getTestDb().insert(portalUsers).values({
        orgId: org.id, email: to, name: 'Portal Person', passwordHash: 'not-a-usable-hash', authMethod: 'password', status: 'active', browserAccess: 'granted',
      });
      expect((await post('/portal/auth/forgot-password', { email: to })).status).toBe(200);
      return {
        to,
        finish: async (token) => post('/portal/auth/reset-password', { token, password: NEW_PASSWORD }),
        done: async () => verifyPassword((await portalUserByEmail(to))!.passwordHash!, NEW_PASSWORD),
      };
    },
  },
];

/** The mails some routes send from the request itself leave just after the answer. */
async function mailSettled(to: string): Promise<void> {
  await runMailJobs();
  await vi.waitFor(() => expect(mailsTo(to)).not.toHaveLength(0), { timeout: 3000 });
}

beforeAll(() => { validateConfig(); });

beforeEach(async () => {
  policyTestOnly.setCapabilities({ entra: true, google: false, selfRegistration: true });
  outbox.mails.length = 0;
  outbox.transport = null;
  lockedNotice.beforeLink = null;
  // The sign-up copies the system role, which the database reset removes.
  await getTestDb().execute(sql`
    INSERT INTO roles (partner_id, scope, name, description, is_system, force_mfa)
    VALUES (NULL, 'partner', 'Partner Admin', 'System partner admin', true, false)
  `);
});

describe.each(flows)('$name', (flow) => {
  it('the link in the mail works after Redis lost everything', async () => {
    const link = await flow.request();
    await mailSettled(link.to);
    const token = tokenIn(onlyMail(link.to));
    await loseRedis();

    const res = await link.finish(token);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await link.done()).toBe(true);
  });

  it('of two uses at the same moment one works, and the link is spent', async () => {
    const link = await flow.request();
    await mailSettled(link.to);
    const token = tokenIn(onlyMail(link.to));

    const answers = await behindLock(sql`SELECT id FROM mail_links FOR UPDATE`, [() => link.finish(token), () => link.finish(token)]);
    const worked = [];
    for (const res of answers) {
      if (res.status !== 200) continue;
      // The second click on a sign-up link is sent to the sign-in page.
      if ((await res.clone().json()).status !== 'sign_in') worked.push(res);
    }
    expect(worked).toHaveLength(1);
    expect(await link.done()).toBe(true);
    expect((await link.finish(token)).status).toBe(400);
    const [row] = await getTestDb().select().from(mailLinks);
    expect(row).toMatchObject({ payload: null, mailState: 'sent' });
    expect(row!.usedAt).not.toBeNull();
  });
});

describe.each(flows)('$name, mailed by the previous version', (flow) => {
  it('works, for one of two uses at the same moment', async () => {
    const link = await flow.request();
    await mailSettled(link.to);
    const [row] = await getTestDb().select().from(mailLinks);
    const token = `previous-${randomUUID()}`;
    for (const { key, value, ttlSeconds } of flow.previous(token, openMailLinkPayload(row!.purpose, row!.id, row!.payload) as never)) {
      await getTestRedis().setex(key, ttlSeconds, value);
    }
    await getTestDb().delete(mailLinks);

    const answers = await Promise.all([link.finish(token), link.finish(token)]);
    const worked = [];
    for (const res of answers) if (res.status === 200 && (await res.clone().json()).status !== 'sign_in') worked.push(res);
    expect(worked, await answers[0]!.clone().text()).toHaveLength(1);
    expect(await link.done()).toBe(true);
    expect((await link.finish(token)).status).toBe(400);
  });
});

describe('a portal invitation whose mail failed', () => {
  it('is reported as not sent, tried again by the timer with a new link, and not a third time', async () => {
    const actor = await staffActor();
    const to = `retry-${uniq()}@example.com`;
    const attempts: Mail[] = [];
    outbox.transport = async (mail) => { attempts.push(mail); throw new Error('socket hang up'); };
    const res = await post(`/organizations/${actor.organization.id}/portal-users/invite`, { email: to, message: 'Welcome aboard' }, actor.auth, mspApp);
    expect(res.status).toBe(200);
    expect((await res.json()).emailSent).toBe(false);

    outbox.transport = null;
    expect(await laterPass()).toBe(1);
    await runMailJobs();
    const mail = onlyMail(to);
    // Everything the first mail said, except the link, which may or may not have arrived.
    expect({ ...mail, inviteUrl: null }).toEqual({ ...attempts[0], inviteUrl: null });
    expect((await post('/portal/auth/accept-invite', { token: tokenIn(attempts[0]!), password: NEW_PASSWORD })).status).toBe(400);
    expect((await post('/portal/auth/accept-invite', { token: tokenIn(mail), password: NEW_PASSWORD })).status).toBe(200);
    expect(await laterPass()).toBe(0);
  });

  it('is not tried again when staff disabled the login meanwhile', async () => {
    const actor = await staffActor();
    const to = `disabled-${uniq()}@example.com`;
    outbox.transport = async () => { throw new Error('socket hang up'); };
    await post(`/organizations/${actor.organization.id}/portal-users/invite`, { email: to }, actor.auth, mspApp);
    outbox.transport = null;
    await getTestDb().update(portalUsers).set({ status: 'disabled', disabledBy: 'msp', authEpoch: sql`auth_epoch + 1` }).where(eq(portalUsers.email, to));
    expect(await laterPass()).toBe(1);
    await runMailJobs();
    expect(mailsTo(to)).toEqual([]);
  });
});

describe('a portal invitation whose mail failed while the organization is not active', () => {
  /** The mail may have arrived, and then the organization is suspended. */
  async function suspended() {
    const actor = await staffActor();
    const to = `suspended-${uniq()}@example.com`;
    const attempts: Mail[] = [];
    outbox.transport = async (mail) => { attempts.push(mail); throw new Error('socket hang up'); };
    await post(`/organizations/${actor.organization.id}/portal-users/invite`, { email: to }, actor.auth, mspApp);
    outbox.transport = null;
    const setStatus = (status: 'active' | 'suspended') =>
      getTestDb().update(organizations).set({ status }).where(eq(organizations.id, actor.organization.id));
    const accept = async (token: string) => (await post('/portal/auth/accept-invite', { token, password: NEW_PASSWORD })).status;
    const row = async () => (await getTestDb().select().from(mailLinks))[0]!;
    await setStatus('suspended');
    return { to, first: tokenIn(attempts[0]!), setStatus, accept, row };
  }

  it('waits: the link that may have arrived works once the organization is active again', async () => {
    const { to, first, setStatus, accept, row } = await suspended();
    expect(await laterPass()).toBe(1);
    await runMailJobs();
    expect(mailsTo(to)).toEqual([]);
    expect(await row()).toMatchObject({ mailState: 'waiting', mailSends: 1, endedAt: null });
    // Not asked again in every pass.
    expect(await laterPass()).toBe(0);

    // Its mail is given up after a day; the link itself keeps its seven days.
    await getTestDb().update(mailLinks).set({ mailUntil: sql`now()` });
    await sweepMailLinks();
    expect((await row()).mailState).toBe('failed');
    await setStatus('active');
    expect(await accept(first)).toBe(200);
  });

  it('is mailed once the organization is active again', async () => {
    const { to, first, setStatus, accept } = await suspended();
    await laterPass();
    await runMailJobs();
    await setStatus('active');
    for (let i = 0; i < 4; i += 1) await laterPass();
    await runMailJobs();
    expect(await accept(first)).toBe(400);
    expect(await accept(tokenIn(onlyMail(to)))).toBe(200);
  });
});

describe('a portal invitation sent again', () => {
  async function invited() {
    const actor = await staffActor();
    const to = `resend-${uniq()}@example.com`;
    const users = `/organizations/${actor.organization.id}/portal-users`;
    await post(`${users}/invite`, { email: to }, actor.auth, mspApp);
    const login = (await portalUserByEmail(to))!;
    outbox.mails.length = 0;
    await getTestDb().delete(mailLinks);
    const resend = async (target = mspApp) => post(`${users}/${login.id}/resend-invite`, {}, actor.auth, target);
    const accept = async (token: string) => (await post('/portal/auth/accept-invite', { token, password: NEW_PASSWORD })).status;
    return { to, login, resend, accept };
  }

  it('works when the process died during the send, and the timer sends it again', async () => {
    const died = await invited();
    const left: Mail[] = [];
    let wake: () => void = () => undefined;
    // The mail leaves, and nobody comes back from the send.
    outbox.transport = (mail) => { left.push(mail); return new Promise<void>((_resolve, reject) => { wake = () => reject(new Error('connection lost')); }); };
    const answer = died.resend();
    await vi.waitFor(() => expect(left).toHaveLength(1), { timeout: 5000 });
    outbox.transport = null;
    try {
      expect(await getTestDb().select().from(mailLinks)).toMatchObject([{ mailState: 'sending', mailSends: 1 }]);
      expect(await laterPass()).toBe(1);
      await runMailJobs();
      const second = tokenIn(onlyMail(died.to));
      expect(await died.accept(tokenIn(left[0]!))).toBe(400);
      expect(await died.accept(second)).toBe(200);
    } finally {
      wake();
      await answer;
    }
  });

  it('works when the request that sent it does not commit', async () => {
    const { to, resend, accept } = await invited();
    expect((await resend(uncommittedApp)).status).toBe(500);
    expect(await accept(tokenIn(onlyMail(to)))).toBe(200);
  });

  it('is refused when the login changed at that moment', async () => {
    const { to, login, resend } = await invited();
    const [res] = await behindLock(sql`SELECT id FROM portal_users WHERE id = ${login.id} FOR UPDATE`, [() => resend()], (tx) =>
      tx.execute(sql`UPDATE portal_users SET status = 'disabled', disabled_by = 'msp', auth_epoch = auth_epoch + 1 WHERE id = ${login.id}`) as Promise<unknown>);
    expect(res!.status).toBe(409);
    expect(mailsTo(to)).toEqual([]);
    expect(await getTestDb().select().from(mailLinks)).toEqual([]);
  });
});

describe('a portal invitation whose mail could not be made', () => {
  /** One invitation through the route, with the given transport. */
  async function invite(transport: typeof outbox.transport) {
    const actor = await staffActor();
    const to = `unmade-${uniq()}@example.com`;
    outbox.transport = transport;
    const res = await post(`/organizations/${actor.organization.id}/portal-users/invite`, { email: to }, actor.auth, mspApp);
    outbox.transport = null;
    return { actor, to, res };
  }

  it('a statement that fails while the mail is sent does not undo the invitation', async () => {
    const { to, res } = await invite(async () => { await db.execute(sql`SELECT 1 / 0`); });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).emailSent).toBe(false);
    expect((await portalUserByEmail(to))?.status).toBe('invited');
    expect(await laterPass()).toBe(1);
    await runMailJobs();
    onlyMail(to);
  });

  it('is offered again with what the organization allows at that moment', async () => {
    const { actor, to } = await invite(async () => { throw new Error('socket hang up'); });
    const orgId = actor.organization.id;
    await getTestDb().insert(clientAiTenantMappings).values({ orgId, entraTenantId: randomUUID(), provenAt: new Date(), provenVia: 'proof_run',
      provenEvidence: { via: 'proof_run', adminOid: randomUUID(), runId: randomUUID() } });
    await getTestDb().insert(portalAccessPolicies).values({ orgId, entraEnabled: true, passwordMode: 'sso_only' });
    await laterPass();
    await runMailJobs();
    expect(onlyMail(to)).toMatchObject({ kind: 'sendPortalInvite', passwordAllowed: false });
  });
});

/** Write a link as the previous version does. */
async function store(entries: PreviousVersionEntry[]): Promise<void> {
  for (const { key, value, ttlSeconds } of entries) await getTestRedis().setex(key, ttlSeconds, value);
}

describe('a link that the previous version replaced, during a deploy or after a rollback', () => {
  /** The same link again, as if it had been written `seconds` ago. */
  const aged = (entries: PreviousVersionEntry[], seconds: number) =>
    entries.map((entry) => ({ ...entry, ttlSeconds: entry.ttlSeconds - seconds }));

  it('ends: staff invitation', async () => {
    const link = await flows.find((f) => f.name === 'staff invitation')!.request();
    const token = tokenIn(onlyMail(link.to));
    const newer = `previous-${randomUUID()}`;
    await store(previousStaffInvite(newer, (await userByEmail(link.to))!.id));

    expect((await post('/auth/invite/preview', { token })).status).toBe(404);
    expect((await link.finish(token)).status).toBe(400);
    expect(await link.done()).toBe(false);
    expect((await link.finish(newer)).status).toBe(200);
  });

  it('ends: sign-up', async () => {
    const link = await flows.find((f) => f.name === 'sign-up')!.request();
    await runMailJobs();
    const token = tokenIn(onlyMail(link.to));
    const [row] = await getTestDb().select().from(mailLinks);
    const { mail } = openMailLinkPayload(row!.purpose, row!.id, row!.payload)!;
    const newer = `previous-${randomUUID()}`;
    await store(previousSignup(newer, { ...mail, createdAt: Date.now() } as never));

    expect((await link.finish(token)).status).toBe(400);
    expect(await link.done()).toBe(false);
    expect((await link.finish(newer)).status).toBe(200);
  });

  it('control: an older one that Redis still holds does not end the newer link', async () => {
    const invite = await flows.find((f) => f.name === 'staff invitation')!.request();
    await store(aged(previousStaffInvite(`previous-${randomUUID()}`, (await userByEmail(invite.to))!.id), 600));
    expect((await invite.finish(tokenIn(onlyMail(invite.to)))).status).toBe(200);

    const signup = await flows.find((f) => f.name === 'sign-up')!.request();
    await runMailJobs();
    await store(aged(previousSignup(`previous-${randomUUID()}`, { email: signup.to, passwordHash: 'x' }), 600));
    expect((await signup.finish(tokenIn(onlyMail(signup.to)))).status).toBe(200);
  });
});

describe('a link of the previous version that was replaced while Redis was away', () => {

  it('does not come back with Redis: staff invitation', async () => {
    const actor = await staffActor();
    const to = `back-${uniq()}@example.com`;
    await post('/users/invite', { email: to, name: 'Invited Tech', roleId: actor.role.id, orgAccess: 'none' }, actor.auth);
    const userId = (await userByEmail(to))!.id;
    const accept = async (token: string) =>
      (await post('/auth/accept-invite', { token, password: NEW_PASSWORD }, { cookie: (await bootstrapAuthBinding()).cookie })).status;

    const token = `previous-${randomUUID()}`;
    await getTestDb().update(mailLinks).set({ createdAt: sql`now() - interval '2 minutes'` });
    // Ten minutes old: older than the invitation in the table, although Redis still has it.
    await store(previousStaffInvite(token, userId).map((entry) => ({ ...entry, ttlSeconds: entry.ttlSeconds - 600 })));
    expect(await accept(token)).toBe(400);

    // The previous version, still running beside this one, sent a newer one: that one counts.
    const newer = `previous-${randomUUID()}`;
    await store(previousStaffInvite(newer, userId));
    expect(await accept(newer)).toBe(200);
  });

  it('does not come back with Redis: sign-up', async () => {
    const email = `back-${uniq()}@example.com`;
    const signUp = (companyName: string) =>
      post('/auth/register-partner', { companyName, email, password: NEW_PASSWORD, name: 'New Admin', acceptTerms: true });
    await signUp('First Company');
    const [row] = await getTestDb().select().from(mailLinks);
    const { mail } = openMailLinkPayload(row!.purpose, row!.id, row!.payload)!;
    const token = `previous-${randomUUID()}`;
    const verify = async () => post('/auth/verify-email', { token, password: NEW_PASSWORD }, { cookie: (await bootstrapAuthBinding()).cookie });

    await store(previousSignup(token, { ...mail, createdAt: Number(mail.createdAt) - 60_000 } as never));
    expect((await verify()).status).toBe(400);
    expect(await getTestDb().select().from(partners).where(eq(partners.name, 'First Company'))).toEqual([]);
  });
});

describe('a job of the previous version that waited a long time', () => {
  const minutesAgo = (n: number) => Date.now() - n * 60_000;

  it('a sign-up keeps the hour it started with', async () => {
    const email = `waited-${uniq()}@example.com`;
    const token = `previous-${randomUUID()}`;
    const signup = { email, companyName: 'Waited', name: 'New Admin', passwordHash: 'x', acceptTerms: true, termsVersion: '1', hostedExpectation: true, createdAt: minutesAgo(50) };
    for (const { key, value, ttlSeconds } of previousSignup(token, signup as never)) await getTestRedis().setex(key, ttlSeconds, value);
    await handleAuthEmailJob({ kind: 'registration', tokenHash: createHash('sha256').update(token).digest('hex') }, minutesAgo(50));
    onlyMail(email);
    const [row] = await getTestDb().select().from(mailLinks);
    expect(Math.round((row!.expiresAt.getTime() - Date.now()) / 60_000)).toBe(10);
  });

  it('a reset asked for more than an hour ago is not mailed any more', async () => {
    const partner = await createPartner();
    const email = `waited-${uniq()}@example.com`;
    await createUser({ partnerId: partner.id, email, status: 'active', withMembership: true });
    await handleAuthEmailJob({ kind: 'password-reset', email }, minutesAgo(61));
    expect(mailsTo(email)).toEqual([]);
    await handleAuthEmailJob({ kind: 'password-reset', email }, minutesAgo(5));
    onlyMail(email);
  });

  it('a reset whose job runs again after its mail sends nothing more, and its link still works', async () => {
    const link = await flows.find((f) => f.name === 'password reset')!.request();
    await getTestDb().delete(mailLinks);
    const queuedAt = minutesAgo(20);
    await handleAuthEmailJob({ kind: 'password-reset', email: link.to }, queuedAt);
    // Past the pause between two mails to one address.
    await getTestDb().update(mailLinks).set({ mailClaimedAt: sql`now() - interval '6 minutes'` });
    await handleAuthEmailJob({ kind: 'password-reset', email: link.to }, queuedAt);
    expect((await link.finish(tokenIn(onlyMail(link.to)))).status).toBe(200);
  });
});

describe('a sign-up of the previous version whose move into the table was interrupted', () => {
  it('works with the link that the timer mails', async () => {
    const link = await flows.find((f) => f.name === 'sign-up')!.request();
    const [row] = await getTestDb().delete(mailLinks).returning();
    const { mail } = openMailLinkPayload(row!.purpose, row!.id, row!.payload)!;
    const token = `previous-${randomUUID()}`;
    const signup = { ...mail, createdAt: Date.now() - 180_000 };
    await store(previousSignup(token, signup as never).map((entry) => ({ ...entry, ttlSeconds: entry.ttlSeconds - 180 })));
    // The process died here: the row is stored, and Redis still holds what was moved.
    await adoptMailLink({ purpose: 'signup', address: link.to, mail: signup, requestedAt: new Date(signup.createdAt) });
    await handleAuthEmailJob({ kind: 'registration', tokenHash: createHash('sha256').update(token).digest('hex') });
    expect(mailsTo(link.to)).toEqual([]);
    expect((await sweepMailLinks()).queued).toBe(1);
    await runMailJobs();
    expect((await link.finish(tokenIn(onlyMail(link.to)))).status).toBe(200);
    expect(await link.done()).toBe(true);
  });
});

describe('a sign-up of the previous version whose job runs while a newer one is stored', () => {
  /** The job has read the old sign-up and waits to store it; `newer` happens first. */
  async function overtaken(newer: (first: { mail: Record<string, unknown>; to: string }, tx: { insert: ReturnType<typeof getTestDb>['insert'] }, row: typeof mailLinks.$inferSelect) => Promise<unknown>) {
    const link = await flows.find((f) => f.name === 'sign-up')!.request();
    // What the new version stores for this address; put aside until the job waits.
    const [row] = await getTestDb().delete(mailLinks).returning();
    const { mail } = openMailLinkPayload(row!.purpose, row!.id, row!.payload)!;
    const token = `previous-${randomUUID()}`;
    await store(previousSignup(token, { ...mail, companyName: 'Older', createdAt: Date.now() - 60_000 } as never));
    await behindLock(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mail-link:signup:${row!.addressDigest}`}, 0))`,
      [() => handleAuthEmailJob({ kind: 'registration', tokenHash: createHash('sha256').update(token).digest('hex') })],
      (tx) => newer({ mail, to: link.to }, tx as never, row!),
    );
    return link;
  }

  it('leaves the newer one of this version in place', async () => {
    let newerId = '';
    const link = await overtaken(async (_first, tx, row) => {
      newerId = row.id;
      await tx.insert(mailLinks).values({ ...row, createdAt: new Date() });
    });
    const rows = await getTestDb().select({ id: mailLinks.id, endedAt: mailLinks.endedAt }).from(mailLinks);
    expect(rows).toEqual([{ id: newerId, endedAt: null }]);
    expect(mailsTo(link.to)).toEqual([]);
  });

  it('leaves the newer one of the previous version in place, and its own link ends', async () => {
    const newer = `previous-${randomUUID()}`;
    const link = await overtaken(({ mail }) => store(previousSignup(newer, { ...mail, createdAt: Date.now() } as never)));
    for (const mail of mailsTo(link.to)) expect((await link.finish(tokenIn(mail))).status).toBe(400);
    expect((await link.finish(newer)).status).toBe(200);
    expect(await link.done()).toBe(true);
  });
});

describe('an account that is locked while its owner asks for a reset link', () => {
  it('has a working link in one of the mails that went out', async () => {
    const link = await flows.find((f) => f.name === 'password reset')!.request();
    const { id, email } = (await userByEmail(link.to))!;
    let mailing: Promise<unknown> = Promise.resolve();
    lockedNotice.beforeLink = async () => {
      let finished = false;
      // The worker is another process: not on the transaction of the notice.
      mailing = runOutsideDbContext(runMailJobs).finally(() => { finished = true; });
      await vi.waitFor(async () => {
        const waiting = await getTestDb().execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(finished || waiting.length > 0).toBe(true);
      }, { timeout: 10_000, interval: 50 });
    };
    const notice = new Hono().post('/', async (c) => { await notifyAccountLocked(c, { id, email }, 5); return c.json({}); });
    await notice.request('/', { method: 'POST' });
    await mailing;

    const mails = mailsTo(link.to);
    expect(mails.map((m) => m.kind)).toContain('sendAccountLocked');
    const answers = [];
    for (const mail of mails) answers.push((await link.finish(tokenIn(mail))).status);
    expect(answers.filter((status) => status === 200)).toHaveLength(1);
  });
});

describe('accepting an invitation', () => {
  it('that fails half-way leaves the link usable', async () => {
    const link = await flows.find((f) => f.name === 'staff invitation')!.request();
    const token = tokenIn(onlyMail(link.to));
    await getTestDb().execute(sql.raw(`
      CREATE OR REPLACE FUNCTION test_mail_link_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$;
      CREATE TRIGGER test_mail_link_break BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION test_mail_link_break()`));
    try {
      expect((await link.finish(token)).status).toBeGreaterThanOrEqual(500);
    } finally {
      await getTestDb().execute(sql.raw('DROP TRIGGER test_mail_link_break ON users; DROP FUNCTION test_mail_link_break()'));
    }
    expect((await link.finish(token)).status).toBe(200);
    expect(await link.done()).toBe(true);
  });

  it('twice at the same moment activates the account once and signs one person in', async () => {
    const link = await flows.find((f) => f.name === 'staff invitation')!.request();
    const token = tokenIn(onlyMail(link.to));
    const { id } = (await userByEmail(link.to))!;
    const answers = await behindLock(sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`, [() => link.finish(token), () => link.finish(token)]);
    expect(answers.map((res) => res.status === 200).sort()).toEqual([false, true]);
    expect((await userByEmail(link.to))!.authEpoch).toBe(2);
    expect(await getTestDb().select().from(refreshTokenFamilies).where(eq(refreshTokenFamilies.userId, id))).toHaveLength(1);
  });

  it('with a token that a second mail replaces at that moment changes nothing', async () => {
    const link = await flows.find((f) => f.name === 'staff invitation')!.request();
    const token = tokenIn(onlyMail(link.to));
    const { id } = (await userByEmail(link.to))!;
    const [res] = await behindLock(sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`, [() => link.finish(token)], (tx) =>
      tx.execute(sql`UPDATE mail_links SET token_hash = ${createHash('sha256').update('second mail').digest('hex')} WHERE user_id = ${id}`) as Promise<unknown>);
    expect(res!.status).toBe(409);
    expect(await userByEmail(link.to)).toMatchObject({ status: 'invited', passwordHash: null, authEpoch: 1 });
    expect((await getTestDb().select().from(mailLinks).where(eq(mailLinks.userId, id)))[0]).toMatchObject({ usedAt: null });
  });

  it('while somebody ends the link does not lock up, and changes nothing', async () => {
    const link = await flows.find((f) => f.name === 'staff invitation')!.request();
    const token = tokenIn(onlyMail(link.to));
    const { id } = (await userByEmail(link.to))!;
    // Account first, then its links: the order of a deletion and of a new invitation.
    const [res] = await behindLock(sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`, [() => link.finish(token)], (tx) =>
      tx.execute(sql`UPDATE mail_links SET ended_at = now(), payload = NULL WHERE user_id = ${id}`) as Promise<unknown>);
    expect(res!.status).toBeGreaterThanOrEqual(400);
    expect(res!.status).toBeLessThan(500);
    expect(await userByEmail(link.to)).toMatchObject({ status: 'invited', passwordHash: null, authEpoch: 1 });
  });
});

describe.each(flows.filter((f) => f.byJob))('$name, made by a job', (flow) => {
  it('goes out although the job was lost, once', async () => {
    const link = await flow.request();
    await loseRedis();
    expect(await runMailJobs()).toBe(0);
    expect(mailsTo(link.to)).toEqual([]);

    expect(await laterPass()).toBe(1);
    await runMailJobs();
    const token = tokenIn(onlyMail(link.to));
    expect(await laterPass()).toBe(0);
    await runMailJobs();
    onlyMail(link.to);

    expect((await link.finish(token)).status).toBe(200);
    expect(await link.done()).toBe(true);
  });

  it('a worker that died while it mailed is taken over: a new link, the first one ends, no third mail', async () => {
    const link = await flow.request();
    // The mail leaves, and the process that waits for the answer is gone.
    const left: Mail[] = [];
    outbox.transport = (mail) => { left.push(mail); return new Promise<void>(() => undefined); };
    for (const { queue, run } of mailQueues) {
      for (const job of await queue.getJobs(['waiting'])) void run(job).catch(() => undefined);
    }
    await vi.waitFor(() => expect(left).toHaveLength(1), { timeout: 5000 });

    // The queue hands the same job to another worker at once: too early.
    outbox.transport = null;
    await runMailJobs();
    expect(mailsTo(link.to)).toEqual([]);

    expect(await laterPass()).toBe(1);
    await runMailJobs();
    const second = tokenIn(onlyMail(link.to));
    expect(second).not.toBe(tokenIn(left[0]!));
    expect((await link.finish(tokenIn(left[0]!))).status).toBe(400);

    await laterPass();
    await runMailJobs();
    onlyMail(link.to);
    expect((await link.finish(second)).status).toBe(200);
    expect(await link.done()).toBe(true);
  });
});

describe('a staff invitation sent again', () => {
  async function invited() {
    const actor = await staffActor();
    const to = `resend-${uniq()}@example.com`;
    await post('/users/invite', { email: to, name: 'Invited Tech', roleId: actor.role.id, orgAccess: 'none' }, actor.auth);
    const userId = (await userByEmail(to))!.id;
    const resend = () => post('/users/resend-invite', { userId }, actor.auth);
    const accept = async (token: string) =>
      (await post('/auth/accept-invite', { token, password: NEW_PASSWORD }, { cookie: (await bootstrapAuthBinding()).cookie })).status;
    return { to, userId, resend, accept };
  }

  it('ends the first link', async () => {
    const { to, resend, accept } = await invited();
    expect(await (await resend()).json()).toMatchObject({ success: true, inviteEmailSent: true });
    const [first, second] = mailsTo(to).map(tokenIn);
    expect(await accept(first!)).toBe(400);
    expect(await accept(second!)).toBe(200);
  });

  /**
   * Resend, and stop the process between storing the new link and mailing it.
   * `wake` lets it go on, long after the timer took over: its send then fails.
   */
  async function stalledResend(resend: () => Promise<Response> | Response): Promise<() => Promise<unknown>> {
    let wake: null | (() => void) = null;
    outbox.transport = () => new Promise<void>((_resolve, reject) => { wake = () => reject(new Error('connection lost')); });
    const answer = resend();
    await vi.waitFor(async () => {
      // The transport may only be replaced once the route has called this one.
      expect(wake).not.toBeNull();
      expect((await getTestDb().select().from(mailLinks)).filter((l) => l.mailState === 'sending')).toHaveLength(1);
    }, { timeout: 5000 });
    outbox.transport = null;
    return async () => { wake!(); await answer; };
  }

  it('is mailed by the timer when the process died before the mail left', async () => {
    const { to, resend, accept } = await invited();
    const wake = await stalledResend(resend);

    expect(await laterPass()).toBe(1);
    await runMailJobs();
    const [first, second] = mailsTo(to);
    expect(second).toMatchObject({ kind: 'sendInvite', name: 'Invited Tech', inviterName: expect.any(String), expiresDays: 7 });
    // The first process was only slow. It cannot touch what replaced it.
    await wake();
    expect(await accept(tokenIn(first!))).toBe(400);
    expect(await accept(tokenIn(second!))).toBe(200);
  });

  it.each<[string, (userId: string) => Promise<unknown>]>([
    ['was disabled', (userId) => getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, userId))],
    ['has an active account', (userId) => getTestDb().update(users).set({ status: 'active' }).where(eq(users.id, userId))],
    ['was removed from the team', (userId) => getTestDb().delete(partnerUsers).where(eq(partnerUsers.userId, userId))],
  ])('is not mailed any more once the person %s', async (_what, change) => {
    const { to, userId, resend } = await invited();
    const wake = await stalledResend(resend);
    await change(userId);
    expect(await laterPass()).toBe(1);
    await runMailJobs();
    await wake();
    expect(mailsTo(to)).toHaveLength(1);
  });

  it('to one organization names it, and is not mailed any more once the person left it', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, name: 'Customer Ltd' });
    const invite = async () => {
      const email = `org-${uniq()}@example.com`;
      const user = await createUser({ partnerId: partner.id, orgId: org.id, email, status: 'invited', withMembership: true });
      await issueStaffInviteGrant(user.id, { scope: { scope: 'organization', orgId: org.id }, inviterName: 'Ada' });
      return { email, userId: user.id };
    };
    const [stays, left] = [await invite(), await invite()];
    await getTestDb().delete(organizationUsers).where(eq(organizationUsers.userId, left.userId));
    expect(await laterPass()).toBe(2);
    await runMailJobs();
    expect(onlyMail(stays.email)).toMatchObject({ kind: 'sendInvite', orgName: 'Customer Ltd', inviterName: 'Ada' });
    expect(mailsTo(left.email)).toEqual([]);
  });

  it('a statement that fails while the mail is sent does not undo the new link', async () => {
    const { to, resend, accept } = await invited();
    outbox.transport = async () => { await db.execute(sql`SELECT 1 / 0`); };
    const res = await resend();
    outbox.transport = null;
    expect(res.status, await res.clone().text()).toBe(200);
    const { inviteUrl, inviteEmailSent } = await res.json();
    expect(inviteEmailSent).toBe(false);
    expect(await laterPass()).toBe(0);
    expect(await accept(tokenIn({ kind: '', to, inviteUrl }))).toBe(200);
  });

  it('without a mail hands the link over, which stays the only one', async () => {
    const { to, resend, accept } = await invited();
    outbox.transport = async () => { throw new Error('mail server away'); };
    const answer = await (await resend()).json();
    outbox.transport = null;
    expect(answer.inviteEmailSent).toBe(false);
    await laterPass();
    await runMailJobs();
    expect(mailsTo(to)).toHaveLength(1);
    expect(await accept(tokenIn({ kind: '', to, inviteUrl: answer.inviteUrl }))).toBe(200);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Portal registration W6, plan Task 3 (worker outcomes, D7). Eligibility, the
// link store, the email service and the audit writer are mocked at their
// boundaries; claims, retries and the limit of two mails are proved in
// __tests__/integration/mailLinks.integration.test.ts.

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  attach: vi.fn(),
  deliver: vi.fn(),
  request: vi.fn(),
  sendLink: vi.fn(),
  sendExisting: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('./eligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./eligibility')>()),
  resolveSelfRegistrationTarget: mocks.resolveTarget,
}));
vi.mock('../../routes/portal/capabilityTokens', () => ({
  portalSelfRegistrationClaims: (p: Record<string, unknown>) => ({ v: 2, purpose: 'self_register', ...p }),
}));
vi.mock('../../routes/portal/helpers', () => ({ buildPortalUrl: (p: string) => `https://portal.example.com/portal${p}` }));
vi.mock('../mailLinks', () => ({
  attachToken: mocks.attach,
  deliverMailLink: mocks.deliver,
  requestMailLink: mocks.request,
  isMailLinkJob: (data: { kind?: string }) => data.kind === 'mail-link',
  describeError: (err: unknown) => (err instanceof Error ? err.name : 'unknown'),
}));
vi.mock('../auditEvents', () => ({
  ANONYMOUS_ACTOR_ID: '00000000-0000-0000-0000-000000000000',
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
  writeAuditEventAsync: mocks.audit,
}));
vi.mock('../redis', () => ({ getBullMQConnection: () => ({}) }));
const capture = vi.hoisted(() => vi.fn());
vi.mock('../sentry', () => ({ captureException: capture }));
vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../../db', () => ({ db: {}, withSystemDbAccessContext: (fn: () => unknown) => fn() }));

import type { EmailService } from '../mailLinks/deliver';
import type { MailClaim } from '../mailLinks/store';
import {
  PORTAL_SELF_REGISTRATION_JOB_MAX_AGE_MS,
  buildSelfRegistrationVerifyUrl,
  portalSelfRegistrationMail,
  processPortalSelfRegistrationJob,
  sanitizedJobError,
} from './worker';

const ORG = '7c0a1f7e-1111-4222-8333-444455556666';
const PARTNER = '9d0a1f7e-1111-4222-8333-444455556666';
const ADDRESS = 'pat@contoso.example.com';
const NAME = 'Pat <script>Doe';
const base = { orgId: ORG, partnerId: PARTNER, orgName: 'Contoso', partnerName: 'Fabrikam IT', domain: 'contoso.example.com', mode: 'approval' as const };
const request = (over: Record<string, unknown> = {}) => ({ email: ' Pat@Contoso.Example.com ', name: NAME, host: null, ...over });
const claim = (mail = request()): MailClaim =>
  ({ id: 'r1', claim: 'c1', purpose: 'portal_self_register', addressDigest: 'd', sends: 0, expiresAt: new Date(Date.now() + 3_600_000), payload: { claims: null, link: null, mail } });
const email = {
  sendPortalSelfRegistrationLink: mocks.sendLink,
  sendPortalSelfRegistrationExistingAccount: mocks.sendExisting,
} as unknown as EmailService;

/** Run the handler and, when it wants a mail, send it. */
async function run(mail = request()): Promise<string> {
  const plan = await portalSelfRegistrationMail(claim(mail), email);
  if (plan.kind === 'mail') {
    await plan.send();
    await plan.sent!();
  }
  return plan.kind;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.attach.mockResolvedValue(true);
  mocks.request.mockResolvedValue('row-1');
  mocks.deliver.mockResolvedValue('sent');
});

describe('portalSelfRegistrationMail (W6 D7)', () => {
  it('eligible: stores one link and sends it in the fragment; audits email_sent verify_link', async () => {
    mocks.resolveTarget.mockResolvedValue({ kind: 'eligible', ...base, policyFingerprint: 'f'.repeat(64) });
    expect(await run(request({ host: 'portal.contoso.example.com' }))).toBe('mail');

    expect(mocks.resolveTarget).toHaveBeenCalledWith({ email: ADDRESS, host: 'portal.contoso.example.com' });
    const [, token, claims] = mocks.attach.mock.calls[0]!;
    expect(claims).toMatchObject({ orgId: ORG, email: ADDRESS, name: NAME, domain: 'contoso.example.com', policyFingerprint: 'f'.repeat(64) });
    const sent = mocks.sendLink.mock.calls[0]![0];
    expect(sent).toEqual({
      to: ADDRESS,
      verifyUrl: `https://portal.example.com/portal/request-access/verify#token=${encodeURIComponent(token)}`,
      orgName: 'Contoso', partnerId: PARTNER, partnerName: 'Fabrikam IT',
      // #12249: an anonymous visitor caused it, so the external bucket.
      trigger: 'external',
    });
    // The name the requester typed never reaches the email.
    expect(JSON.stringify(sent)).not.toContain('Pat <script>');
    expect(mocks.sendExisting).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit.mock.calls[0]![1]).toMatchObject({
      orgId: ORG, action: 'portal.auth.self_register.email_sent', resourceType: 'portal_auth', actorEmail: ADDRESS,
      actorId: '00000000-0000-0000-0000-000000000000', result: 'success',
      details: { kind: 'verify_link', domain: 'contoso.example.com', mode: 'approval' },
    });
  });

  it('the verify URL keeps the token out of the path and query', () => {
    const url = new URL(buildSelfRegistrationVerifyUrl('abc+/='));
    expect(url.pathname).toBe('/portal/request-access/verify');
    expect(url.search).toBe('');
    expect(url.hash).toBe('#token=abc%2B%2F%3D');
  });

  it('existing account: sends the existing-account email, without any link', async () => {
    mocks.resolveTarget.mockResolvedValue({ kind: 'existing_account', ...base, mode: 'instant' });
    expect(await run()).toBe('mail');
    expect(mocks.sendLink).not.toHaveBeenCalled();
    expect(mocks.sendExisting).toHaveBeenCalledWith({
      to: ADDRESS,
      loginUrl: 'https://portal.example.com/portal/login',
      forgotPasswordUrl: 'https://portal.example.com/portal/forgot-password',
      orgName: 'Contoso', partnerId: PARTNER, partnerName: 'Fabrikam IT',
      trigger: 'external',
    });
    expect(mocks.audit.mock.calls[0]![1]).toMatchObject({ orgId: ORG, details: { kind: 'existing_account', domain: 'contoso.example.com', mode: 'instant' } });
  });

  it('ineligible: sends nothing, writes no org audit, logs the domain but never the address', async () => {
    const spies = [vi.spyOn(console, 'debug'), vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info')]
      .map((s) => s.mockImplementation(() => {}));
    for (const reason of ['no_verified_domain', 'host_mismatch', 'org_inactive', 'mode_off'] as const) {
      mocks.resolveTarget.mockResolvedValue({ kind: 'ineligible', reason });
      expect(await run()).toBe('silent');
    }
    expect(mocks.sendLink).not.toHaveBeenCalled();
    expect(mocks.sendExisting).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    const logs = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logs).toContain('contoso.example.com');
    expect(logs.toLowerCase()).not.toContain('pat@');
    expect(logs).not.toContain('Pat <script>');
  });

  it('stores a link of the same form for every address, made up when nobody gets it', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const form = (fields: Record<string, unknown>) => Object.entries(fields).map(([key, value]) => [key, String(value).length]);
    const forms = [];
    for (const target of [
      { kind: 'eligible', ...base, policyFingerprint: 'f'.repeat(64) },
      { kind: 'existing_account', ...base },
      { kind: 'ineligible', reason: 'mode_off' },
    ]) {
      mocks.resolveTarget.mockResolvedValue(target);
      await run();
      const claims = mocks.attach.mock.calls.at(-1)![2] as Record<string, unknown>;
      expect(claims.orgId === ORG).toBe(target.kind === 'eligible');
      forms.push(Object.fromEntries(form(claims)));
    }
    expect(forms[1]).toEqual(forms[0]);
    expect(forms[2]).toEqual(forms[0]);
  });

  it('mails nothing when another process took the request over', async () => {
    mocks.resolveTarget.mockResolvedValue({ kind: 'eligible', ...base, policyFingerprint: 'f'.repeat(64) });
    mocks.attach.mockResolvedValue(false);
    await expect(run()).rejects.toThrow('taken over');
    expect(mocks.sendLink).not.toHaveBeenCalled();
  });
});

describe('processPortalSelfRegistrationJob', () => {
  it('delivers the stored request the job names', async () => {
    expect(await processPortalSelfRegistrationJob({ data: { kind: 'mail-link', id: 'row-9' }, timestamp: 0 })).toBe('sent');
    expect(mocks.deliver).toHaveBeenCalledWith('row-9', { portal_self_register: portalSelfRegistrationMail });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  describe('a job of the previous version', () => {
    it('is stored first, then delivered', async () => {
      const [data, timestamp] = [request(), Date.now() - 60_000];
      await processPortalSelfRegistrationJob({ data, timestamp });
      expect(mocks.request).toHaveBeenCalledWith({
        purpose: 'portal_self_register', address: data.email, mail: data, requestedAt: new Date(timestamp),
      });
      expect(mocks.deliver).toHaveBeenCalledWith('row-1', expect.anything());
    });

    it('older than the link lifetime is dropped unsent and reported', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const now = Date.now();
      expect(await processPortalSelfRegistrationJob({ data: request(), timestamp: now - PORTAL_SELF_REGISTRATION_JOB_MAX_AGE_MS - 1 }, now)).toBe('dropped');
      expect(mocks.request).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('stale_job') }));
    });

    it('that cannot be stored fails sanitized; once stored, a failed attempt does not fail the job', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.request.mockRejectedValueOnce(new Error(`Failed query params: ${ADDRESS}`));
      const err = await processPortalSelfRegistrationJob({ data: request(), timestamp: Date.now() }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(ADDRESS);

      mocks.deliver.mockRejectedValueOnce(new Error(`550 rejected ${ADDRESS}`));
      expect(await processPortalSelfRegistrationJob({ data: request(), timestamp: Date.now() })).toBe('deferred');
      expect(JSON.stringify(error.mock.calls)).not.toContain(ADDRESS);
    });
  });
});

describe('sanitizedJobError', () => {
  it('keeps the error class and drops the message and cause (a failed query embeds the address)', () => {
    const original = new TypeError(`Failed query: select ... params: ${ADDRESS}`, { cause: new Error(ADDRESS) });
    const clean = sanitizedJobError(original);
    expect(clean.message).toContain('TypeError');
    expect(clean.message).not.toContain(ADDRESS);
    expect(clean.cause).toBeUndefined();
    expect(JSON.stringify({ m: clean.message, s: clean.stack })).not.toContain(ADDRESS);
  });
});

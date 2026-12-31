import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  rows: [] as unknown[], updates: [] as Array<Record<string, unknown>>, applyDecision: vi.fn(), giveUp: vi.fn(), deliver: vi.fn(),
  recipients: vi.fn(), capture: vi.fn(), notify: vi.fn(), sendEmail: vi.fn(), emailService: null as null | { sendEmail: unknown },
}));
vi.mock('../db', () => ({
  runOutsideDbContext: (f: () => unknown) => f(),
  withSystemDbAccessContext: (f: () => unknown) => f(),
  db: {
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => m.rows }), limit: async () => m.rows }) }) }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => { m.updates.push(v); } }) }),
  },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('../services/userNotifications', () => ({ createNotification: m.notify }));
vi.mock('../services/email', () => ({ getEmailService: () => m.emailService }));
vi.mock('../services/sentry', () => ({ captureException: m.capture }));
vi.mock('../services/callerVerification/effects', () => ({ securityRecipients: m.recipients }));
vi.mock('../services/callerVerification/ports', () => ({ callerVerificationPorts: { deliver: m.deliver } }));
vi.mock('../services/callerVerification/service', () => ({ applyDecision: m.applyDecision, giveUpDelivery: m.giveUp }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { publishCallerVerificationEffects } from './callerVerificationPublisher';

const ORG = '11111111-1111-4111-8111-111111111111';
const row = (patch: Record<string, unknown>) => ({ id: 'v1', orgId: ORG, status: 'pending', method: 'sms', expiresAt: new Date(Date.now() + 60000), ...patch });

beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [];
  m.updates = [];
  m.giveUp.mockResolvedValue(true);
  m.emailService = { sendEmail: m.sendEmail };
  m.recipients.mockResolvedValue([{ id: 'u1', email: 'sec@example.com' }, { id: 'u2', email: 'sec2@example.com' }]);
});

it('times out an expired non-callback challenge instead of delivering it', async () => {
  m.rows = [row({ expiresAt: new Date(Date.now() - 1000) })];
  await publishCallerVerificationEffects();
  expect(m.applyDecision).toHaveBeenCalledWith({ verificationId: 'v1', decision: { kind: 'timeout' } });
  expect(m.deliver).not.toHaveBeenCalled();
  expect(m.updates).toEqual([]);
});

it('delivers a live non-callback challenge through the port, then marks it; callback rows are only marked', async () => {
  m.rows = [row({}), row({ id: 'v2', method: 'callback_attestation', expiresAt: new Date(0) })];
  await publishCallerVerificationEffects();
  expect(m.deliver).toHaveBeenCalledTimes(1);
  expect(m.deliver).toHaveBeenCalledWith('v1');
  expect(m.applyDecision).not.toHaveBeenCalled();
  expect(m.updates.map((u) => Object.keys(u))).toEqual([['deliveryPublishedAt'], ['deliveryPublishedAt']]);
});

it('does not mark delivery when the port fails, so the row is retried', async () => {
  m.rows = [row({})];
  m.deliver.mockRejectedValue(new Error('adapter down'));
  await expect(publishCallerVerificationEffects()).resolves.toBeUndefined();
  expect(m.updates).toEqual([]);
  expect(m.capture).toHaveBeenCalled();
});

it('a throwing row never stops the loop: the next row is still delivered and marked', async () => {
  m.rows = [row({ id: 'bad' }), row({ id: 'good' })];
  m.deliver.mockImplementation(async (id: string) => { if (id === 'bad') throw new Error('boom'); });
  await publishCallerVerificationEffects();
  expect(m.deliver).toHaveBeenCalledWith('good');
  expect(m.updates).toEqual([{ deliveryPublishedAt: expect.any(Date) }]);
});

it('marks a row undeliverable after 3 consecutive delivery failures', async () => {
  m.rows = [row({ id: 'flaky' })];
  m.deliver.mockRejectedValue(new Error('boom'));
  await publishCallerVerificationEffects();
  await publishCallerVerificationEffects();
  expect(m.giveUp).not.toHaveBeenCalled();
  await publishCallerVerificationEffects();
  expect(m.giveUp).toHaveBeenCalledWith('flaky', 'sms_failed');
});

it('keeps publishing a row whose command turned out to be with the device', async () => {
  m.rows = [row({ id: 'taken', method: 'workstation' })];
  m.deliver.mockRejectedValue(new Error('boom'));
  m.giveUp.mockResolvedValue(false);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (let i = 0; i < 3; i++) await publishCallerVerificationEffects();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('not giving up'), { verificationId: 'taken' });
  expect(m.updates).toEqual([]);
  m.deliver.mockResolvedValue(undefined); // nothing is left to push
  await publishCallerVerificationEffects();
  expect(m.updates).toEqual([{ deliveryPublishedAt: expect.any(Date) }]);
  warn.mockRestore();
});

it.each([
  ['email', 'email_failed'],
  ['workstation', 'helper_outdated'],
])('records a %s delivery give-up with that method\'s reason', async (method, reason) => {
  m.rows = [row({ id: `flaky-${method}`, method })];
  m.deliver.mockRejectedValue(new Error('boom'));
  for (let i = 0; i < 3; i++) await publishCallerVerificationEffects();
  expect(m.giveUp).toHaveBeenCalledWith(`flaky-${method}`, reason);
});

it('notifies every security recipient with a per-verification dedupe key, emails them, then marks the rejection', async () => {
  m.rows = [row({ status: 'rejected_by_user' })];
  await publishCallerVerificationEffects();
  expect(m.recipients).toHaveBeenCalledWith(ORG);
  expect(m.notify).toHaveBeenCalledTimes(2);
  expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', orgId: ORG, type: 'security', dedupeKey: 'caller-rejection-v1' }));
  expect(m.sendEmail).toHaveBeenCalledTimes(2);
  expect(m.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'sec2@example.com', purpose: 'security.caller_rejection' }));
  const sent = m.sendEmail.mock.calls.map(([p]) => JSON.stringify(p)).join('');
  expect(sent).not.toMatch(/42|1234|match|decoy/);
  expect(m.updates).toEqual([{ rejectionNotifiedAt: expect.any(Date) }]);
});

it('with no email transport, still sends the in-app notifications and marks the rejection notified (email is best-effort)', async () => {
  m.rows = [row({ status: 'rejected_by_user' })];
  m.emailService = null;
  await expect(publishCallerVerificationEffects()).resolves.toBeUndefined();
  expect(m.notify).toHaveBeenCalledTimes(2);
  expect(m.sendEmail).not.toHaveBeenCalled();
  expect(m.capture).not.toHaveBeenCalled();
  expect(m.updates).toEqual([{ rejectionNotifiedAt: expect.any(Date) }]);
});

it('gives up on a rejected row after 3 consecutive failures by marking it notified, logging error.message', async () => {
  m.rows = [row({ id: 'rej-flaky', status: 'rejected_by_user' })];
  m.sendEmail.mockRejectedValue(new Error('smtp down'));
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  await publishCallerVerificationEffects();
  await publishCallerVerificationEffects();
  expect(m.updates).toEqual([]);
  await publishCallerVerificationEffects();
  expect(m.updates).toEqual([{ rejectionNotifiedAt: expect.any(Date) }]);
  expect(spy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: 'smtp down' }));
  m.updates = [];
  await publishCallerVerificationEffects();
  expect(m.updates).toEqual([]); // counter reset after give-up; first failure of a fresh run does not mark
  spy.mockRestore();
});

it('a failing email to the first recipient still notifies every recipient in-app before retrying', async () => {
  m.rows = [row({ id: 'multi', status: 'rejected_by_user' })];
  m.sendEmail.mockRejectedValueOnce(new Error('smtp'));
  await publishCallerVerificationEffects();
  expect(m.notify).toHaveBeenCalledTimes(2);
  expect(m.sendEmail).toHaveBeenCalledTimes(2);
  expect(m.updates).toEqual([]);
});

it('never gives up on a rejected row whose in-app notification keeps failing', async () => {
  m.rows = [row({ id: 'notif-fail', status: 'rejected_by_user' })];
  m.notify.mockRejectedValue(new Error('db'));
  for (let i = 0; i < 5; i++) await publishCallerVerificationEffects();
  expect(m.updates).toEqual([]);
  m.notify.mockReset();
});

it('leaves the rejection unmarked when one email send fails (at-least-once)', async () => {
  m.rows = [row({ status: 'rejected_by_user' })];
  m.sendEmail.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('smtp'));
  await expect(publishCallerVerificationEffects()).resolves.toBeUndefined();
  expect(m.capture).toHaveBeenCalledWith(expect.objectContaining({ message: 'smtp' }), undefined, { verificationId: 'v1' });
  expect(m.updates).toEqual([]);
});

it('publishes an unmarked administrative row as one notification per recipient, never a caller challenge', async () => {
  m.rows = [row({ status: 'verified', method: 'administrative_stepup', contactId: 'c1', reason: 'Confirmed offboarding with the HR manager', deliveryPublishedAt: null })];
  await publishCallerVerificationEffects();
  expect(m.deliver).not.toHaveBeenCalled();
  expect(m.applyDecision).not.toHaveBeenCalled();
  expect(m.notify).toHaveBeenCalledTimes(2);
  expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({
    orgId: ORG, type: 'security', dedupeKey: 'caller-administrative-v1', metadata: { verificationId: 'v1', contactId: 'c1' },
  }));
  expect(m.sendEmail).toHaveBeenCalledTimes(2);
  expect(m.updates.map((u) => Object.keys(u))).toEqual([['deliveryPublishedAt']]);
});

it('does not republish an administrative row whose marker is set', async () => {
  m.rows = [row({ status: 'verified', method: 'administrative_stepup', deliveryPublishedAt: new Date() })];
  await publishCallerVerificationEffects();
  expect(m.notify).not.toHaveBeenCalled();
  expect(m.sendEmail).not.toHaveBeenCalled();
  expect(m.deliver).not.toHaveBeenCalled();
  expect(m.updates).toEqual([]);
});

it('administrative row without an email transport still notifies in-app, reports, and is marked (no retry loop)', async () => {
  m.emailService = null;
  m.rows = [row({ status: 'verified', method: 'administrative_stepup', deliveryPublishedAt: null })];
  await publishCallerVerificationEffects();
  expect(m.notify).toHaveBeenCalledTimes(2);
  expect(m.updates).toHaveLength(1);
  expect(m.capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('email transport unavailable') }), undefined, { verificationId: 'v1' });
});

it('administrative row: one failing email does not block the others or the marker', async () => {
  m.emailService = { sendEmail: m.sendEmail };
  m.sendEmail.mockRejectedValueOnce(new Error('smtp 550')).mockResolvedValue(undefined);
  m.rows = [row({ status: 'verified', method: 'administrative_stepup', deliveryPublishedAt: null })];
  await publishCallerVerificationEffects();
  expect(m.sendEmail).toHaveBeenCalledTimes(2);
  expect(m.updates).toHaveLength(1);
  expect(m.capture).toHaveBeenCalled();
});

it('administrative row with zero recipients is reported loudly', async () => {
  m.recipients.mockResolvedValueOnce([]);
  m.rows = [row({ status: 'verified', method: 'administrative_stepup', deliveryPublishedAt: null })];
  await publishCallerVerificationEffects();
  expect(m.capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('no security notification recipients') }), undefined, { verificationId: 'v1' });
});

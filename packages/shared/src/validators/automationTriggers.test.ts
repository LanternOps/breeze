import { describe, expect, it } from 'vitest';
import {
  MAX_SCHEDULE_TRIGGERS,
  MAX_TRIGGERS,
  QUIET_PERIOD_MINUTES,
  isFiveFieldCron,
  jobTriggerInputListSchema,
  jobTriggerListSchema,
  jobTriggerSchema,
  quietPeriodMinutesSchema,
} from './automationTriggers';
import * as barrel from './index';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const schedule = (n: number, cron = '0 6 * * *') => ({ id: id(n), kind: 'schedule' as const, cron, timezone: 'UTC' });
const event = (n: number, eventType = 'device.online') => ({ id: id(n), kind: 'event' as const, eventType });
const webhook = (n: number) => ({ id: id(n), kind: 'webhook' as const });

describe('job trigger list (C8)', () => {
  it('accepts 0 to 5 triggers', () => {
    const triggers = [schedule(1), schedule(2), schedule(3), event(4, 'device.online'), event(5, 'device.offline')];
    for (let count = 0; count <= MAX_TRIGGERS; count += 1) {
      expect(jobTriggerListSchema('config_policy').safeParse(triggers.slice(0, count)).success).toBe(true);
    }
  });

  it('refuses a sixth trigger', () => {
    const six = [schedule(1), schedule(2), event(3, 'device.online'), event(4, 'device.offline'), event(5, 'device.enrolled'), event(6, 'alert.triggered')];
    expect(jobTriggerListSchema('config_policy').safeParse(six).success).toBe(false);
  });

  it('refuses a fourth schedule', () => {
    expect(MAX_SCHEDULE_TRIGGERS).toBe(3);
    const four = [schedule(1), schedule(2, '0 7 * * *'), schedule(3, '0 8 * * *'), schedule(4, '0 9 * * *')];
    expect(jobTriggerListSchema('flow').safeParse(four).success).toBe(false);
  });

  it('refuses two events of one type', () => {
    expect(jobTriggerListSchema('config_policy').safeParse([event(1), event(2)]).success).toBe(false);
  });

  it('refuses a webhook for a config-policy automation and accepts one for a flow', () => {
    expect(jobTriggerListSchema('config_policy').safeParse([webhook(1)]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([webhook(1)]).success).toBe(true);
  });

  it('refuses two webhooks for a flow', () => {
    expect(jobTriggerListSchema('flow').safeParse([webhook(1), webhook(2)]).success).toBe(false);
  });

  it('refuses duplicate ids', () => {
    const dup = [schedule(1), { ...event(2), id: id(1) }];
    expect(jobTriggerListSchema('config_policy').safeParse(dup).success).toBe(false);
  });

  it('refuses a six-field cron', () => {
    expect(jobTriggerListSchema('config_policy').safeParse([schedule(1, '0 0 6 * * *')]).success).toBe(false);
    expect(isFiveFieldCron('0 0 6 * * *')).toBe(false);
    expect(isFiveFieldCron('  0 6 * * 1-5 ')).toBe(true);
    expect(isFiveFieldCron('')).toBe(false);
  });

  it('refuses an unknown policy event type, and lets a flow name its own', () => {
    expect(jobTriggerListSchema('config_policy').safeParse([event(1, 'patch.available')]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([event(1, 'patch.available')]).success).toBe(true);
  });

  it('refuses an event filter for a config-policy automation', () => {
    const filtered = { ...event(1), filter: { severity: 'critical' } };
    expect(jobTriggerListSchema('config_policy').safeParse([filtered]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([filtered]).success).toBe(true);
  });

  it('maxTriggers: 1 refuses two', () => {
    expect(jobTriggerListSchema('config_policy', 1).safeParse([schedule(1)]).success).toBe(true);
    expect(jobTriggerListSchema('config_policy', 1).safeParse([schedule(1), event(2)]).success).toBe(false);
  });

  it('a stored trigger needs an id; an input trigger may leave it to the server', () => {
    const { id: _id, ...noId } = schedule(1);
    expect(jobTriggerSchema.safeParse(noId).success).toBe(false);
    expect(jobTriggerListSchema('config_policy').safeParse([noId]).success).toBe(false);
    expect(jobTriggerInputListSchema('config_policy').safeParse([noId]).success).toBe(true);
    expect(jobTriggerInputListSchema('config_policy').safeParse([{ ...noId, id: 'not-a-uuid' }]).success).toBe(false);
    // Ids that are present must still be unique.
    expect(jobTriggerInputListSchema('config_policy').safeParse([schedule(1), { ...event(2), id: id(1) }]).success).toBe(false);
  });

  it('refuses an unknown kind, an empty timezone and unknown keys', () => {
    expect(jobTriggerListSchema('flow').safeParse([{ id: id(1), kind: 'manual' }]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([{ ...schedule(1), timezone: '' }]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([{ ...schedule(1), timezone: 'x'.repeat(65) }]).success).toBe(false);
    expect(jobTriggerListSchema('flow').safeParse([{ ...schedule(1), extra: true }]).success).toBe(false);
  });

  it('quiet period is 0 to 1440 whole minutes, default 60', () => {
    expect(QUIET_PERIOD_MINUTES).toEqual({ default: 60, min: 0, max: 1440 });
    expect(quietPeriodMinutesSchema.safeParse(0).success).toBe(true);
    expect(quietPeriodMinutesSchema.safeParse(1440).success).toBe(true);
    expect(quietPeriodMinutesSchema.safeParse(1441).success).toBe(false);
    expect(quietPeriodMinutesSchema.safeParse(-1).success).toBe(false);
    expect(quietPeriodMinutesSchema.safeParse(1.5).success).toBe(false);
  });

  it('is exported from the validators barrel', () => {
    expect(barrel.jobTriggerListSchema).toBe(jobTriggerListSchema);
    expect(barrel.isFiveFieldCron).toBe(isFiveFieldCron);
  });
});

describe('isJobTriggerLimitIssue', () => {
  it('tells a count limit from any other refusal', async () => {
    const { isJobTriggerLimitIssue } = await import('./automationTriggers');
    const limit = jobTriggerListSchema('config_policy', 1).safeParse([schedule(1), event(2)]);
    expect(limit.success).toBe(false);
    expect(limit.error!.issues.some(isJobTriggerLimitIssue)).toBe(true);
    const shape = jobTriggerListSchema('config_policy', 1).safeParse([schedule(1, 'bad')]);
    expect(shape.success).toBe(false);
    expect(shape.error!.issues.some(isJobTriggerLimitIssue)).toBe(false);
  });
});

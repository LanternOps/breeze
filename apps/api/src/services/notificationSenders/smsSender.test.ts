import { beforeEach, describe, expect, it, vi } from 'vitest';

const getTwilioServiceMock = vi.hoisted(() => vi.fn());

vi.mock('../twilio', () => ({
  getTwilioService: getTwilioServiceMock
}));

import { getTwilioService } from '../twilio';
import { sendSmsNotification, validateSmsConfig } from './smsSender';

describe('sms sender', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates sms config and rejects invalid phone numbers', () => {
    const result = validateSmsConfig({
      phoneNumbers: ['12345']
    });

    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('Invalid E.164');
  });

  it('fails when sms service is not configured', async () => {
    vi.mocked(getTwilioService).mockReturnValue(null);

    const result = await sendSmsNotification(
      { phoneNumbers: ['+15551234567'] },
      {
        alertName: 'CPU High',
        severity: 'high',
        summary: 'CPU is above threshold'
      }
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('SMS service not configured');
  });

  it('sends sms to all configured recipients', async () => {
    const sendSmsMessage = vi.fn().mockResolvedValue({ success: true, messageSid: 'SM123' });
    vi.mocked(getTwilioService).mockReturnValue({
      sendSmsMessage
    } as unknown as ReturnType<typeof getTwilioService>);

    const result = await sendSmsNotification(
      { phoneNumbers: ['+15551234567', '+15557654321'] },
      {
        alertName: 'Disk Critical',
        severity: 'critical',
        summary: 'Disk usage above 98%',
        dashboardUrl: 'https://example.com/alerts/1'
      }
    );

    expect(result.success).toBe(true);
    expect(result.sentCount).toBe(2);
    expect(result.failedCount).toBe(0);
    expect(sendSmsMessage).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('renders the subject in SMS (workload=%s)', async (workload) => {
    const sendSmsMessage = vi.fn().mockResolvedValue({ success: true });
    vi.mocked(getTwilioService).mockReturnValue({ sendSmsMessage } as unknown as ReturnType<typeof getTwilioService>);
    await sendSmsNotification({ phoneNumbers: ['+15551234567'] }, { alertName: 'Alert', severity: 'high', summary: 'Failed', subjectName: workload ? 'Microsoft 365 mail backup · Example customer' : 'Server-1', ownerKind: workload ? 'backup_workload' : 'device', deviceName: workload ? undefined : 'Server-1' });
    expect(sendSmsMessage.mock.calls[0]?.[1]).toContain(workload ? ' on Microsoft 365 mail backup · Example customer' : ' on Server-1');
  });

  it('returns failure when one or more sms sends fail', async () => {
    const sendSmsMessage = vi
      .fn()
      .mockResolvedValueOnce({ success: true, messageSid: 'SM123' })
      .mockResolvedValueOnce({ success: false, error: 'Invalid To number' });

    vi.mocked(getTwilioService).mockReturnValue({
      sendSmsMessage
    } as unknown as ReturnType<typeof getTwilioService>);

    const result = await sendSmsNotification(
      { phoneNumbers: ['+15551234567', '+15557654321'] },
      {
        alertName: 'Memory Alert',
        severity: 'medium',
        summary: 'Memory utilization is high'
      }
    );

    expect(result.success).toBe(false);
    expect(result.sentCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.error).toContain('+15557654321');
  });

  it('skips numbers already texted and reports the new ones', async () => {
    const sendSmsMessage = vi.fn().mockResolvedValue({ success: true });
    vi.mocked(getTwilioService).mockReturnValue({ sendSmsMessage } as unknown as ReturnType<typeof getTwilioService>);
    const payload = { alertName: 'Alert', severity: 'high', summary: 'Failed' } as const;
    const config = { phoneNumbers: ['+15551234567', '+15557654321', '+15557654321'] };

    expect(await sendSmsNotification(config, payload, ['+15551234567'])).toMatchObject({ success: true, delivered: ['+15557654321'] });
    expect(sendSmsMessage).toHaveBeenCalledTimes(1);
    expect(await sendSmsNotification(config, payload, ['+15551234567', '+15557654321'])).toMatchObject({ success: true, sentCount: 0 });
    expect(sendSmsMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [[true, true], false],
    [[true, false], undefined],
    [[true, undefined], undefined],
  ])('with isUserError %j on the failures, retryable is %s', async (flags, retryable) => {
    const sendSmsMessage = vi.fn();
    for (const isUserError of flags) sendSmsMessage.mockResolvedValueOnce({ success: false, error: 'no', isUserError });
    vi.mocked(getTwilioService).mockReturnValue({ sendSmsMessage } as unknown as ReturnType<typeof getTwilioService>);

    const result = await sendSmsNotification(
      { phoneNumbers: ['+15551234567', '+15557654321'] },
      { alertName: 'Alert', severity: 'high', summary: 'Failed' }
    );

    expect(result.retryable).toBe(retryable);
  });
});

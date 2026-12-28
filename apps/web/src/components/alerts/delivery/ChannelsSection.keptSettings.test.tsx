// A setting that the form has no field for (set through the API) survives a save of the form.
import '../../../lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationChannel } from '../NotificationChannelList';

const runChannelSave = vi.fn();
vi.mock('./deliveryActions', () => ({
  runChannelSave: (...args: unknown[]) => runChannelSave(...args),
  runChannelDelete: vi.fn(),
  runChannelTest: vi.fn(),
}));

import ChannelsSection from './ChannelsSection';

/** A stored secret as the API returns it. */
const secret = { redacted: true, hasSecret: true, masked: '********' };

async function savedConfig(type: NotificationChannel['type'], config: Record<string, unknown>, change?: () => void) {
  render(
    <ChannelsSection
      channels={[{ id: 'ch-1', name: 'Alert relay', type, enabled: true, config, createdAt: '', updatedAt: '' } as NotificationChannel]}
      currentOrgId="org-1" isPartnerScope={false} defaultOwnerScope="organization"
      onChanged={async () => {}} onUnauthorized={() => {}}
    />,
  );
  fireEvent.click(screen.getByTitle(/edit/i));
  change?.();
  fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
  await waitFor(() => expect(runChannelSave).toHaveBeenCalledTimes(1));
  return (runChannelSave.mock.calls[0]![0] as { payload: { config: Record<string, unknown> } }).payload.config;
}

beforeEach(() => {
  runChannelSave.mockReset();
  runChannelSave.mockResolvedValue(undefined);
  window.history.replaceState(null, '', '/alerts/delivery');
});

describe('settings of a channel without a field in the form', () => {
  it('a webhook keeps its timeout, retries, payload template and API key header', async () => {
    const kept = { timeout: 20000, retryCount: 2, payloadTemplate: '{"text":"{{alertName}}"}', apiKeyHeader: 'X-Key' };
    const sent = await savedConfig('webhook', { url: secret, method: 'PUT', authType: 'none', ...kept });
    expect(sent).toMatchObject({ url: '********', method: 'PUT', ...kept });
  });

  it('PagerDuty keeps its source and its details', async () => {
    const details = { runbook: 'noc', nested: { tier: 1 } };
    expect(await savedConfig('pagerduty', { integrationKey: secret, severity: 'error', source: 'breeze', customDetails: details }))
      .toMatchObject({ source: 'breeze', customDetails: details });
  });

  it('a secret without a field is left out, so the server keeps the stored one', async () => {
    const sent = await savedConfig('webhook', { url: secret, authType: 'api_key', apiKeyHeader: 'X-Key', apiKeyValue: secret });
    expect(sent.apiKeyHeader).toBe('X-Key');
    expect(sent).not.toHaveProperty('apiKeyValue');
  });

  it('headers on another type hold secrets too, and are left out', async () => {
    const sent = await savedConfig('slack', { webhookUrl: secret, headers: { 'X-Token': secret }, timeout: 5000 });
    expect(sent).toMatchObject({ webhookUrl: '********', timeout: 5000 });
    expect(sent).not.toHaveProperty('headers');
  });

  it('a field that was emptied stays empty', async () => {
    const sent = await savedConfig('sms', { phoneNumbers: ['+15555550100'], from: '+15555550199', statusCallback: 'on' }, () =>
      fireEvent.change(screen.getByDisplayValue('+15555550199'), { target: { value: '' } }));
    expect(sent).toEqual({ phoneNumbers: ['+15555550100'], statusCallback: 'on' });
  });

  it('an emptied Pushover token is sent as empty, so the stored one does not come back', async () => {
    const sent = await savedConfig('pushover', { token: secret, user: secret }, () =>
      fireEvent.change(document.querySelector<HTMLInputElement>('input[name="pushoverToken"]')!, { target: { value: '' } }));
    expect(sent).toMatchObject({ token: '', user: '********' });
  });

  it('nothing of the old type travels to a new type', async () => {
    const sent = await savedConfig('webhook', { url: secret, timeout: 20000, apiKeyHeader: 'X-Key' }, () => {
      fireEvent.click(screen.getByRole('button', { name: /^Email/ }));
      fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: 'ops@example.com' } });
    });
    expect(sent).toEqual({ recipients: ['ops@example.com'] });
  });
});

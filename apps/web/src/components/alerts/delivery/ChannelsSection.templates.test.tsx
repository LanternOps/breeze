import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../lib/i18n';
import { describe, it, expect, vi } from 'vitest';
import type { NotificationChannel } from '../NotificationChannelList';

const runChannelSave = vi.fn();
vi.mock('./deliveryActions', () => ({
  runChannelSave: (...args: unknown[]) => runChannelSave(...args),
  runChannelDelete: vi.fn(),
  runChannelTest: vi.fn(),
}));

import ChannelsSection from './ChannelsSection';

const channel = {
  id: 'ch-1',
  name: 'Hook',
  type: 'webhook',
  enabled: true,
  config: { url: 'https://example.com/hook', method: 'POST' },
  templates: { alert_triggered: 'Down: {{deviceName}}', alert_resolved: 'Up: {{deviceName}}' },
  createdAt: '2026-08-11T00:00:00Z',
  updatedAt: '2026-08-11T00:00:00Z',
} as NotificationChannel;

function renderSection() {
  render(
    <ChannelsSection
      channels={[channel]}
      currentOrgId="org-1"
      isPartnerScope={false}
      defaultOwnerScope="organization"
      onChanged={async () => {}}
      onUnauthorized={() => {}}
    />
  );
  fireEvent.click(screen.getByTitle(/edit/i));
}

describe('ChannelsSection templates (#14411)', () => {
  it('sends the edited templates', async () => {
    runChannelSave.mockReset().mockResolvedValue(undefined);
    renderSection();
    fireEvent.change(screen.getByDisplayValue('Down: {{deviceName}}'), { target: { value: 'New down' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(runChannelSave).toHaveBeenCalledTimes(1));
    expect(runChannelSave.mock.calls[0]![0].payload.templates).toEqual({
      alert_triggered: 'New down',
      alert_resolved: 'Up: {{deviceName}}',
    });
  });

  it('sends an empty templates object when both fields are cleared', async () => {
    runChannelSave.mockReset().mockResolvedValue(undefined);
    renderSection();
    fireEvent.change(screen.getByDisplayValue('Down: {{deviceName}}'), { target: { value: '' } });
    fireEvent.change(screen.getByDisplayValue('Up: {{deviceName}}'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(runChannelSave).toHaveBeenCalledTimes(1));
    expect(runChannelSave.mock.calls[0]![0].payload.templates).toEqual({});
  });
});

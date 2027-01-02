import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';

import DiscoveryProfileForm, { type DiscoveryProfileFormValues } from './DiscoveryProfileForm';

const baseProfile: DiscoveryProfileFormValues = {
  name: 'HQ scan',
  siteId: 'site-1',
  subnets: ['192.0.2.0/24'],
  methods: ['ping'],
  schedule: {
    cadence: 'daily',
    intervalHours: 1,
    intervalMinutes: 60,
    time: '02:00',
    dayOfWeek: 'Monday',
    dayOfMonth: '1',
    timezone: 'UTC'
  },
  snmp: {
    version: 'v2c',
    community: 'public',
    port: 161,
    timeout: 2000,
    retries: 1,
    username: '',
    authProtocol: 'sha',
    authPassphrase: '',
    privacyProtocol: 'aes',
    privacyPassphrase: ''
  },
  alertSettings: {
    enabled: false,
    alertOnNew: true,
    alertOnDisappeared: true,
    alertOnChanged: true,
    changeRetentionDays: 90
  }
};

describe('DiscoveryProfileForm', () => {
  it('shows SNMP settings only when SNMP probe is selected', () => {
    render(<DiscoveryProfileForm initialValues={baseProfile} sites={[]} onSubmit={vi.fn()} />);

    expect(screen.queryByTestId('discovery-snmp-settings')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('SNMP Probe'));
    expect(screen.getByTestId('discovery-snmp-settings')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('SNMP Probe'));
    expect(screen.queryByTestId('discovery-snmp-settings')).not.toBeInTheDocument();
  });

  it.each(['', '0', '29', '2.5'])('refuses "%s" as the day of the month, says so beside it, and saves the one that is typed', (typed) => {
    const onSubmit = vi.fn();
    const { container } = render(<DiscoveryProfileForm initialValues={{ ...baseProfile, schedule: { ...baseProfile.schedule, cadence: 'monthly', dayOfMonth: '15' } }} sites={[]} onSubmit={onSubmit} />);
    const day = screen.getByLabelText('Day of month');
    fireEvent.change(day, { target: { value: typed } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(day).toHaveAccessibleDescription('Enter a day from 1 to 28.');
    expect(day).toBeInvalid();
    expect(day).toHaveFocus();

    fireEvent.change(day, { target: { value: '20' } });
    expect(screen.queryByText('Enter a day from 1 to 28.')).not.toBeInTheDocument();
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ schedule: expect.objectContaining({ dayOfMonth: '20' }) }));
  });

  it.each(['daily', 'weekly', 'monthly'] as const)('refuses an empty start time (%s), says so beside it, and saves the one that is typed', (cadence) => {
    const onSubmit = vi.fn();
    const { container } = render(<DiscoveryProfileForm initialValues={{ ...baseProfile, schedule: { ...baseProfile.schedule, cadence } }} sites={[]} onSubmit={onSubmit} />);
    const time = screen.getByLabelText('Time');
    fireEvent.change(time, { target: { value: '' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(time).toHaveAccessibleDescription('Enter a start time.');
    expect(time).toBeInvalid();
    expect(time).toHaveFocus();

    fireEvent.change(time, { target: { value: '03:30' } });
    expect(screen.queryByText('Enter a start time.')).not.toBeInTheDocument();
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0].schedule).toMatchObject({ cadence, time: '03:30' });
  });

  it('an empty start time does not hold back a schedule that has none', () => {
    const onSubmit = vi.fn();
    const { container } = render(<DiscoveryProfileForm initialValues={baseProfile} sites={[]} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '' } });
    fireEvent.submit(container.querySelector('form')!);
    fireEvent.change(screen.getByDisplayValue('Daily'), { target: { value: 'hourly' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('rejects a subnet the agent would skip (> 65,536 hosts) inline and does not submit', () => {
    const onSubmit = vi.fn();
    const { container } = render(<DiscoveryProfileForm initialValues={baseProfile} sites={[]} onSubmit={onSubmit} />);
    const textarea = screen.getByDisplayValue('192.0.2.0/24');

    fireEvent.change(textarea, { target: { value: '192.0.2.0/24\n0.0.0.0/0' } });
    fireEvent.submit(container.querySelector('form')!);

    expect(screen.getByText(/"0\.0\.0\.0\/0": subnet is too large.*65,536/)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();

    // A /16 is exactly at the limit and is accepted.
    fireEvent.change(textarea, { target: { value: '10.1.0.0/16' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('rejects a blank profile name inline, focuses the field and does not submit (#12859)', () => {
    const onSubmit = vi.fn();
    const { container } = render(<DiscoveryProfileForm initialValues={{ ...baseProfile, name: '  ' }} sites={[]} onSubmit={onSubmit} />);

    fireEvent.submit(container.querySelector('form')!);

    expect(screen.getByText('Enter a profile name.')).toBeInTheDocument();
    expect(container.querySelector('input[aria-invalid="true"]')).toHaveFocus();
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(container.querySelector('input[aria-invalid="true"]')!, { target: { value: 'HQ' } });
    expect(screen.queryByText('Enter a profile name.')).not.toBeInTheDocument();
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  describe('site move (edit mode)', () => {
    const sites = [{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }];
    const siteSelect = () => screen.getByTestId('discovery-profile-site-select');

    it('offers to move discovered assets only while the site differs from the original', async () => {
      const loadMovableAssetCount = vi.fn().mockResolvedValue(12);
      const onSubmit = vi.fn();
      render(
        <DiscoveryProfileForm
          initialValues={baseProfile}
          sites={sites}
          onSubmit={onSubmit}
          loadMovableAssetCount={loadMovableAssetCount}
        />
      );

      expect(screen.queryByTestId('discovery-profile-site-move-notice')).not.toBeInTheDocument();
      expect(loadMovableAssetCount).not.toHaveBeenCalled();

      fireEvent.change(siteSelect(), { target: { value: 'site-2' } });

      expect(screen.getByTestId('discovery-profile-site-move-notice')).toBeInTheDocument();
      const checkbox = screen.getByTestId('discovery-profile-move-assets');
      expect(checkbox).not.toBeChecked();
      expect(await screen.findByText('Also move the 12 network assets this profile discovered to the new site')).toBeInTheDocument();
      expect(loadMovableAssetCount).toHaveBeenCalledTimes(1);

      // Unchecked by default: the site change alone never moves assets.
      fireEvent.click(screen.getByText('Save Profile'));
      expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ siteId: 'site-2', moveDiscoveredAssets: false }));

      fireEvent.click(checkbox);
      fireEvent.click(screen.getByText('Save Profile'));
      expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ siteId: 'site-2', moveDiscoveredAssets: true }));

      // Reverting to the original site withdraws the offer and the flag.
      fireEvent.change(siteSelect(), { target: { value: 'site-1' } });
      expect(screen.queryByTestId('discovery-profile-site-move-notice')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('Save Profile'));
      expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ siteId: 'site-1', moveDiscoveredAssets: false }));
      expect(loadMovableAssetCount).toHaveBeenCalledTimes(1);
    });

    it('shows the checkbox without a count while the count is loading or unavailable', async () => {
      const loadMovableAssetCount = vi.fn().mockRejectedValue(new Error('offline'));
      render(
        <DiscoveryProfileForm
          initialValues={baseProfile}
          sites={sites}
          onSubmit={vi.fn()}
          loadMovableAssetCount={loadMovableAssetCount}
        />
      );

      fireEvent.change(siteSelect(), { target: { value: 'site-2' } });

      expect(screen.getByText('Also move the network assets this profile discovered to the new site')).toBeInTheDocument();
      await waitFor(() => expect(loadMovableAssetCount).toHaveBeenCalledTimes(1));
      expect(screen.getByText('Also move the network assets this profile discovered to the new site')).toBeInTheDocument();
      expect(screen.getByTestId('discovery-profile-move-assets')).toBeInTheDocument();
    });

    it('never offers the move on a new profile', () => {
      render(<DiscoveryProfileForm sites={sites} onSubmit={vi.fn()} />);

      fireEvent.change(siteSelect(), { target: { value: 'site-2' } });

      expect(screen.queryByTestId('discovery-profile-site-move-notice')).not.toBeInTheDocument();
    });
  });
});

describe('DiscoveryProfileForm scan agent (#7969)', () => {
  const sites = [{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }];
  const agentSelect = () => screen.getByTestId('discovery-profile-scan-agent-select') as HTMLSelectElement;

  it('is hidden when no agent loader is supplied', () => {
    render(<DiscoveryProfileForm initialValues={baseProfile} sites={sites} onSubmit={vi.fn()} />);
    expect(screen.queryByTestId('discovery-profile-scan-agent-select')).not.toBeInTheDocument();
  });

  it('lists the selected site\'s agents after Automatic and submits the chosen pin', async () => {
    const loadSiteAgents = vi.fn().mockResolvedValue([
      { id: 'dev-1', name: 'scanner-01', online: true },
      { id: 'dev-2', name: 'laptop-07', online: false },
    ]);
    const onSubmit = vi.fn();
    const { container } = render(
      <DiscoveryProfileForm initialValues={baseProfile} sites={sites} onSubmit={onSubmit} loadSiteAgents={loadSiteAgents} />
    );

    await waitFor(() => expect(agentSelect().options).toHaveLength(3));
    expect(loadSiteAgents).toHaveBeenCalledWith('site-1');
    expect(agentSelect().value).toBe('');
    expect(agentSelect().options[2]!.textContent).toMatch(/laptop-07.*offline/i);

    fireEvent.change(agentSelect(), { target: { value: 'dev-1' } });
    fireEvent.submit(container.querySelector('form')!);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ pinnedDeviceId: 'dev-1' }));
  });

  it('clears the pin and reloads agents when the site changes', async () => {
    const loadSiteAgents = vi.fn(async (siteId: string) => siteId === 'site-1'
      ? [{ id: 'dev-1', name: 'scanner-01', online: true }]
      : [{ id: 'dev-9', name: 'branch-pc', online: true }]);
    const onSubmit = vi.fn();
    const { container } = render(
      <DiscoveryProfileForm
        initialValues={{ ...baseProfile, pinnedDeviceId: 'dev-1' }}
        sites={sites}
        onSubmit={onSubmit}
        loadSiteAgents={loadSiteAgents}
      />
    );
    await waitFor(() => expect(agentSelect().value).toBe('dev-1'));

    fireEvent.change(screen.getByTestId('discovery-profile-site-select'), { target: { value: 'site-2' } });

    await waitFor(() => expect(loadSiteAgents).toHaveBeenCalledWith('site-2'));
    await waitFor(() => expect(Array.from(agentSelect().options).map((o) => o.value)).toEqual(['', 'dev-9']));
    expect(agentSelect().value).toBe('');
    fireEvent.submit(container.querySelector('form')!);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ siteId: 'site-2', pinnedDeviceId: '' }));
  });

  it('restores the stored pin when the user switches back to the original site', async () => {
    const loadSiteAgents = vi.fn(async (siteId: string) => siteId === 'site-1'
      ? [{ id: 'dev-1', name: 'scanner-01', online: true }]
      : [{ id: 'dev-9', name: 'branch-pc', online: true }]);
    render(
      <DiscoveryProfileForm
        initialValues={{ ...baseProfile, pinnedDeviceId: 'dev-1' }}
        sites={sites}
        onSubmit={vi.fn()}
        loadSiteAgents={loadSiteAgents}
      />
    );
    await waitFor(() => expect(agentSelect().value).toBe('dev-1'));
    const siteSelect = screen.getByTestId('discovery-profile-site-select');

    fireEvent.change(siteSelect, { target: { value: 'site-2' } });
    await waitFor(() => expect(agentSelect().value).toBe(''));
    fireEvent.change(siteSelect, { target: { value: 'site-1' } });

    await waitFor(() => expect(agentSelect().value).toBe('dev-1'));
  });

  it('keeps a stored pin that is not in the loaded list visible instead of silently showing Automatic', async () => {
    const loadSiteAgents = vi.fn().mockResolvedValue([{ id: 'dev-1', name: 'scanner-01', online: true }]);
    render(
      <DiscoveryProfileForm
        initialValues={{ ...baseProfile, pinnedDeviceId: 'dev-gone' }}
        sites={sites}
        onSubmit={vi.fn()}
        loadSiteAgents={loadSiteAgents}
      />
    );

    await waitFor(() => expect(agentSelect().options).toHaveLength(3));
    expect(agentSelect().value).toBe('dev-gone');
  });

  it('shows a load error and still allows Automatic', async () => {
    const loadSiteAgents = vi.fn().mockRejectedValue(new Error('boom'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<DiscoveryProfileForm initialValues={baseProfile} sites={sites} onSubmit={vi.fn()} loadSiteAgents={loadSiteAgents} />);

    expect(await screen.findByTestId('discovery-profile-scan-agent-error')).toBeInTheDocument();
    expect(agentSelect().value).toBe('');
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('DiscoveryProfileForm topology note (site location W2)', () => {
  it('says the subnets also identify the site\'s networks on the topology map', () => {
    render(<DiscoveryProfileForm initialValues={baseProfile} sites={[]} onSubmit={vi.fn()} />);
    expect(screen.getByText("Subnets here also identify this site's networks on the topology map.")).toBeInTheDocument();
  });
});

import '@/lib/i18n';

describe('DiscoveryProfileForm field labels (#12858)', () => {
  it('ties each label to its control and links subnet errors', () => {
    render(<DiscoveryProfileForm initialValues={{ ...baseProfile, subnets: ['999.1.1.0/99'] }} sites={[]} onSubmit={vi.fn()} />);
    for (const name of [/Profile name/i, /Subnets/i, /^Time$/i]) {
      expect(screen.getByLabelText(name)).toBeInTheDocument();
    }
  });
});

it('keeps what was typed when the list of sites arrives later', () => {
  const { rerender } = render(<DiscoveryProfileForm sites={[]} onSubmit={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Typed' } });
  rerender(<DiscoveryProfileForm sites={[{ id: 'site-1', name: 'HQ' }]} onSubmit={vi.fn()} />);
  expect(screen.getByLabelText('Profile name')).toHaveValue('Typed');
  // The only site there is, is chosen.
  expect(screen.getByLabelText('Site')).toHaveValue('site-1');
});

it('writes the largest subnet in the language of the person', () => {
  formatsIn('de-DE');
  const { container } = render(<DiscoveryProfileForm initialValues={baseProfile} sites={[]} onSubmit={vi.fn()} />);
  fireEvent.change(screen.getByDisplayValue('192.0.2.0/24'), { target: { value: '0.0.0.0/0' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(screen.getByText(/subnet is too large/)).toHaveTextContent('65.536');
});

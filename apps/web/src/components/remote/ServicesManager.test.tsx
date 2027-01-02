import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ServicesManager from './ServicesManager';

describe('the line that counts the services', () => {
  const service = { name: 'svc', displayName: 'svc', status: 'Running' as const, startupType: 'Automatic' as const, account: '' };

  it.each([
    ['the list could not be read', { services: [], loadError: 'The device is offline.' }],
    ['the list is read for the first time', { services: [], loading: true }],
  ])('is left out while %s', (_when, props) => {
    render(<ServicesManager deviceId="d1" deviceName="PC-1" {...props} />);
    expect(screen.queryByText(/PC-1/)).toBeNull();
  });

  it('stays while a list that is on screen is read again', () => {
    render(<ServicesManager deviceId="d1" deviceName="PC-1" services={[service]} loading />);
    expect(screen.getByText('1 of 1 services on PC-1')).toBeInTheDocument();
  });
});

describe('ServicesManager headings', () => {
  it('titles the Windows services view "Services"', () => {
    render(<ServicesManager deviceId="d1" deviceName="PC-1" deviceOs="windows" services={[]} />);
    expect(screen.getByRole('heading', { name: 'Services' })).toBeInTheDocument();
  });

  it.each(['macos', 'linux'] as const)('shows the services view on %s devices', (os) => {
    render(<ServicesManager deviceId="d1" deviceName="HOST-1" deviceOs={os} services={[]} />);
    expect(screen.getByRole('heading', { name: 'Services' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Windows only' })).not.toBeInTheDocument();
  });

  // On systemd, "disabled" only means "not started at boot"; a manual start is
  // fine. On Windows a disabled service cannot be started.
  const disabledService = (status: 'Running' | 'Stopped') => [
    { name: 'svc', displayName: 'svc', status, startupType: 'Disabled' as const, account: '' },
  ];

  it.each([
    ['linux', false],
    ['windows', true],
  ] as const)('on %s, a disabled startup type blocks Start and Restart: %s', (os, blocked) => {
    const { rerender } = render(<ServicesManager deviceId="d1" deviceOs={os} services={disabledService('Stopped')} />);
    expect(screen.getByTitle('Start Service').hasAttribute('disabled')).toBe(blocked);
    rerender(<ServicesManager deviceId="d1" deviceOs={os} services={disabledService('Running')} />);
    expect(screen.getByTitle('Restart Service').hasAttribute('disabled')).toBe(blocked);
  });

  // launchd refuses to bootstrap a disabled daemon, as Windows refuses a
  // disabled service (#13357).
  it('on macOS, a disabled startup type blocks Start', () => {
    render(<ServicesManager deviceId="d1" deviceOs="macos" services={disabledService('Stopped')} />);
    expect(screen.getByTitle('Start Service')).toBeDisabled();
  });

  // systemd refuses to start (or restart) a masked unit at all (#13357).
  it.each(['Stopped', 'Running'] as const)('on linux, a masked %s unit offers neither Start nor Restart', (status) => {
    render(
      <ServicesManager
        deviceId="d1"
        deviceOs="linux"
        services={[{ name: 'svc', displayName: 'svc', status, startupType: 'Masked', account: '' }]}
      />,
    );
    const blocked = screen.getAllByTitle('Masked units cannot be started. Unmask the unit on the device first.');
    // Start and Restart, both disabled and both saying why.
    expect(blocked).toHaveLength(2);
    blocked.forEach((button) => expect(button).toBeDisabled());
    expect(screen.getByText('Masked')).toBeInTheDocument();
  });

  // The agent refuses Stop on its watchdog service (#13357 macOS, #13428 Linux
  // and Windows); Restart stays. Each platform matches only its own name.
  it.each([
    ['macos', 'com.breeze.watchdog', true],
    ['linux', 'breeze-watchdog', true],
    ['linux', 'breeze-watchdog.service', true],
    ['windows', 'BreezeWatchdog', true],
    ['windows', 'breezewatchdog', true],
    ['linux', 'breeze-watchdog-helper.service', false],
    ['linux', 'BreezeWatchdog', false],
    ['windows', 'breeze-watchdog', false],
    ['macos', 'breeze-watchdog', false],
  ] as const)('on %s, Stop on %s is blocked: %s', (os, name, blocked) => {
    render(
      <ServicesManager
        deviceId="d1"
        deviceOs={os}
        services={[{ name, displayName: name, status: 'Running', startupType: 'Automatic', account: '' }]}
      />,
    );
    if (blocked) {
      expect(screen.getByTitle('The Breeze watchdog cannot be stopped. Use Restart Service instead.')).toBeDisabled();
    } else {
      expect(screen.getByTitle('Stop Service')).toBeEnabled();
    }
    expect(screen.getByTitle('Restart Service')).toBeEnabled();
  });

  it.each([
    ['linux', 'breeze-agent'],
    ['macos', 'com.breeze.agent'],
  ] as const)('on %s, does not offer to stop the agent service', (os, name) => {
    const onStop = vi.fn();
    render(
      <ServicesManager
        deviceId="d1"
        deviceOs={os}
        onStopService={onStop}
        services={[{ name, displayName: name, status: 'Running', startupType: 'Automatic', account: '' }]}
      />,
    );
    const stop = screen.getByTitle(/can't be stopped from here/);
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onStop).not.toHaveBeenCalled();
  });

  const expandedRow = (os: 'windows' | 'macos' | 'linux', onChange?: () => Promise<void>) => {
    render(
      <ServicesManager
        deviceId="d1"
        deviceOs={os}
        onChangeStartupType={onChange}
        services={[{ name: 'svc', displayName: 'svc-display', status: 'Running', startupType: 'Manual', account: '' }]}
      />,
    );
    fireEvent.click(screen.getByText('svc-display'));
    // The status filter is also a select, so match on the startup type options.
    return screen
      .queryAllByRole('combobox')
      .filter((el) => within(el).queryByRole('option', { name: 'Automatic (Delayed)' }));
  };

  it.each(['windows', 'macos', 'linux'] as const)(
    'on %s, shows the startup type as read-only text when no change handler is wired',
    (os) => {
      expect(expandedRow(os)).toHaveLength(0);
      expect(screen.queryByRole('heading', { name: 'Change Startup Type' })).not.toBeInTheDocument();
      expect(screen.getByTestId('service-startup-type').textContent).toBe('Manual');
    },
  );

  it('offers the startup type select when a change handler is wired', () => {
    expect(expandedRow('windows', vi.fn().mockResolvedValue(undefined))).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Change Startup Type' })).toBeInTheDocument();
    expect(screen.queryByTestId('service-startup-type')).not.toBeInTheDocument();
  });
});

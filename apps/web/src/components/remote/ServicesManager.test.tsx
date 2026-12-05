import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ServicesManager from './ServicesManager';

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
    const stop = screen.getByTitle('Cannot Stop Agent');
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onStop).not.toHaveBeenCalled();
  });
});

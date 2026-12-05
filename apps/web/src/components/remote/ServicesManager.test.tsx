import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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
});

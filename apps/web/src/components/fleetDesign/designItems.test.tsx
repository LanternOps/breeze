import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DesignProblemList } from './designItems';

describe('DesignProblemList', () => {
  it('opens the device whose role could not be changed', () => {
    render(<DesignProblemList problems={[{ itemRef: 'roleCorrections:dev-1', reason: 'role_is_manual' }]} deviceNames={{ 'dev-1': 'srv-files' }} className="" />);
    expect(screen.getByRole('link', { name: 'srv-files' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('gives no link for a device that is gone', () => {
    render(<DesignProblemList problems={[{ itemRef: 'roleCorrections:dev-1', reason: 'device_missing' }]} className="" />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText(/A device/)).toBeInTheDocument();
  });
});

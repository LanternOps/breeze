import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect } from 'vitest';
import AlertResolutionInfo from './AlertResolutionInfo';

describe('AlertResolutionInfo (#13577)', () => {
  it('says "Automatically" with a readable reason for a system resolve', () => {
    render(<AlertResolutionInfo resolutionReason="source_retired" resolutionNote="raw machine text" />);
    const el = screen.getByTestId('alert-resolution-info');
    expect(el.textContent).toContain('Automatically');
    expect(el.textContent).toContain('monitor no longer applies');
    expect(el.textContent).not.toContain('raw machine text');
  });

  it('shows the stored note as is for a manual resolve and never says Automatically', () => {
    render(<AlertResolutionInfo resolvedBy="user-uuid-1" resolutionReason="manual" resolutionNote="Replaced the disk" />);
    expect(screen.getByTestId('alert-resolution-info').textContent).toBe('Replaced the disk');
  });

  it('falls back to the stored note for an unknown reason', () => {
    render(<AlertResolutionInfo resolutionReason={null} resolutionNote="Closed by import" />);
    expect(screen.getByTestId('alert-resolution-info').textContent).toBe('Closed by import');
  });

  it('renders nothing without a note or automatic reason', () => {
    const { container } = render(<AlertResolutionInfo resolvedBy="u" resolutionReason="manual" />);
    expect(container.textContent).toBe('');
  });
});

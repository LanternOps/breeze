import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { MaintenanceWindowSelect } from './MaintenanceWindowPicker';

it('says what happens to a device that is off during the window, also to a screen reader', () => {
  render(<MaintenanceWindowSelect windows={[]} value="" onChange={vi.fn()} />);
  expect(screen.getByTestId('deployment-window-select')).toHaveAccessibleDescription(
    /Devices that are off then install when they come back, up to 7 days later\./,
  );
});

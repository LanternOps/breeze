import '@/lib/i18n';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/mfaStepUp', () => ({
  mintStepUpGrant: vi.fn(),
  StepUpMintError: class StepUpMintError extends Error {},
}));

import ReattachDeviceDialog from './ReattachDeviceDialog';
import { candidatesView, reattachCandidate } from './__tests__/reattachFixtures';

it('is no higher than the window and scrolls inside', () => {
  render(
    <ReattachDeviceDialog
      open
      source={candidatesView().source}
      candidate={reattachCandidate()}
      onClose={vi.fn()}
      onRequested={vi.fn()}
    />,
  );
  expect(screen.getByRole('dialog')).toHaveClass('max-h-[90vh]', 'overflow-y-auto');
});

import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import AutomationRunHistory from './AutomationRunHistory';

function Host() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Runs</button>
      <AutomationRunHistory runs={[]} automationName="Nightly cleanup" isOpen={open} onClose={() => setOpen(false)} />
    </>
  );
}

describe('the window with the runs of a job', () => {
  const open = () => {
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'Runs' });
    opener.focus();
    fireEvent.click(opener);
    return opener;
  };
  const dialog = () => screen.getByRole('dialog', { name: 'Run History' });

  it('takes the focus, closes with Escape and gives the focus back', async () => {
    const opener = open();
    expect(dialog()).toHaveTextContent('Nightly cleanup');
    await waitFor(() => expect(dialog()).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('has a button named Close', () => {
    open();
    dialog();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Nightly cleanup')).toBeNull();
  });
});

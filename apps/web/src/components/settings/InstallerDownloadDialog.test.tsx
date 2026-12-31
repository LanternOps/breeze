import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import InstallerDownloadDialog, { type InstallerDownloadTarget } from './InstallerDownloadDialog';

const target: InstallerDownloadTarget = { keyId: 'k-1', keyName: 'Prod key', platform: 'windows', remainingUses: 5 };

function Host({ downloading = false }: { downloading?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Download</button>
      <InstallerDownloadDialog target={open ? target : null} downloading={downloading} onCancel={() => setOpen(false)} onConfirm={vi.fn()} />
    </>
  );
}

async function open(downloading = false) {
  render(<Host downloading={downloading} />);
  const opener = screen.getByRole('button', { name: 'Download' });
  opener.focus();
  fireEvent.click(opener);
  const count = await screen.findByTestId('installer-device-count');
  await waitFor(() => expect(count).toHaveFocus());
  return { opener, count, dialog: screen.getByRole('dialog') };
}

describe('the window that asks for the number of devices', () => {
  it('starts in the number, and Escape brings the focus back to the button that opened it', async () => {
    const { opener, dialog } = await open();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });

  it('a click beside it asks before a typed number is lost', async () => {
    const { count, dialog } = await open();
    fireEvent.change(count, { target: { value: '3' } });
    fireEvent.click(dialog.parentElement!);
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(count).toHaveValue(3);
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('installer-device-count')).toBeNull());
  });

  it('stays while the installer is being made', async () => {
    const { dialog } = await open(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByTestId('installer-device-count')).toBeInTheDocument();
  });
});

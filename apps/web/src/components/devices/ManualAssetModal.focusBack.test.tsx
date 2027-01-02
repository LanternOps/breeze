/** Saving or linking draws the list behind the window anew: the button that opened the window is gone when it closes. */
import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ManualAssetModal from './ManualAssetModal';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./ManualAssetLinkPicker', () => ({
  ManualAssetLinkPicker: ({ kind, onLink }: { kind: string; onLink(id: string): void }) => (
    <button type="button" data-testid={`link-${kind}`} onClick={() => onLink('dev-9')}>Link</button>
  ),
}));

const asset = (id: string) => ({ id, deviceClass: 'manual', hostname: id, displayName: id, orgId: 'org-1', siteId: 'site-1', tags: [] }) as unknown as Device;
/** What the list shows once it was read again, and the moment it is there. */
let after: string[];
let read: () => void;
let linked: Partial<Device>;

function Page() {
  const [rows, setRows] = useState<string[] | null>(['spare-1', 'spare-2']);
  const [version, setVersion] = useState(0);
  const [edited, setEdited] = useState<Device | null>(null);
  read = () => setRows(after);
  return (
    <div data-testid="page">
      <h1>Devices</h1>
      <div data-testid="around">
        <section key={version}>
          <input type="search" aria-label="Search" />
          {rows?.map((id) => (
            <div key={id} data-focus-row={`manual:${id}`}>
              <input type="checkbox" aria-label={`Select ${id}`} />
              <span data-name-cell><button type="button" onClick={() => setEdited({ ...asset(id), ...linked })}>{id}</button></span>
            </div>
          ))}
        </section>
      </div>
      <ManualAssetModal isOpen={edited !== null} onClose={() => setEdited(null)} onSaved={() => { setVersion((v) => v + 1); setRows(null); }}
        organizationId="org-1" orgs={[{ id: 'org-1', name: 'Example Org' }]} sites={[{ id: 'site-1', name: 'HQ', orgId: 'org-1' }]}
        existing={edited} linkableDevices={[]} />
    </div>
  );
}

const frame = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
async function openByKeyboard() {
  const user = userEvent.setup();
  render(<Page />);
  screen.getByRole('button', { name: 'spare-2' }).focus();
  await user.keyboard('{Enter}');
  await frame();
  expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  return user;
}
const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

beforeEach(() => {
  after = ['spare-1', 'spare-2'];
  linked = {};
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    ({ ok: true, status: 200, statusText: '', json: async () => (String(url).includes('/contacts') ? { data: [] } : { id: 'spare-2' }) }) as unknown as Response);
});

describe('the focus after the window of a manual asset', () => {
  it.each(['manual-asset-submit', 'link-device'])('waits on the list and goes to the row when it is drawn again (%s)', async (button) => {
    const user = await openByKeyboard();
    screen.getByTestId(button).focus();
    await user.keyboard('{Enter}');
    await gone();
    await waitFor(() => expect(screen.getByTestId('around')).toHaveFocus());
    expect(screen.getByRole('group', { name: 'Devices & Assets' })).toHaveFocus();
    act(read);
    await waitFor(() => expect(screen.getByRole('button', { name: 'spare-2' })).toHaveFocus());
    expect(screen.getByTestId('around')).not.toHaveAttribute('tabindex');
  });

  it('stays on the list when the linked asset is no row of its own any more', async () => {
    const user = await openByKeyboard();
    screen.getByTestId('link-device').focus();
    await user.keyboard('{Enter}');
    await gone();
    after = ['spare-1'];
    act(read);
    await frame();
    expect(screen.getByTestId('around')).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('searchbox')).toHaveFocus();
  });

  it('is not taken from a person who went on before the rows came', async () => {
    const user = await openByKeyboard();
    screen.getByTestId('link-device').focus();
    await user.keyboard('{Enter}');
    await gone();
    await user.tab();
    act(read);
    await frame();
    expect(screen.getByRole('searchbox')).toHaveFocus();
  });

  it('does not pull the page back to the row after the person scrolled on', async () => {
    const user = await openByKeyboard();
    screen.getByTestId('link-device').focus();
    await user.keyboard('{Enter}');
    await gone();
    screen.getByTestId('around').dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    act(read);
    await frame();
    expect(screen.getByTestId('around')).toHaveFocus();
  });

  it('comes back after Unlink too, where the window stays open and is closed later', async () => {
    linked = { linkedDeviceId: 'dev-9' } as Partial<Device>;
    const user = await openByKeyboard();
    screen.getByTestId('manual-asset-unlink-button').focus();
    await user.keyboard('{Enter}');
    await frame();
    act(read);
    await user.keyboard('{Escape}');
    await gone();
    await waitFor(() => expect(screen.getByRole('button', { name: 'spare-2' })).toHaveFocus());
  });

  it('Escape without a change gives it back to the button, as before', async () => {
    const user = await openByKeyboard();
    await user.keyboard('{Escape}');
    await gone();
    expect(screen.getByRole('button', { name: 'spare-2' })).toHaveFocus();
  });
});

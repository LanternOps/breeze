import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import CommandPalette from './CommandPalette';
import { dialogInHash } from '../devices/devicesDialogHash';
import { useAuthStore } from '../../stores/auth';
import { useUiStore } from '../../stores/uiStore';
import { i18n } from '../../lib/i18n';

const signIn = (...permissions: Array<{ resource: string; action: string }>) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'a@b.c', name: 'A', permissions } } as never);
const openPalette = () => {
  render(<CommandPalette />);
  act(() => { useUiStore.getState().openCommandPalette(); });
};
const newDevice = () => screen.queryByRole('button', { name: /New device/ });

beforeEach(async () => {
  localStorage.clear();
  navigateToMock.mockClear();
  useUiStore.setState({ isCommandPaletteOpen: false });
  window.history.replaceState(null, '', '/');
  signIn({ resource: 'organizations', action: 'write' });
  await i18n.changeLanguage('en');
});

describe('"New device" in the palette', () => {
  it('opens the dialog of the Devices page from another page', () => {
    openPalette();
    fireEvent.click(newDevice()!);
    expect(navigateToMock).toHaveBeenCalledWith('/devices#add-device');
    expect(dialogInHash('#add-device')).toBe('add-device');
  });

  it('opens it on the Devices page itself, over the list as it is filtered', () => {
    window.history.replaceState(null, '', '/devices#filters=abc&page=3');
    openPalette();
    fireEvent.click(newDevice()!);
    expect(navigateToMock).not.toHaveBeenCalled();
    expect(dialogInHash(window.location.hash)).toBe('add-device');
    expect(window.location.hash).toBe('#add-device&filters=abc&page=3');
    // Without a state the router would ignore Back onto this entry.
    expect(window.history.state).not.toBeNull();
  });

  it('is not offered to someone for whom that page opens no dialog', () => {
    signIn({ resource: 'devices', action: 'read' });
    openPalette();
    expect(screen.getByRole('button', { name: /Keyboard shortcuts/ })).toBeInTheDocument();
    expect(newDevice()).toBeNull();
  });
});

// "Run script" opens the list of scripts, "Alert rules" the configuration policies.
describe.each([
  ['Run script', 'scripts'],
  ['Alert rules', 'devices'],
])('"%s" in the palette', (name, resource) => {
  const action = () => screen.queryByRole('button', { name: new RegExp(name) });

  it(`is offered with ${resource}:read`, () => {
    signIn({ resource, action: 'read' });
    openPalette();
    expect(action()).toBeInTheDocument();
  });

  it('is not offered without it', () => {
    signIn({ resource: 'alerts', action: 'read' });
    openPalette();
    expect(screen.getByRole('button', { name: /Keyboard shortcuts/ })).toBeInTheDocument();
    expect(action()).toBeNull();
  });
});

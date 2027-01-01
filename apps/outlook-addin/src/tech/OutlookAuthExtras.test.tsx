import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OutlookAuthExtras } from './OutlookAuthExtras';
import * as core from '@breeze/office-addin-core';
import * as api from './api';

vi.mock('@breeze/office-addin-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/office-addin-core')>();
  return {
    ...actual,
    getEntraTokenSilent: vi.fn(async () => 'entra-tok'),
    getEntraTokenInteractive: vi.fn(async () => 'entra-tok'),
    signIn: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  core.__resetSessionForTests();
  vi.restoreAllMocks();
});

async function openAndBind(): Promise<void> {
  fireEvent.click(screen.getByTestId('technician-signin-link'));
  await waitFor(() => expect(screen.getByTestId('bind-email')).toBeTruthy());
  fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
  fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
  fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('bind-own-account'));
  fireEvent.click(screen.getByTestId('bind-submit'));
}

describe('OutlookAuthExtras', () => {
  it('starts as a low-key "Technician sign-in" link, not the bind form', async () => {
    render(<OutlookAuthExtras onSessionReady={vi.fn()} />);
    expect(screen.getByTestId('technician-signin-link')).toBeTruthy();
    expect(screen.queryByTestId('bind-email')).toBeNull();
  });

  it('opens BindFlow on click, and on successful bind fires a fresh silent signIn against the office-addin exchange path, then onSessionReady', async () => {
    vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    const signInMock = core.signIn as unknown as ReturnType<typeof vi.fn>;
    signInMock.mockResolvedValue({
      v: 2,
      persona: 'tech',
      sessionToken: 'tech-tok',
      expiresAt: Date.now() + 60_000,
      user: { id: 'u-1', email: 'tech@partner.example', name: 'Tech' },
      partner: { id: 'p-1' },
    });
    const onSessionReady = vi.fn();

    render(<OutlookAuthExtras onSessionReady={onSessionReady} />);
    await openAndBind();

    await waitFor(() => expect(onSessionReady).toHaveBeenCalledTimes(1));
    expect(signInMock).toHaveBeenCalledWith({
      interactive: false,
      exchangePath: '/office-addin/auth/exchange',
    });
  });

  it('falls back to the closed link with an error if the post-bind re-signIn fails, without calling onSessionReady', async () => {
    vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    const signInMock = core.signIn as unknown as ReturnType<typeof vi.fn>;
    signInMock.mockRejectedValue(new Error('exchange down'));
    const onSessionReady = vi.fn();

    render(<OutlookAuthExtras onSessionReady={onSessionReady} />);
    await openAndBind();

    await waitFor(() => expect(screen.getByTestId('technician-resignin-error')).toBeTruthy());
    expect(onSessionReady).not.toHaveBeenCalled();
    expect(screen.getByTestId('technician-signin-link')).toBeTruthy();
  });

  it('after that failure "Try again" only signs in — nothing has to be typed again', async () => {
    const bind = vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    const signInMock = core.signIn as unknown as ReturnType<typeof vi.fn>;
    signInMock.mockReset();
    signInMock.mockRejectedValueOnce(new Error('exchange down'));
    signInMock.mockResolvedValueOnce({ persona: 'tech', user: { id: 'u-1' }, partner: { id: 'p-1' } });
    const onSessionReady = vi.fn();
    render(<OutlookAuthExtras onSessionReady={onSessionReady} />);
    await openAndBind();
    fireEvent.click(await screen.findByTestId('technician-resignin-retry'));
    await waitFor(() => expect(onSessionReady).toHaveBeenCalledTimes(1));
    expect(signInMock.mock.calls[1]![0]).toMatchObject({ interactive: true });
    expect(bind).toHaveBeenCalledTimes(1);
  });

  it('"Back" closes the form and puts the focus on the link', async () => {
    render(<OutlookAuthExtras onSessionReady={vi.fn()} />);
    fireEvent.click(screen.getByTestId('technician-signin-link'));
    await screen.findByTestId('bind-email');
    fireEvent.click(screen.getByTestId('bind-back'));
    expect(screen.queryByTestId('bind-email')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('technician-signin-link'));
  });

  it('the same technician after a re-link keeps the open pane: no remount', async () => {
    sessionStorage.setItem(
      'breeze-office-addin-session-v2',
      JSON.stringify({
        v: 2,
        persona: 'tech',
        sessionToken: '',
        expiresAt: 0,
        user: { id: 'u-1', email: 'tech@example.com', name: 'Tech' },
        partner: { id: 'p-1' },
      }),
    );
    core.__resetSessionForTests();
    vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    const signInMock = core.signIn as unknown as ReturnType<typeof vi.fn>;
    signInMock.mockReset();
    signInMock.mockResolvedValue({ persona: 'tech', user: { id: 'u-1' }, partner: { id: 'p-1' } });
    const onSessionReady = vi.fn();
    render(<OutlookAuthExtras onSessionReady={onSessionReady} />);
    await openAndBind();
    await waitFor(() => expect(signInMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(onSessionReady).not.toHaveBeenCalled();
  });
});

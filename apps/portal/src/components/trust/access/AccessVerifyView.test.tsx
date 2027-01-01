// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const verifyAccess = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trustAccessApi', () => ({ verifyAccess }));
import AccessVerifyView from './AccessVerifyView';

beforeEach(() => {
  verifyAccess.mockReset();
  window.history.replaceState(null, '', '/trust/access/verify#tok123');
});

describe('AccessVerifyView', () => {
  it('clears the fragment before any request and does not POST on mount', () => {
    const spy = vi.spyOn(window.history, 'replaceState');
    render(<AccessVerifyView />);
    expect(spy).toHaveBeenCalledWith(null, '', '/trust/access/verify');
    expect(window.location.hash).toBe('');
    expect(verifyAccess).not.toHaveBeenCalled();
    expect(screen.getByTestId('trust-access-confirm')).toBeInTheDocument();
    spy.mockRestore();
  });

  it('POSTs only on click, with the token; success shows the org', async () => {
    verifyAccess.mockImplementation(async () => {
      expect(window.location.hash).toBe('');
      return { orgName: 'Acme' };
    });
    render(<AccessVerifyView />);
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    await waitFor(() => expect(screen.getByTestId('trust-access-verified')).toHaveTextContent('Request confirmed. Acme will review it.'));
    expect(verifyAccess).toHaveBeenCalledTimes(1);
    expect(verifyAccess).toHaveBeenCalledWith('tok123');
  });

  it('failure shows invalid', async () => {
    verifyAccess.mockResolvedValue(null);
    render(<AccessVerifyView />);
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    await waitFor(() => expect(screen.getByTestId('trust-access-invalid')).toHaveTextContent('This link is invalid or has expired.'));
    expect(screen.getByTestId('trust-access-ask-again')).toHaveTextContent('Ask for the documents again on the trust page.');
    // The API answers the same for a used link, so this may be somebody who is done.
    expect(screen.getByRole('alert')).toHaveTextContent("If you already confirmed, you don't need to do anything.");
    // One alert, so a screen reader hears the problem and the next step together.
    expect(screen.getByRole('alert')).toContainElement(screen.getByTestId('trust-access-ask-again'));
  });

  it('no token in the hash says to open the email again, not that the link expired, and never requests', () => {
    window.history.replaceState(null, '', '/trust/access/verify');
    render(<AccessVerifyView />);
    expect(screen.getByRole('alert')).toHaveTextContent(/^Open the link in your email again\. If you already confirmed, you don't need to do anything\.$/);
    expect(screen.queryByTestId('trust-access-invalid')).toBeNull();
    expect(screen.queryByTestId('trust-access-ask-again')).toBeNull();
    expect(screen.queryByTestId('trust-access-confirm')).toBeNull();
    expect(verifyAccess).not.toHaveBeenCalled();
  });

  it('a newer link opened in the same tab after a refused one can be confirmed', async () => {
    verifyAccess.mockResolvedValueOnce(null).mockResolvedValueOnce({ orgName: 'Acme' });
    render(<AccessVerifyView />);
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    await screen.findByTestId('trust-access-invalid');
    window.history.replaceState(null, '', '/trust/access/verify#tok456');
    fireEvent(window, new HashChangeEvent('hashchange'));
    fireEvent.click(await screen.findByTestId('trust-access-confirm'));
    await screen.findByTestId('trust-access-verified');
    expect(verifyAccess).toHaveBeenLastCalledWith('tok456');
    expect(screen.queryByTestId('trust-access-invalid')).toBeNull();
  });

  it('a late answer for the first link says nothing about the second one', async () => {
    let answer!: (value: null) => void;
    verifyAccess.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<AccessVerifyView />);
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    window.history.replaceState(null, '', '/trust/access/verify#tok456');
    fireEvent(window, new HashChangeEvent('hashchange'));
    await act(async () => { answer(null); });
    expect(screen.queryByTestId('trust-access-invalid')).toBeNull();
    expect(screen.getByTestId('trust-access-confirm')).toBeEnabled();
  });

  it('a transient failure (rate limit, outage) keeps Confirm so the requester can try again on this page', async () => {
    verifyAccess.mockResolvedValueOnce('retry').mockResolvedValueOnce({ orgName: 'Acme' });
    render(<AccessVerifyView />);
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    await waitFor(() => expect(screen.getByTestId('trust-access-retry')).toBeInTheDocument());
    expect(screen.queryByTestId('trust-access-invalid')).toBeNull();
    expect(screen.queryByTestId('trust-access-ask-again')).toBeNull(); // the link still works: no new request needed
    fireEvent.click(screen.getByTestId('trust-access-confirm'));
    await waitFor(() => expect(screen.getByTestId('trust-access-verified')).toBeInTheDocument());
    expect(verifyAccess).toHaveBeenNthCalledWith(2, 'tok123');
  });
});

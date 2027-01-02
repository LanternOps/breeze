import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const navigate = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('astro:transitions/client', () => ({ navigate }));

import { navigateTo } from '@/lib/navigation';
import { confirmLeave } from '@/lib/unsavedWork';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import { useDiscardGuard } from './useDiscardGuard';

const TITLE = 'Discard unsaved changes?';
const QUESTION = `${TITLE} What you entered has not been saved. Closing the window discards it.`;

type Props = Partial<Parameters<typeof useDiscardGuard>[0]> & { dirty: boolean; onSaved?: () => void };

/** A window with the guard. `save` is what such a window does once the answer is there. */
function Window({ onSaved, onClose = () => {}, ...guard }: Props) {
  const { requestClose, discardDialog, release } = useDiscardGuard({ ...guard, onClose });
  return (
    <>
      <button type="button" onClick={requestClose}>close</button>
      <button type="button" onClick={() => { release(); onSaved?.(); }}>save</button>
      {discardDialog}
    </>
  );
}

/** Whether the browser would show its own prompt. */
function browserAsks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('useDiscardGuard and the page', () => {
  let confirm: MockInstance<typeof window.confirm>;
  beforeEach(() => {
    history.replaceState({ index: 0 }, '', '/devices');
    navigate.mockReset().mockResolvedValue(undefined);
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  it('asks the question of the window, once, before a link leaves the page', () => {
    render(<><Window dirty /><a href="/alerts">Alerts</a></>);
    const stays = !fireEvent.click(screen.getByText('Alerts'));
    expect(stays).toBe(true);
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
  });

  it('asks before Back leaves the page', () => {
    history.pushState({ index: 1 }, '', '/scripts');
    render(<Window dirty />);
    history.replaceState({ index: 0 }, '', '/devices');
    window.dispatchEvent(new PopStateEvent('popstate', { state: { index: 0 } }));
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
    expect(location.pathname).toBe('/scripts');
  });

  it('asks before code leaves the page, and before a reload', async () => {
    render(<Window dirty />);
    await expect(navigateTo('/alerts')).resolves.toBe('stayed');
    expect(navigate).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(true);
  });

  it('asks with the words the window has of its own', () => {
    render(<Window dirty question={{ title: 'Close without the key?', message: 'It is shown once.', confirmLabel: 'Close' }} />);
    confirmLeave();
    expect(confirm.mock.calls).toEqual([['Close without the key? It is shown once.']]);
  });

  it('asks while a request is on its way too', () => {
    render(<Window dirty busy />);
    expect(confirmLeave()).toBe(false);
  });

  it('holds nothing without input, and nothing once the window is gone', () => {
    const view = render(<Window dirty={false} />);
    expect(confirmLeave()).toBe(true);
    expect(browserAsks()).toBe(false);
    view.rerender(<Window dirty />);
    expect(browserAsks()).toBe(true);
    view.unmount();
    expect(confirmLeave()).toBe(true);
    expect(browserAsks()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks once when the page registers the same text', () => {
    function Page() {
      useUnsavedGuard(true, 'Leave the page?');
      return <Window dirty />;
    }
    render(<Page />);
    confirmLeave();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('leaves the page to others for a question about something other than closing', () => {
    render(<Window dirty holdsPage={false} />);
    expect(confirmLeave()).toBe(true);
    fireEvent.click(screen.getByText('close'));
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it('does not ask a second time when a confirmed discard leaves the page', () => {
    const onClose = vi.fn(() => void navigateTo('/scripts'));
    render(<Window dirty onClose={onClose} />);
    fireEvent.click(screen.getByText('close'));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    // The full load of a slow answer must not raise the browser's prompt either.
    expect(browserAsks()).toBe(false);
  });

  it('does not ask about text that was just saved, before the window had time to close', () => {
    render(<Window dirty onSaved={() => void navigateTo('/scripts')} />);
    fireEvent.click(screen.getByText('save'));
    expect(confirm).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(false);
  });

  it('asks again for the text that is typed after a save', () => {
    const view = render(<Window dirty />);
    fireEvent.click(screen.getByText('save'));
    view.rerender(<Window dirty />);
    expect(confirmLeave()).toBe(true);
    view.rerender(<Window dirty={false} />);
    view.rerender(<Window dirty />);
    expect(confirmLeave()).toBe(false);
  });
});

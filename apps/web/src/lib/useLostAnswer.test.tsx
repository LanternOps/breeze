import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { HELD_BUTTON, LostAnswerFields, LostAnswerNotice, heldBy } from '../components/shared/LostAnswerNotice';
import { runLogoutHooks } from '../stores/logoutHooks';
import { ReadRefusedError } from './outcomeCheck';
import { ActionError } from './runAction';
import { isLostAnswer, useLostAnswer, type LookForIt } from './useLostAnswer';

vi.mock('./lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));

const look = vi.fn<LookForIt>();
const found = vi.fn();

function Form() {
  const lost = useLostAnswer();
  return (
    <>
      <LostAnswerNotice lost={lost} id="notice" />
      <button type="button" className={HELD_BUTTON} {...heldBy(lost, 'notice')} onClick={() => { if (!lost.waiting) lost.begin(look); }}>Save</button>
      <button type="button" onClick={lost.clear}>Close</button>
    </>
  );
}
const save = () => screen.getByRole('button', { name: 'Save' });
const notice = () => screen.queryByTestId('lost-answer');
const settle = () => act(async () => {});

describe('useLostAnswer', () => {
  beforeEach(() => { vi.resetAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it('holds the button while the list is read, says why, and gives it back when it is not there', async () => {
    let answer!: (value: null) => void;
    look.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<Form />);
    await userEvent.click(save());
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(save()).toBeEnabled();
    expect(save()).toHaveAccessibleDescription(/not known whether this was saved/);
    await userEvent.click(save());
    expect(look).toHaveBeenCalledTimes(1);
    look.mockResolvedValue(null);
    await act(async () => answer(null));
    await waitFor(() => expect(save()).not.toHaveAttribute('aria-disabled'));
    expect(save()).not.toHaveAttribute('aria-disabled');
    expect(notice()).toHaveTextContent(/is not in the list/);
  });

  it('does what is to be done when it is there, and says nothing itself', async () => {
    look.mockResolvedValue(found);
    render(<Form />);
    await userEvent.click(save());
    await settle();
    expect(found).toHaveBeenCalledTimes(1);
    expect(notice()).toBeNull();
  });

  it.each([
    ['the browser is online again', () => window.dispatchEvent(new Event('online'))],
    ['the person comes back to the window', () => window.dispatchEvent(new Event('focus'))],
    ['Retry is pressed', () => screen.getByTestId('lost-answer-retry').click()],
  ])('a read that failed holds the button, and is repeated when %s', async (_when, happens) => {
    look.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(found);
    render(<Form />);
    await userEvent.click(save());
    await settle();
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(notice()).toHaveTextContent(/could not be read/);
    await act(async () => { happens(); });
    expect(look).toHaveBeenCalledTimes(2);
    expect(found).toHaveBeenCalledTimes(1);
  });

  describe('a read that failed', () => {
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const failOnce = async () => {
      vi.useFakeTimers();
      look.mockRejectedValue(new Error('502'));
      const view = render(<Form />);
      fireEvent.click(save());
      await wait(0);
      expect(notice()).toHaveTextContent(/could not be read/);
      look.mockClear();
      return view;
    };
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('is repeated every 15 seconds, and frees the button', async () => {
      await failOnce();
      await wait(14_900);
      expect(look).not.toHaveBeenCalled();
      look.mockResolvedValue(null);
      await wait(200);
      expect(look).toHaveBeenCalledTimes(1);
      expect(save()).not.toHaveAttribute('aria-disabled');
      await wait(60_000);
      expect(look).toHaveBeenCalledTimes(1);
    });

    it('that fails again changes nothing in the page, so a screen reader stays silent', async () => {
      await failOnce();
      const changes = vi.fn();
      const observer = new MutationObserver(changes);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      await wait(45_500);
      observer.disconnect();
      expect(look).toHaveBeenCalledTimes(3);
      expect(changes).not.toHaveBeenCalled();
    });

    it('is not repeated while the window is hidden, after the form was closed, or while a read is under way', async () => {
      const { unmount } = await failOnce();
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await wait(31_000);
      expect(look).not.toHaveBeenCalled();
      visible.mockReturnValue('visible');
      look.mockReturnValue(new Promise(() => {}));
      await wait(60_000);
      expect(look).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      await wait(60_000);
      unmount();
      await wait(60_000);
      expect(look).toHaveBeenCalledTimes(1);
    });
  });

  describe('the fields', () => {
    function Typed() {
      const lost = useLostAnswer();
      return (
        <form onSubmit={(event) => { event.preventDefault(); lost.begin(look); }}>
          <LostAnswerFields lost={lost} content={() => null} noticeId="notice"><input aria-label="Name" /></LostAnswerFields>
          <LostAnswerNotice lost={lost} id="notice" />
          <button type="button">Cancel</button>
        </form>
      );
    }
    const field = () => screen.getByLabelText('Name');
    const enter = async () => { field().focus(); fireEvent.submit(field().closest('form')!); await settle(); };

    it('are locked while it waits, the focus goes to Retry, and comes back with them', async () => {
      look.mockRejectedValue(new Error('offline'));
      render(<Typed />);
      expect(field()).toBeEnabled();
      await enter();
      expect(field()).toBeDisabled();
      expect(screen.getByTestId('lost-answer-retry')).toHaveFocus();
      expect(screen.getByText('Cancel')).toBeEnabled();
      look.mockResolvedValue(null);
      fireEvent.click(screen.getByTestId('lost-answer-retry'));
      await settle();
      expect(field()).toBeEnabled();
      expect(field()).toHaveFocus();
    });

    it('take no focus from where the person went meanwhile', async () => {
      let fail!: () => void;
      look.mockReturnValue(new Promise((_, reject) => { fail = () => reject(new Error('offline')); }));
      render(<Typed />);
      await enter();
      screen.getByText('Cancel').focus();
      await act(async () => fail());
      look.mockResolvedValue(null);
      await act(async () => { window.dispatchEvent(new Event('online')); });
      expect(field()).toBeEnabled();
      expect(screen.getByText('Cancel')).toHaveFocus();
    });
  });

  describe('a form that is closed', () => {
    const closed = vi.fn();
    function Closing() {
      const lost = useLostAnswer();
      return (
        <>
          <LostAnswerNotice lost={lost} id="notice" />
          <button type="button" onClick={() => lost.begin(look, closed)}>Lose</button>
          <button type="button" onClick={lost.clear}>Close</button>
        </>
      );
    }
    const close = () => fireEvent.click(screen.getByText('Close'));
    const loseIt = async () => { const view = render(<Closing />); fireEvent.click(screen.getByText('Lose')); await settle(); return view; };

    it('while the list is read or could not be read: the page is told, once', async () => {
      look.mockRejectedValue(new Error('offline'));
      const { unmount } = await loseIt();
      close();
      close();
      unmount();
      expect(closed).toHaveBeenCalledTimes(1);
    });

    it('by leaving the page: the page is told as well', async () => {
      look.mockReturnValue(new Promise(() => {}));
      const { unmount } = await loseIt();
      unmount();
      expect(closed).toHaveBeenCalledTimes(1);
    });

    it('by a sign-out: nothing is read or said, it is not for the next person', async () => {
      look.mockRejectedValue(new Error('offline'));
      const { unmount } = await loseIt();
      look.mockClear();
      runLogoutHooks();
      await act(async () => { window.dispatchEvent(new Event('online')); });
      unmount();
      expect(look).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
    });

    it('once it is known: nothing is said', async () => {
      look.mockResolvedValue(null);
      const { unmount } = await loseIt();
      await waitFor(() => expect(notice()).toHaveTextContent(/is not in the list/));
      close();
      unmount();
      look.mockResolvedValue(found);
      await loseIt();
      await waitFor(() => expect(found).toHaveBeenCalled());
      close();
      expect(closed).not.toHaveBeenCalled();
    });
  });

  describe('a press once it was not in the list', () => {
    const send = vi.fn();
    let current: LookForIt = look;
    beforeEach(() => { current = look; });
    function Press() {
      const lost = useLostAnswer();
      return (
        <>
          <LostAnswerNotice lost={lost} id="notice" />
          <button type="button" onClick={() => lost.begin(current)}>Lose</button>
          <button type="button" {...heldBy(lost, 'notice')} onClick={() => void lost.press(send)}>Save</button>
        </>
      );
    }
    const loseIt = async () => {
      look.mockResolvedValue(null);
      render(<Press />);
      fireEvent.click(screen.getByText('Lose'));
      await waitFor(() => expect(notice()).toHaveTextContent(/is not in the list yet/));
      look.mockClear();
    };

    it('sends at once when nothing was lost', () => {
      render(<Press />);
      fireEvent.click(save());
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('a list that may not be read holds the button no longer, and the next press sends', async () => {
      look.mockRejectedValue(new ReadRefusedError('403'));
      render(<Press />);
      fireEvent.click(screen.getByText('Lose'));
      await settle();
      expect(save()).not.toHaveAttribute('aria-disabled');
      fireEvent.click(save());
      await settle();
      expect(send).toHaveBeenCalledTimes(1);
      expect(look).toHaveBeenCalledTimes(1);
    });

    it('looks once more first, and sends when it is still not there', async () => {
      await loseIt();
      fireEvent.click(save());
      fireEvent.click(save());
      expect(save()).toHaveAttribute('aria-disabled', 'true');
      expect(send).not.toHaveBeenCalled();
      await settle();
      expect(look).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(notice()).toBeNull();
    });

    it('sends nothing when it is there by now', async () => {
      await loseIt();
      look.mockResolvedValue(found);
      fireEvent.click(save());
      await settle();
      expect(found).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    it('sends nothing while the list cannot be read', async () => {
      await loseIt();
      look.mockRejectedValue(new Error('offline'));
      fireEvent.click(save());
      await settle();
      expect(notice()).toHaveTextContent(/could not be read/);
      expect(save()).toHaveAttribute('aria-disabled', 'true');
      expect(send).not.toHaveBeenCalled();
    });

    it('keeps looking for the first one after a second answer was lost', async () => {
      await loseIt();
      fireEvent.click(save());
      await settle();
      look.mockResolvedValue(found);
      current = vi.fn<LookForIt>().mockResolvedValue(null);
      fireEvent.click(screen.getByText('Lose'));
      await settle();
      expect(found).toHaveBeenCalledTimes(1);
    });
  });

  it('reads nothing by itself once the person decides', async () => {
    look.mockResolvedValue(null);
    render(<Form />);
    await userEvent.click(save());
    await waitFor(() => expect(notice()).toHaveTextContent(/is not in the list/));
    look.mockClear();
    await act(async () => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
    expect(look).not.toHaveBeenCalled();
  });

  it('looks a second time before it says "not there": a slow server writes the row after the first look', async () => {
    look.mockResolvedValueOnce(null).mockResolvedValue(found);
    render(<Form />);
    await userEvent.click(save());
    await waitFor(() => expect(found).toHaveBeenCalledTimes(1));
    expect(look).toHaveBeenCalledTimes(2);
    expect(notice()).toBeNull();
  });

  it('an answer that arrives after the form was closed does nothing', async () => {
    let answer!: (value: () => void) => void;
    look.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<Form />);
    await userEvent.click(save());
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => answer(found));
    expect(found).not.toHaveBeenCalled();
    expect(notice()).toBeNull();
  });

  it('tells a lost answer from a refusal', () => {
    expect([0, 502, 500].map((status) => isLostAnswer(new ActionError('x', status)))).toEqual([true, true, true]);
    expect([400, 401, 409].map((status) => isLostAnswer(new ActionError('x', status)))).toEqual([false, false, false]);
  });
});

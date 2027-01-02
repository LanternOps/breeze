// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prep = vi.hoisted(() => ({ prepareImage: vi.fn() }));
vi.mock('./imagePrep', async (orig) => ({ ...(await orig<typeof import('./imagePrep')>()), prepareImage: prep.prepareImage }));
const cap = vi.hoisted(() => ({ captureAvailable: vi.fn(), captureScreen: vi.fn() }));
vi.mock('./screenCapture', () => cap);

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import type { PreparedImage } from './imagePrep';
import type { CaptureResult } from './screenCapture';
import { ScreenshotPicker } from './ScreenshotPicker';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;
const prepared = (): PreparedImage => ({ blob: new Blob(['p'], { type: 'image/png' }), contentType: 'image/png', width: 10, height: 10 });
const captured = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: 'image/png' });
const settle = () => act(async () => {});
const STATUS = 'Choose what to capture. Press Esc to cancel.';
const BUSY = 'A screenshot is already being taken.';
const FAILED = 'The screenshot could not be taken. You can paste one or add a file instead.';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function picker(props: Partial<Parameters<typeof ScreenshotPicker>[0]> = {}) {
  return render(wrap(<ScreenshotPicker attached={null} onAttach={vi.fn()} onRemove={vi.fn()} {...props} />));
}

beforeEach(() => {
  act(() => setUiContext({ locale: 'en' }));
  prep.prepareImage.mockReset().mockImplementation(async () => prepared());
  cap.captureAvailable.mockReset().mockResolvedValue(true);
  cap.captureScreen.mockReset();
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:p'), revokeObjectURL: vi.fn() });
});

describe('the Capture screen button', () => {
  it('is shown beside the file link when capture is available', async () => {
    picker();
    await settle();
    const button = screen.getByRole('button', { name: 'Capture screen' });
    expect(button.tagName).toBe('BUTTON');
    expect(button).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add a screenshot' })).toBeInTheDocument();
  });

  it('is absent when the probe says capture is unavailable', async () => {
    cap.captureAvailable.mockResolvedValue(false);
    picker();
    await settle();
    expect(screen.queryByRole('button', { name: 'Capture screen' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a screenshot' })).toBeInTheDocument();
  });

  it('is disabled while the message is sending', async () => {
    picker({ disabled: true });
    await settle();
    expect(screen.getByRole('button', { name: 'Capture screen' })).toBeDisabled();
  });

  it('says what to do while the desktop dialog is open, and is disabled until it ends', async () => {
    const answer = deferred<CaptureResult>();
    cap.captureScreen.mockReturnValue(answer.promise);
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent(STATUS);
    expect(screen.getByText(STATUS, { selector: ':not([role="status"])' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Capture screen' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add a screenshot' })).toBeDisabled();
    await act(async () => answer.resolve({ outcome: 'cancelled' }));
  });
});

describe('what the capture brings back', () => {
  it('an image goes through the same preparation as a pasted one, then to the preview; focus moves to Attach', async () => {
    const file = captured();
    cap.captureScreen.mockResolvedValue({ outcome: 'image', file });
    const onAttach = vi.fn();
    picker({ onAttach });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(prep.prepareImage).toHaveBeenCalledTimes(1);
    expect(prep.prepareImage).toHaveBeenCalledWith(file);
    expect(screen.getByRole('img', { name: 'Screenshot to attach' })).toBeInTheDocument();
    expect(screen.getByText('Review the screenshot before sending it to your IT team.')).toBeInTheDocument();
    const attach = screen.getByRole('button', { name: 'Attach' });
    expect(document.activeElement).toBe(attach);
    expect(onAttach).not.toHaveBeenCalled();
    fireEvent.click(attach);
    expect(onAttach).toHaveBeenCalledWith(prepared());
  });

  it('cancelled returns to the empty state silently, with focus on Capture screen', async () => {
    cap.captureScreen.mockResolvedValue({ outcome: 'cancelled' });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(prep.prepareImage).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Capture screen' }));
  });

  it('busy says politely that a screenshot is already being taken', async () => {
    cap.captureScreen.mockResolvedValue({ outcome: 'busy' });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(BUSY);
    expect(screen.getByText(BUSY, { selector: ':not([role="status"])' })).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Capture screen' }));
  });

  it('the busy line goes once the next capture starts', async () => {
    cap.captureScreen.mockResolvedValueOnce({ outcome: 'busy' }).mockResolvedValueOnce({ outcome: 'cancelled' });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.queryByText(BUSY)).toBeNull();
  });

  it('failed says so and offers the other ways; the probe runs again', async () => {
    cap.captureScreen.mockResolvedValue({ outcome: 'failed' });
    picker();
    await settle();
    expect(cap.captureAvailable).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
    expect(cap.captureAvailable).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Capture screen' }));
    // A paste afterwards clears the line.
    cap.captureScreen.mockResolvedValue({ outcome: 'cancelled' });
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('failed keeps focus on the file link when the probe now says unavailable', async () => {
    cap.captureScreen.mockResolvedValue({ outcome: 'failed' });
    picker();
    await settle();
    cap.captureAvailable.mockResolvedValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(FAILED);
    expect(screen.queryByRole('button', { name: 'Capture screen' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add a screenshot' }));
  });

  it('unavailable hides the button without a message', async () => {
    cap.captureScreen.mockResolvedValue({ outcome: 'unavailable' });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Capture screen' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add a screenshot' }));
  });

  it('an image that cannot be prepared shows the usual preparation error', async () => {
    const { ImagePrepFailure } = await import('./imagePrep');
    prep.prepareImage.mockRejectedValue(new ImagePrepFailure('dimensions_too_large'));
    cap.captureScreen.mockResolvedValue({ outcome: 'image', file: captured() });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('This picture is too big to send. Try a smaller screenshot.');
  });

  it('a result that arrives after the picker has gone is discarded', async () => {
    const answer = deferred<CaptureResult>();
    cap.captureScreen.mockReturnValue(answer.promise);
    const view = picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    view.unmount();
    await act(async () => answer.resolve({ outcome: 'image', file: captured() }));
    expect(prep.prepareImage).not.toHaveBeenCalled();
  });

  it('a result that arrives after the picker was disabled for sending is discarded', async () => {
    const answer = deferred<CaptureResult>();
    cap.captureScreen.mockReturnValue(answer.promise);
    const onAttach = vi.fn();
    const view = picker({ onAttach });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    view.rerender(wrap(<ScreenshotPicker attached={null} onAttach={onAttach} onRemove={vi.fn()} disabled />));
    await act(async () => answer.resolve({ outcome: 'image', file: captured() }));
    expect(prep.prepareImage).not.toHaveBeenCalled();
  });

  it('a paste while the desktop dialog is open is ignored; the capture result is the one shown', async () => {
    const answer = deferred<CaptureResult>();
    cap.captureScreen.mockReturnValue(answer.promise);
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    const pasted = new File([new Uint8Array([0x89])], 'p.png', { type: 'image/png' });
    Object.defineProperty(event, 'clipboardData', {
      value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }], files: [pasted] },
    });
    act(() => {
      document.body.dispatchEvent(event);
    });
    await settle();
    expect(prep.prepareImage).not.toHaveBeenCalled();
    const file = captured();
    await act(async () => answer.resolve({ outcome: 'image', file }));
    await settle();
    expect(prep.prepareImage).toHaveBeenCalledTimes(1);
    expect(prep.prepareImage).toHaveBeenCalledWith(file);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Attach' }));
  });

  it('an image that cannot be prepared returns focus to Capture screen', async () => {
    const { ImagePrepFailure } = await import('./imagePrep');
    prep.prepareImage.mockRejectedValue(new ImagePrepFailure('unreadable'));
    cap.captureScreen.mockResolvedValue({ outcome: 'image', file: captured() });
    picker();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screen' }));
    await settle();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Capture screen' }));
  });
});


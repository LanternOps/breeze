// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prep = vi.hoisted(() => ({ prepareImage: vi.fn() }));
vi.mock('./imagePrep', async (orig) => ({ ...(await orig<typeof import('./imagePrep')>()), prepareImage: prep.prepareImage }));

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ImagePrepFailure, type PreparedImage } from './imagePrep';
import { ScreenshotPicker } from './ScreenshotPicker';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;

const prepared = (name = 'p'): PreparedImage => ({
  blob: new Blob([name], { type: 'image/png' }),
  contentType: 'image/png',
  width: 10,
  height: 10,
});
const pngFile = () => new File([new Uint8Array([0x89, 0x50])], 'shot.png', { type: 'image/png' });
const textFile = () => new File(['hello'], 'notes.txt', { type: 'text/plain' });

function paste(items: Array<{ kind: string; type: string; file?: File; text?: string }>) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: items.map((i) => ({ kind: i.kind, type: i.type, getAsFile: () => i.file ?? null })),
      files: items.filter((i) => i.file).map((i) => i.file),
    },
  });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
}

function drop(files: File[]) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
}

const settle = () => act(async () => {});

let urls: { create: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };
beforeEach(() => {
  act(() => setUiContext({ locale: 'en' }));
  prep.prepareImage.mockReset().mockImplementation(async () => prepared());
  let n = 0;
  urls = { create: vi.fn(() => `blob:preview-${++n}`), revoke: vi.fn() };
  Object.assign(URL, { createObjectURL: urls.create, revokeObjectURL: urls.revoke });
});
afterEach(() => vi.restoreAllMocks());

function setup(attached: PreparedImage | null = null) {
  const onAttach = vi.fn();
  const onRemove = vi.fn();
  const view = render(wrap(<ScreenshotPicker attached={attached} onAttach={onAttach} onRemove={onRemove} />));
  return { onAttach, onRemove, ...view };
}

describe('ScreenshotPicker', () => {
  it('pasting an image opens the preview and nothing is attached until Attach is pressed', async () => {
    const { onAttach } = setup();
    const event = paste([{ kind: 'file', type: 'image/png', file: pngFile() }]);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByRole('img', { name: 'Screenshot to attach' })).toHaveAttribute('src', 'blob:preview-1');
    expect(screen.getByRole('status')).toHaveTextContent('Check the screenshot, then attach it or remove it.');
    expect(screen.getByText('The technician and other Northwind IT staff can see this screenshot.')).toBeInTheDocument();
    expect(onAttach).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    expect(onAttach).toHaveBeenCalledWith(prepared());
  });

  it('Remove drops the preview without attaching and revokes its URL', async () => {
    const { onAttach } = setup();
    paste([{ kind: 'file', type: 'image/png', file: pngFile() }]);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('img')).toBeNull();
    expect(onAttach).not.toHaveBeenCalled();
    expect(urls.revoke).toHaveBeenCalledWith('blob:preview-1');
    expect(screen.getByRole('status')).toHaveTextContent('Screenshot removed.');
  });

  it('pasting text is left to the text box', async () => {
    setup();
    const event = paste([{ kind: 'string', type: 'text/plain' }]);
    await settle();
    expect(event.defaultPrevented).toBe(false);
    expect(prep.prepareImage).not.toHaveBeenCalled();
  });

  it('dropping a text file is ignored', async () => {
    setup();
    drop([textFile()]);
    await settle();
    expect(prep.prepareImage).not.toHaveBeenCalled();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('dropping an image opens the preview', async () => {
    setup();
    const event = drop([textFile(), pngFile()]);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(prep.prepareImage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img', { name: 'Screenshot to attach' })).toBeInTheDocument();
  });

  it('the picker takes an image drop first and stops it there; other drops go on to the page', async () => {
    const seen = vi.fn();
    window.addEventListener('drop', seen);
    setup();
    drop([pngFile()]);
    await settle();
    expect(seen).not.toHaveBeenCalled();
    drop([textFile()]);
    await settle();
    expect(seen).toHaveBeenCalledTimes(1);
    window.removeEventListener('drop', seen);
  });

  it('a dropped file that is not an image by its bytes is ignored quietly', async () => {
    prep.prepareImage.mockRejectedValueOnce(new ImagePrepFailure('not_image'));
    setup();
    drop([new File(['x'], 'odd', { type: '' })]);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('the file button opens a picker for PNG, JPEG and WebP', async () => {
    const { container } = setup();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('image/png,image/jpeg,image/webp');
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Add a screenshot' }));
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [pngFile()] } });
    await settle();
    expect(screen.getByRole('img', { name: 'Screenshot to attach' })).toBeInTheDocument();
  });

  it('a chosen file that cannot be sent says why', async () => {
    prep.prepareImage.mockRejectedValueOnce(new ImagePrepFailure('dimensions_too_large'));
    const { container } = setup();
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [pngFile()] } });
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('This picture is too big to send. Try a smaller screenshot.');
  });

  it('one image per message: a second one is not taken, and the person is told why', async () => {
    setup();
    paste([{ kind: 'file', type: 'image/png', file: pngFile() }]);
    await settle();
    paste([{ kind: 'file', type: 'image/png', file: pngFile() }]);
    await settle();
    expect(prep.prepareImage).toHaveBeenCalledTimes(1);
    expect(screen.getByText('You can attach one screenshot to each message. Remove this one to choose another.')).toBeInTheDocument();
  });

  it('shows an attached image with Remove, and revokes its URL on unmount', async () => {
    const { onRemove, unmount } = setup(prepared('attached'));
    expect(screen.getByRole('img', { name: 'Screenshot to attach' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Attach' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalled();
    unmount();
    expect(urls.revoke).toHaveBeenCalledWith('blob:preview-1');
  });

  it('a disabled picker takes no paste', async () => {
    render(wrap(<ScreenshotPicker attached={null} onAttach={vi.fn()} onRemove={vi.fn()} disabled />));
    paste([{ kind: 'file', type: 'image/png', file: pngFile() }]);
    await settle();
    expect(prep.prepareImage).not.toHaveBeenCalled();
  });
});

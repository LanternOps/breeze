import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

const plugin = vi.hoisted(() => ({
  readText: vi.fn(),
  writeText: vi.fn(),
  readImage: vi.fn(),
  writeImage: vi.fn(),
}));
const imageApi = vi.hoisted(() => ({ newImage: vi.fn() }));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => plugin);
vi.mock('@tauri-apps/api/image', () => ({ Image: { new: imageApi.newImage } }));

import { canvasImageCodec, createTauriClipboardIO, type ImageCodec } from './clipboardIO';

function fakeCodec(): ImageCodec & { encodePng: ReturnType<typeof vi.fn>; decodeToRgba: ReturnType<typeof vi.fn> } {
  return {
    encodePng: vi.fn(async () => new Uint8Array([0x89, 0x50])),
    decodeToRgba: vi.fn(async () => ({ rgba: new Uint8Array(16), width: 2, height: 2 })),
  };
}

function fakeImage() {
  return {
    size: vi.fn(async () => ({ width: 3, height: 1 })),
    rgba: vi.fn(async () => new Uint8Array(12)),
    close: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  for (const f of Object.values(plugin)) f.mockReset();
  imageApi.newImage.mockReset();
});

describe('createTauriClipboardIO', () => {
  it('reads text, and reports none when the clipboard holds no text', async () => {
    const io = createTauriClipboardIO(fakeCodec());
    plugin.readText.mockResolvedValueOnce('hi');
    expect(await io.readText()).toBe('hi');
    plugin.readText.mockRejectedValueOnce(new Error('not available in the requested format'));
    expect(await io.readText()).toBeNull();
  });

  it('reads the clipboard image as PNG and releases the image resource', async () => {
    const codec = fakeCodec();
    const io = createTauriClipboardIO(codec);
    const img = fakeImage();
    plugin.readImage.mockResolvedValueOnce(img);
    expect(await io.readImagePng()).toEqual(new Uint8Array([0x89, 0x50]));
    expect(codec.encodePng).toHaveBeenCalledWith(new Uint8Array(12), 3, 1);
    expect(img.close).toHaveBeenCalled();
  });

  it('reports no image when the clipboard holds none', async () => {
    const io = createTauriClipboardIO(fakeCodec());
    plugin.readImage.mockRejectedValueOnce(new Error('no image'));
    expect(await io.readImagePng()).toBeNull();
  });

  it('writes an image by decoding it to RGBA for the clipboard plugin', async () => {
    const codec = fakeCodec();
    const io = createTauriClipboardIO(codec);
    const img = fakeImage();
    imageApi.newImage.mockResolvedValueOnce(img);
    plugin.writeImage.mockResolvedValueOnce(undefined);
    const jpeg = new Uint8Array([0xff, 0xd8]);
    await io.writeImage(jpeg, 'jpeg');
    expect(codec.decodeToRgba).toHaveBeenCalledWith(jpeg, 'jpeg');
    expect(imageApi.newImage).toHaveBeenCalledWith(new Uint8Array(16), 2, 2);
    expect(plugin.writeImage).toHaveBeenCalledWith(img);
    expect(img.close).toHaveBeenCalled();
  });

  it('propagates a failed write so the caller does not record a transfer', async () => {
    const io = createTauriClipboardIO(fakeCodec());
    plugin.writeText.mockRejectedValueOnce(new Error('denied'));
    await expect(io.writeText('x')).rejects.toThrow('denied');
  });
});

/** An ImageBitmap as browsers behave: close() drops the pixels and the size reads 0. */
function closableBitmap(width: number, height: number) {
  const bitmap = {
    width,
    height,
    close: vi.fn(() => {
      bitmap.width = 0;
      bitmap.height = 0;
    }),
  };
  return bitmap;
}

/** The viewer's tests run without a DOM: just enough canvas for the codec, as strict about sizes as a browser. */
function stubCanvas(ctx: Partial<Record<'drawImage' | 'getImageData', unknown>> | null = {}) {
  const canvas = { width: 0, height: 0, getContext: vi.fn() };
  const context = ctx && {
    drawImage: vi.fn((image: { width: number }) => {
      if (image.width === 0) throw new DOMException('The image source is detached', 'InvalidStateError');
    }),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
      if (width === 0 || height === 0) throw new DOMException('The source width is 0', 'IndexSizeError');
      return { data: new Uint8ClampedArray(width * height * 4).fill(7), width, height };
    }),
    ...ctx,
  };
  canvas.getContext.mockReturnValue(context);
  vi.stubGlobal('document', { createElement: () => canvas });
  return canvas;
}

describe('canvasImageCodec.decodeToRgba (#14988)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the pixels and size of a bitmap whose size reads 0 once it is closed', async () => {
    const bitmap = closableBitmap(3, 2);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
    const canvas = stubCanvas();
    const out = await canvasImageCodec.decodeToRgba(new Uint8Array([1]), 'png');
    expect(out).toEqual({ rgba: new Uint8Array(24).fill(7), width: 3, height: 2 });
    expect([canvas.width, canvas.height]).toEqual([3, 2]);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['there is no 2D canvas', null],
    ['drawing fails', { drawImage: () => { throw new Error('draw'); } }],
    ['reading the pixels fails', { getImageData: () => { throw new Error('read'); } }],
  ])('closes the bitmap when %s', async (_what, ctx) => {
    const bitmap = closableBitmap(3, 2);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
    stubCanvas(ctx);
    await expect(canvasImageCodec.decodeToRgba(new Uint8Array([1]), 'png')).rejects.toThrow();
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });
});

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import PartnerBrandingTab from './PartnerBrandingTab';
import type { InheritableBrandingSettings } from '@breeze/shared';

const defaultData: InheritableBrandingSettings = {};

function makeFile(name = 'logo.png', type = 'image/png', size = 1024): File {
  return new File([new Uint8Array(size)], name, { type });
}

// Simulate the canvas API so resizeToDataUrl doesn't reject with "Canvas unavailable".
// Replaces toDataURL with a controlled string; getContext returns a no-op 2d stub.
function mockCanvas(dataUrl: string) {
  const origCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string, ...args: any[]) => {
    if (tag === 'canvas') {
      const canvas = origCreate('canvas', ...args) as HTMLCanvasElement;
      canvas.getContext = () => ({ drawImage: vi.fn() } as any);
      canvas.toDataURL = () => dataUrl;
      return canvas;
    }
    return origCreate(tag, ...args);
  });
}

// Stub Image so that setting .src immediately fires onload (or onerror).
function mockImageLoad(mode: 'load' | 'error' = 'load') {
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width = 100;
    height = 100;
    set src(_: string) {
      if (mode === 'load') setTimeout(() => this.onload?.(), 0);
      else setTimeout(() => this.onerror?.(), 0);
    }
  }
  vi.stubGlobal('Image', MockImage);
}

// Helper: query the URL input by its accessible label.
const getUrlInput = () => screen.getByLabelText(/or paste an image url/i);

beforeEach(() => {
  // Spy on static methods only — replacing the entire URL class would break new URL() in sanitizeImageSrc
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PartnerBrandingTab — URL input', () => {
  it('allows typing intermediate URL values without blocking input', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const input = getUrlInput();
    // Type an incomplete URL — should not block or trigger onChange yet
    await user.type(input, 'htt');
    expect(input).toHaveValue('htt');
    // onChange is not called until blur with a valid URL
    expect(onChange).not.toHaveBeenCalled();
  });

  it('calls onChange with the URL on blur when valid', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const input = getUrlInput();
    // Type a URL and blur — blur validation should accept it and call onChange
    await user.type(input, 'https://cdn.example.com/logo.png');
    // Confirm the draft is populated before triggering blur
    expect(input).toHaveValue('https://cdn.example.com/logo.png');
    await user.tab();

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ logoUrl: 'https://cdn.example.com/logo.png' })
    );
  });

  it('shows an error on blur for an unsupported scheme', async () => {
    const user = userEvent.setup();
    render(<PartnerBrandingTab data={defaultData} onChange={vi.fn()} />);

    const input = getUrlInput();
    await user.type(input, 'javascript:alert(1)');
    await user.tab();

    expect(screen.getByText(/url not supported/i)).toBeInTheDocument();
  });

  // #13443: the refused draft reaches form state so the page's validity check blocks Save.
  it('shows an error for a blob URL and hands the refused draft to the form', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const input = getUrlInput();
    await user.type(input, 'blob:https://app.example.com/abc');
    await user.tab();

    expect(screen.getByText(/blob urls are temporary/i)).toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ logoUrl: 'blob:https://app.example.com/abc' }));
  });

  it('clears the error when user starts typing again', async () => {
    const user = userEvent.setup();
    render(<PartnerBrandingTab data={defaultData} onChange={vi.fn()} />);

    const input = getUrlInput();
    await user.type(input, 'bad-url');
    await user.tab();
    expect(screen.getByText(/url not supported/i)).toBeInTheDocument();

    await user.click(input);
    await user.type(input, 'x');
    expect(screen.queryByText(/url not supported/i)).not.toBeInTheDocument();
  });
});

describe('PartnerBrandingTab — Remove button', () => {
  it('clears the logo and any stale error when Remove is clicked', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={{ logoUrl: 'https://cdn.example.com/logo.png' }} onChange={onChange} />);

    const removeBtn = screen.getByRole('button', { name: /remove/i });
    await user.click(removeBtn);

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ logoUrl: undefined }));
  });

  it('is not shown when no logo is set', () => {
    render(<PartnerBrandingTab data={defaultData} onChange={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /remove/i })).not.toBeInTheDocument();
  });
});

describe('PartnerBrandingTab — URL field visibility', () => {
  it('hides the URL input when a valid data URI is set', () => {
    const validDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    render(<PartnerBrandingTab data={{ logoUrl: validDataUri }} onChange={vi.fn()} />);
    expect(screen.queryByLabelText(/or paste an image url/i)).not.toBeInTheDocument();
  });

  it('shows the URL input when no logo is set', () => {
    render(<PartnerBrandingTab data={defaultData} onChange={vi.fn()} />);
    expect(getUrlInput()).toBeInTheDocument();
  });

  it('shows the URL input and an error when a saved data URI is invalid', () => {
    // A data URI that starts with "data:" but fails sanitization (empty base64 payload)
    render(<PartnerBrandingTab data={{ logoUrl: 'data:image/png;base64,' }} onChange={vi.fn()} />);
    expect(screen.getByText(/saved logo data is invalid/i)).toBeInTheDocument();
    expect(getUrlInput()).toBeInTheDocument();
  });
});

describe('PartnerBrandingTab — file upload', () => {
  it('shows a size error when the canvas output exceeds 400 KB', async () => {
    const oversized = 'data:image/png;base64,' + 'A'.repeat(400_001);
    mockCanvas(oversized);
    mockImageLoad('load');

    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const fileInput = document.getElementById('logo-file-input') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [makeFile()] } });

    await waitFor(() => {
      expect(screen.getByText(/image too large after encoding/i)).toBeInTheDocument();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows a read error when the image file is corrupt', async () => {
    mockCanvas('data:image/png;base64,AAAA');
    mockImageLoad('error');

    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const fileInput = document.getElementById('logo-file-input') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [makeFile('bad.png')] } });

    await waitFor(() => {
      expect(screen.getByText(/could not read image/i)).toBeInTheDocument();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('calls onChange with the data URI when a valid image is uploaded', async () => {
    const validDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    mockCanvas(validDataUri);
    mockImageLoad('load');

    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);

    const fileInput = document.getElementById('logo-file-input') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [makeFile()] } });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ logoUrl: validDataUri })
      );
    });
    expect(screen.queryByText(/too large/i)).not.toBeInTheDocument();
  });
});

describe('PartnerBrandingTab — logo resolution', () => {
  // Quote and report PDFs print the logo ~2.5in wide; the old 256px cap
  // printed soft (~100dpi). Uploads now keep up to 800px on the long side.
  function mockSizedImage(width: number, height: number) {
    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      width = width;
      height = height;
      set src(_: string) { setTimeout(() => this.onload?.(), 0); }
    }
    vi.stubGlobal('Image', MockImage);
  }
  // Records each canvas size tried; `encode` decides the data URL per width.
  function mockCanvasBySize(encode: (w: number, h: number) => string) {
    const tried: Array<[number, number]> = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string, ...args: any[]) => {
      if (tag === 'canvas') {
        const canvas = origCreate('canvas', ...args) as HTMLCanvasElement;
        canvas.getContext = () => ({ drawImage: vi.fn() } as any);
        canvas.toDataURL = () => { tried.push([canvas.width, canvas.height]); return encode(canvas.width, canvas.height); };
        return canvas;
      }
      return origCreate(tag, ...args);
    });
    return tried;
  }
  const small = 'data:image/png;base64,AAAA';

  it('keeps a wide logo at 800px on its long side instead of 256px', async () => {
    mockSizedImage(1404, 322);
    const tried = mockCanvasBySize(() => small);
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(document.getElementById('logo-file-input') as HTMLInputElement, { target: { files: [makeFile()] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ logoUrl: small })));
    expect(tried).toEqual([[800, 183]]);
  });

  it('steps down when the 800px PNG would exceed the 400 KB cap', async () => {
    mockSizedImage(2000, 2000);
    const tried = mockCanvasBySize((w) => (w > 512 ? 'data:image/png;base64,' + 'A'.repeat(400_001) : small));
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(document.getElementById('logo-file-input') as HTMLInputElement, { target: { files: [makeFile()] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ logoUrl: small })));
    expect(tried).toEqual([[800, 800], [512, 512]]);
    expect(screen.queryByText(/too large/i)).not.toBeInTheDocument();
  });

  it('never upscales a logo already under 800px', async () => {
    mockSizedImage(300, 90);
    const tried = mockCanvasBySize(() => small);
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(document.getElementById('logo-file-input') as HTMLInputElement, { target: { files: [makeFile()] } });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(tried).toEqual([[300, 90]]);
  });
});

describe('PartnerBrandingTab — low-resolution logo warning (#12041)', () => {
  function stubSized(mode: 'load' | 'error', w = 0, h = 0) {
    class SizedImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = w;
      naturalHeight = h;
      set src(_: string) {
        setTimeout(() => (mode === 'load' ? this.onload?.() : this.onerror?.()), 0);
      }
    }
    vi.stubGlobal('Image', SizedImage);
  }
  const logo = 'data:image/png;base64,iVBORw0KGgo=';

  it('warns with the pixel size when the long side is under 600', async () => {
    stubSized('load', 140, 35);
    render(<PartnerBrandingTab data={{ logoUrl: logo }} onChange={vi.fn()} />);
    const warning = await screen.findByTestId('logo-low-res-warning');
    expect(warning.textContent).toContain('140 × 35');
  });

  it('does not warn for a large logo', async () => {
    stubSized('load', 800, 200);
    render(<PartnerBrandingTab data={{ logoUrl: logo }} onChange={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('logo-low-res-warning')).toBeNull();
  });

  it('does not warn when the image fails to load', async () => {
    stubSized('error');
    render(<PartnerBrandingTab data={{ logoUrl: logo }} onChange={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('logo-low-res-warning')).toBeNull();
  });

  // #11823: a non-hex colour used to show nothing and still save "successfully".
  it('shows an inline error for an invalid brand colour and none for a valid one', () => {
    const { rerender } = render(<PartnerBrandingTab data={{ primaryColor: 'notacolor', secondaryColor: '#0f766e' }} onChange={vi.fn()} />);
    const input = screen.getByLabelText('Primary Color', { selector: 'input[type="text"]' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('partner-branding-primary-color-error')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-branding-secondary-color-error')).not.toBeInTheDocument();
    rerender(<PartnerBrandingTab data={{ primaryColor: '#abc' }} onChange={vi.fn()} />);
    expect(screen.queryByTestId('partner-branding-primary-color-error')).not.toBeInTheDocument();
  });

  it('refuses an http logo URL on blur with the inline error and hands it to the form so Save is blocked (#13443)', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={{}} onChange={onChange} />);
    const input = screen.getByLabelText(/paste/i);
    fireEvent.change(input, { target: { value: 'http://insecure.example/logo.png' } });
    fireEvent.blur(input);
    expect(await screen.findByText(/URL not supported/i)).toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith({ logoUrl: 'http://insecure.example/logo.png' });
  });
});

// #13240 W03: the partner's Assist tray icon. The bytes are saved as they
// were uploaded (no canvas re-encode), so the checks read the PNG header.
function pngFile(width: number, height: number, opts: { size?: number; type?: string; name?: string } = {}): File {
  const size = opts.size ?? 200;
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return new File([bytes], opts.name ?? 'icon.png', { type: opts.type ?? 'image/png' });
}

const trayInput = () => document.getElementById('tray-icon-file-input') as HTMLInputElement;

async function base64Of(file: File): Promise<string> {
  const bytes = await new Promise<Uint8Array>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
  });
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

describe('PartnerBrandingTab — tray icon (#13240)', () => {
  it('uploads a tray icon beside the logo and shows the size rule', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    expect(screen.getByText('Assist tray icon')).toBeInTheDocument();
    expect(screen.getByTestId('tray-icon-rule')).toHaveTextContent('PNG, square, 64 to 1,024 px per side, at most 64 KB.');
    // The tray icon sits directly after the logo, in the same grid.
    const logo = screen.getByText('Logo');
    const tray = screen.getByText('Assist tray icon');
    expect(logo.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trayInput()).toHaveAttribute('accept', 'image/png');

    const file = pngFile(64, 64);
    fireEvent.change(trayInput(), { target: { files: [file] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith({ trayIconUrl: `data:image/png;base64,${await base64Of(file)}` });
  });

  it('accepts the largest allowed icon', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(trayInput(), { target: { files: [pngFile(1024, 1024, { size: 65_536 })] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it('rejects a non-square image before saving', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(trayInput(), { target: { files: [pngFile(128, 64)] } });
    expect(await screen.findByTestId('tray-icon-error')).toHaveTextContent('The tray icon must be square: the same width and height.');
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['not_png', () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(0)])], 'a.jpg', { type: 'image/jpeg' }), 'The tray icon must be a PNG file.'],
    ['not_png', () => new File([new Uint8Array(64)], 'renamed.png', { type: 'image/png' }), 'The tray icon must be a PNG file.'],
    ['too_small', () => pngFile(32, 32), 'The tray icon must be at least 64 × 64 px.'],
    ['too_large', () => pngFile(2048, 2048), 'The tray icon must be at most 1,024 × 1,024 px and 64 KB.'],
    ['too_large', () => pngFile(64, 64, { size: 65_537 }), 'The tray icon must be at most 1,024 × 1,024 px and 64 KB.'],
  ])('refuses %s before saving', async (_code, make, message) => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(trayInput(), { target: { files: [make()] } });
    expect(await screen.findByTestId('tray-icon-error')).toHaveTextContent(message);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('remove saves null', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const trayIconUrl = `data:image/png;base64,${await base64Of(pngFile(64, 64))}`;
    render(<PartnerBrandingTab data={{ trayIconUrl }} onChange={onChange} />);
    expect(screen.getByRole('img', { name: 'Tray icon preview' })).toHaveAttribute('src', trayIconUrl);
    await user.click(screen.getByRole('button', { name: 'Remove tray icon' }));
    expect(onChange).toHaveBeenCalledWith({ trayIconUrl: null });
  });

  it('shows the Breeze icon note and no Remove when there is no tray icon', () => {
    render(<PartnerBrandingTab data={{ trayIconUrl: null }} onChange={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Remove tray icon' })).not.toBeInTheDocument();
    expect(screen.getByTestId('tray-icon-help')).toHaveTextContent(/portal logo never becomes the tray icon/);
  });
});

describe('PartnerBrandingTab — upload controls (#13240)', () => {
  const logoInput = () => document.getElementById('logo-file-input') as HTMLInputElement;

  async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement): Promise<boolean> {
    for (let i = 0; i < 40; i++) {
      await user.tab();
      if (document.activeElement === target) return true;
    }
    return false;
  }

  it('the tray icon and logo uploads are reachable from the keyboard with a visible focus ring', async () => {
    const user = userEvent.setup();
    render(<PartnerBrandingTab data={defaultData} onChange={vi.fn()} />);
    for (const input of [logoInput(), trayInput()]) {
      // Visually hidden, still in the tab order (`hidden` is display:none).
      expect(input).not.toHaveClass('hidden');
      expect(input).toHaveClass('sr-only');
      expect(input.closest('label')).toHaveClass('focus-within:ring-2');
    }
    expect(await tabTo(user, logoInput())).toBe(true);
    expect(await tabTo(user, trayInput())).toBe(true);
  });

  it('accepts a real PNG whose file type is empty', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(trayInput(), { target: { files: [pngFile(64, 64, { type: '', name: 'icon' })] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0][0].trayIconUrl).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
  });

  it('reports a 200 KB JPEG as too large, as the API does', async () => {
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    const jpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200_000).fill(0)])], 'big.jpg', { type: 'image/jpeg' });
    fireEvent.change(trayInput(), { target: { files: [jpeg] } });
    expect(await screen.findByTestId('tray-icon-error')).toHaveTextContent('The tray icon must be at most 1,024 × 1,024 px and 64 KB.');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the read message when the file cannot be read', async () => {
    class FailingReader {
      result: ArrayBuffer | null = null;
      error = new Error('unreadable');
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer() {
        setTimeout(() => this.onerror?.(), 0);
      }
    }
    vi.stubGlobal('FileReader', FailingReader);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    fireEvent.change(trayInput(), { target: { files: [pngFile(64, 64)] } });
    expect(await screen.findByTestId('tray-icon-error')).toHaveTextContent('Could not read image. Please try a different file.');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('the same tray icon file can be chosen again after Remove', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const file = pngFile(64, 64);
    const { rerender } = render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    await user.upload(trayInput(), file);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(trayInput().value).toBe('');
    const saved = onChange.mock.calls[0][0];
    rerender(<PartnerBrandingTab data={saved} onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Remove tray icon' }));
    rerender(<PartnerBrandingTab data={{ trayIconUrl: null }} onChange={onChange} />);
    await user.upload(trayInput(), file);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(3));
    expect(onChange.mock.calls[2][0]).toEqual(saved);
  });

  it('the same logo file can be chosen again after a successful upload', async () => {
    const user = userEvent.setup();
    mockCanvas('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
    mockImageLoad('load');
    const onChange = vi.fn();
    render(<PartnerBrandingTab data={defaultData} onChange={onChange} />);
    await user.upload(logoInput(), makeFile());
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(logoInput().value).toBe('');
  });
});

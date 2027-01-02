import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from './downloadBlob';

const BOM = [0xef, 0xbb, 0xbf];
const bytes = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())];

describe('downloadBlob', () => {
  let blobs: Blob[];
  let names: string[];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    blobs = [];
    names = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:x'; }) as never;
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(['text/csv', 'text/csv;charset=utf-8;', 'text/csv; charset=UTF-8'])('marks %s as UTF-8, so Excel shows an umlaut', async (type) => {
    const text = '"Gerät"\n"Büro"';
    await downloadBlob(new Blob([text], { type }), 'a.csv');
    expect(await bytes(blobs[0]!)).toEqual([...BOM, ...new TextEncoder().encode(text)]);
    expect(blobs[0]!.type).toBe(type.toLowerCase());
    expect(names).toEqual(['a.csv']);
  });

  it('marks it once: a file that has the mark stays as it is', async () => {
    const marked = new Blob(['\uFEFF"Gerät"'], { type: 'text/csv' });
    await downloadBlob(marked, 'a.csv');
    expect(blobs).toEqual([marked]);
  });

  it('leaves every other file as it is, and starts it in the same tick', () => {
    const pdf = new Blob(['%PDF'], { type: 'application/pdf' });
    void downloadBlob(pdf, 'a.pdf');
    expect(blobs).toEqual([pdf]);
    expect(names).toEqual(['a.pdf']);
  });

  it('frees the address a minute later: a browser can read it after the click', async () => {
    await downloadBlob(new Blob(['x'], { type: 'application/pdf' }), 'a.pdf');
    vi.advanceTimersByTime(59_000);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
    expect(document.querySelector('a[download]')).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/s3Storage', () => ({
  isS3Configured: vi.fn(() => false),
  getPresignedUrl: vi.fn(),
  isS3NotFound: (err: unknown) => {
    const name = (err as { name?: string }).name;
    return name === 'NotFound' || name === 'NoSuchKey';
  },
}));

vi.mock('../../services/binarySource', () => ({
  getBinarySource: vi.fn(() => 'local'),
  getGithubViewerUrl: vi.fn(),
  VIEWER_FILENAMES: {
    linux: 'Breeze Viewer.AppImage',
    macos: 'Breeze Viewer.dmg',
    windows: 'Breeze Viewer Setup.exe',
  },
}));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { viewerDownloadRoutes } from './download';
import { isS3Configured, getPresignedUrl } from '../../services/s3Storage';

describe('public viewer downloads', () => {
  const originalViewerDir = process.env.VIEWER_BINARY_DIR;

  beforeEach(() => {
    process.env.VIEWER_BINARY_DIR = '/tmp/breeze-secret-viewer-binaries';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (originalViewerDir === undefined) delete process.env.VIEWER_BINARY_DIR;
    else process.env.VIEWER_BINARY_DIR = originalViewerDir;
    vi.mocked(isS3Configured).mockReset();
    vi.mocked(getPresignedUrl).mockReset();
    vi.restoreAllMocks();
  });

  it('does not disclose VIEWER_BINARY_DIR in public 404 responses', async () => {
    const res = await viewerDownloadRoutes.request('/download/linux');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-viewer-binaries');
    expect(body).not.toContain('VIEWER_BINARY_DIR');
    expect(console.warn).toHaveBeenCalledWith(
      '[viewer-download] Local installer missing',
      { filename: 'Breeze Viewer.AppImage' },
    );
  });

  it('returns 500 on a non-NotFound S3 presign error (not a masked 404) (#1808)', async () => {
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getPresignedUrl).mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));

    const res = await viewerDownloadRoutes.request('/download/linux');
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain('/tmp/breeze-secret-viewer-binaries');
  });

  it('treats a bare Error as a transport fault and returns 500', async () => {
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getPresignedUrl).mockRejectedValue(new Error('opaque'));

    const res = await viewerDownloadRoutes.request('/download/linux');
    expect(res.status).toBe(500);
  });

  it('falls through to disk on a genuine NotFound S3 error', async () => {
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getPresignedUrl).mockRejectedValue(Object.assign(new Error('missing'), { name: 'NotFound' }));

    // Disk dir is empty, so the fall-through ends in the normal 404 (not a 500).
    const res = await viewerDownloadRoutes.request('/download/linux');
    expect(res.status).toBe(404);
  });
});

describe('public viewer downloads: back-pressure and the in-flight cap', () => {
  const originalViewerDir = process.env.VIEWER_BINARY_DIR;
  const originalCap = process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'breeze-viewer-'));
    process.env.VIEWER_BINARY_DIR = dir;
    writeFileSync(join(dir, 'Breeze Viewer.AppImage'), Buffer.alloc(8 * 1024 * 1024, 3));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (originalViewerDir === undefined) delete process.env.VIEWER_BINARY_DIR;
    else process.env.VIEWER_BINARY_DIR = originalViewerDir;
    if (originalCap === undefined) delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
    else process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = originalCap;
  });

  it('refuses past the cap with 503 and Retry-After, and admits again once the body is cancelled', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const first = await viewerDownloadRoutes.request('/download/linux');
    expect(first.status).toBe(200);
    expect(first.headers.get('content-length')).toBe(String(8 * 1024 * 1024));

    const second = await viewerDownloadRoutes.request('/download/linux');
    expect(second.status).toBe(503);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);

    await first.body!.cancel();
    const third = await viewerDownloadRoutes.request('/download/linux');
    expect(third.status).toBe(200);
    const bytes = new Uint8Array(await third.arrayBuffer());
    expect(bytes.byteLength).toBe(8 * 1024 * 1024);
  });
});

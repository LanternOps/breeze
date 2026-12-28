import { Hono } from 'hono';
import { statSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { isS3Configured, getPresignedUrl, isS3NotFound } from '../../services/s3Storage';
import { binaryS3Key, binaryStoreDir } from '../../services/binaryStores';
import { getBinarySource, getGithubViewerUrl, VIEWER_FILENAMES } from '../../services/binarySource';
import { nodeReadableStream, publicDownloadResponse } from '../../services/publicDownloadResponses';

export const viewerDownloadRoutes = new Hono();

const VALID_PLATFORMS = new Set(Object.keys(VIEWER_FILENAMES));

viewerDownloadRoutes.get('/download/:platform', async (c) => {
  const platform = c.req.param('platform');

  if (!VALID_PLATFORMS.has(platform)) {
    return c.json(
      {
        error: 'Invalid platform',
        message: `Supported values: macos, windows, linux. Got: ${platform}`,
      },
      400
    );
  }

  const filename = VIEWER_FILENAMES[platform]!;

  // GitHub redirect mode — no local binaries needed
  if (getBinarySource() === 'github') {
    return c.redirect(getGithubViewerUrl(platform), 302);
  }

  // Local mode: try S3 presigned redirect first (bandwidth offload)
  if (isS3Configured()) {
    try {
      const s3Key = binaryS3Key('viewer', filename);
      const url = await getPresignedUrl(s3Key);
      return c.redirect(url, 302);
    } catch (err) {
      if (!isS3NotFound(err)) {
        // Real S3 transport/auth fault — surface it instead of masking it as a
        // disk-fallback 404. The viewer may well exist in S3; we just couldn't
        // reach it (#1808).
        console.error(`[viewer-download] S3 presign failed for ${filename}:`, err);
        return c.json({ error: 'Internal server error', message: 'Failed to retrieve viewer file' }, 500);
      }
      console.warn(`[viewer-download] S3 object missing for ${filename}, falling back to disk:`, err);
    }
  }

  // Local mode: serve from disk
  const viewerDir = binaryStoreDir('viewer');
  const filePath = join(viewerDir, filename);

  let fileStat: ReturnType<typeof statSync>;
  try {
    fileStat = statSync(filePath);
  } catch (err) {
    const isNotFound = err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (!isNotFound) {
      console.error(`[viewer-download] Failed to read installer ${filename}:`, err);
      return c.json({ error: 'Internal server error', message: 'Failed to read installer file' }, 500);
    }
    console.warn('[viewer-download] Local installer missing', { filename });
    return c.json(
      {
        error: 'Installer not found',
        message: `Viewer installer "${filename}" is not available.`,
      },
      404
    );
  }

  // Back-pressured bridge, counted against the process-wide cap on public
  // download responses in flight.
  return publicDownloadResponse(
    c,
    () => {
      const stream = createReadStream(filePath);
      stream.once('error', (err) => {
        // A client that hangs up cancels the body, which destroys the file
        // stream with an AbortError: not a read fault.
        if (err?.name === 'AbortError') return;
        console.error(`[viewer-download] Stream error while serving ${filename}:`, err);
      });
      return nodeReadableStream(stream);
    },
    {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': String(fileStat.size),
        'Cache-Control': 'no-cache',
      },
    },
  );
});

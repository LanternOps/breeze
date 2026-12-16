import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTranscriptDirShared, isUploadDirShared, uploadDir } from './sharedStorage';
import { buildClaudeSdkChildEnv } from '../services/aiModels/sdkChildEnv';

afterEach(() => { vi.unstubAllEnvs(); });

describe('per-host shared storage configuration (#14253)', () => {
  it('defaults to the temp directory, shared by nobody', () => {
    for (const name of ['SOFTWARE_UPLOAD_DIR', 'SOFTWARE_UPLOAD_DIR_SHARED', 'AI_TRANSCRIPT_DIR_SHARED', 'CLAUDE_CONFIG_DIR']) {
      vi.stubEnv(name, '');
    }
    expect(uploadDir()).toBe(path.join(os.tmpdir(), 'breeze-uploads'));
    expect(isUploadDirShared()).toBe(false);
    expect(isTranscriptDirShared()).toBe(false);
  });

  it('needs both the directory and the declaration to count as shared', () => {
    vi.stubEnv('SOFTWARE_UPLOAD_DIR', '');
    vi.stubEnv('SOFTWARE_UPLOAD_DIR_SHARED', 'true');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('AI_TRANSCRIPT_DIR_SHARED', 'true');
    expect(isUploadDirShared()).toBe(false);
    expect(isTranscriptDirShared()).toBe(false);
    vi.stubEnv('SOFTWARE_UPLOAD_DIR', '/srv/uploads');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/srv/claude');
    expect(uploadDir()).toBe('/srv/uploads');
    expect(isUploadDirShared()).toBe(true);
    expect(isTranscriptDirShared()).toBe(true);
    vi.stubEnv('SOFTWARE_UPLOAD_DIR_SHARED', 'false');
    expect(isUploadDirShared()).toBe(false);
  });

  it('gives the SDK child the transcript directory only when one is set', () => {
    const resolved = { source: 'platform' } as Parameters<typeof buildClaudeSdkChildEnv>[0];
    expect(buildClaudeSdkChildEnv(resolved, { HOME: '/h' })).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(buildClaudeSdkChildEnv(resolved, { HOME: '/h', CLAUDE_CONFIG_DIR: '/srv/claude' }).CLAUDE_CONFIG_DIR)
      .toBe('/srv/claude');
  });
});

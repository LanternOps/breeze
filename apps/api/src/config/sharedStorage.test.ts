import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTranscriptDirShared, isUploadDirShared, uploadDir } from './sharedStorage';
import { buildClaudeSdkChildEnv, buildGatewaySdkChildEnv } from '../services/aiModels/sdkChildEnv';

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

  it('gives the SDK child the transcript directory only when it is declared shared', () => {
    const resolved = { source: 'platform' } as Parameters<typeof buildClaudeSdkChildEnv>[0];
    const builders = [
      (source: NodeJS.ProcessEnv) => buildClaudeSdkChildEnv(resolved, source),
      (source: NodeJS.ProcessEnv) => buildGatewaySdkChildEnv({ adapterEnv: {}, denyProxyUrl: 'http://127.0.0.1:1', source }),
    ];
    for (const build of builders) {
      const unset = build({ HOME: '/h' });
      for (const flag of [undefined, '', 'false', '0']) {
        expect(build({ HOME: '/h', CLAUDE_CONFIG_DIR: '/srv/claude', AI_TRANSCRIPT_DIR_SHARED: flag })).toEqual(unset);
      }
      expect(build({ HOME: '/h', AI_TRANSCRIPT_DIR_SHARED: 'true' })).toEqual(unset);
      expect(build({ HOME: '/h', CLAUDE_CONFIG_DIR: '/srv/claude', AI_TRANSCRIPT_DIR_SHARED: 'true' }))
        .toEqual({ ...unset, CLAUDE_CONFIG_DIR: '/srv/claude' });
    }
  });
});

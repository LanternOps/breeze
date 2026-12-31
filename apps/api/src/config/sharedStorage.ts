/**
 * Per-host shared storage (#14253, #13656 W4c). Files any API process may need
 * to read can be pointed at a directory every API process on the host mounts.
 * Opt-in: with nothing set, every path is the process's own and no behaviour
 * depends on a second process.
 *
 * A directory counts as shared only when BOTH the directory and its declaration
 * are set: a configured but private directory must keep the single-process
 * checks. Read on each call, so a test can configure one module graph.
 */
import os from 'node:os';
import path from 'node:path';

function declared(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

/** Staging directory of chunked and multipart package uploads. */
export function uploadDir(): string {
  return process.env.SOFTWARE_UPLOAD_DIR?.trim() || path.join(os.tmpdir(), 'breeze-uploads');
}

export function isUploadDirShared(): boolean {
  return Boolean(process.env.SOFTWARE_UPLOAD_DIR?.trim()) && declared(process.env.SOFTWARE_UPLOAD_DIR_SHARED);
}

/** The SDK transcript directory (`CLAUDE_CONFIG_DIR`) is mounted by every API process. */
export function isTranscriptDirShared(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAUDE_CONFIG_DIR?.trim()) && declared(env.AI_TRANSCRIPT_DIR_SHARED);
}

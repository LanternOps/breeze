import { createHash } from 'node:crypto';
import type { CommandPayload, CommandResult } from './commandQueue';
import { sanitizeAuditPayload } from './auditPayloadSanitizer';
import { installerSecretsFromPayload } from './installerSecretScrub';

const REDACTED = '[REDACTED]';
const FILE_WRITE = 'file_write';
const SCRIPT = 'script';
const SOFTWARE_INSTALL = 'software_install';
const INSTALL_SCRIPT_KEYS = ['preInstallScript', 'postInstallScript'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function contentMetadata(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') {
    return { redacted: true, present: value !== undefined };
  }

  return {
    redacted: true,
    length: value.length,
    sizeBytes: Buffer.byteLength(value, 'utf8'),
    sha256: createHash('sha256').update(value).digest('hex'),
  };
}

/**
 * Storage destinations (bucket credentials, filesystem paths) and their sealed
 * form are redacted WHOLESALE in audit and history copies — key-name
 * redaction alone would still copy a bucket, endpoint or path into an
 * append-only table, and a sealed envelope is ciphertext that has no business
 * outliving its command. Literal names on purpose: importing them from
 * sensitiveCommandPayload would pull the crypto module into this one.
 */
const STORAGE_DESTINATION_KEYS = ['providerConfig', 'providerConfigEnvelope'] as const;

function redactStorageDestination(payload: Record<string, unknown>): Record<string, unknown> {
  if (!STORAGE_DESTINATION_KEYS.some((key) => key in payload)) return payload;
  const out: Record<string, unknown> = { ...payload };
  for (const key of STORAGE_DESTINATION_KEYS) {
    if (key in out) out[key] = REDACTED;
  }
  return out;
}

export function sanitizeCommandPayloadForAudit(type: string, rawPayload: CommandPayload | null | undefined): unknown {
  if (!isRecord(rawPayload)) {
    return rawPayload ?? null;
  }
  const redacted = redactStorageDestination(rawPayload);
  // #8170: a framework EDR provider's installer link and file name are per-company secrets.
  const payload = type === SOFTWARE_INSTALL && installerSecretsFromPayload(redacted)
    ? { ...redacted, downloadUrl: '[installer]', fileName: '[installer]' }
    : redacted;

  if (type === FILE_WRITE) {
    return {
      path: sanitizeAuditPayload(payload.path),
      encoding: sanitizeAuditPayload(payload.encoding),
      append: payload.append,
      mode: payload.mode,
      content: contentMetadata(payload.content ?? payload.data),
    };
  }

  if (type === SCRIPT) {
    return {
      scriptId: sanitizeAuditPayload(payload.scriptId),
      executionId: sanitizeAuditPayload(payload.executionId),
      batchId: sanitizeAuditPayload(payload.batchId),
      language: sanitizeAuditPayload(payload.language),
      timeoutSeconds: payload.timeoutSeconds,
      runAs: sanitizeAuditPayload(payload.runAs),
      content: contentMetadata(payload.content),
      parameters: sanitizeAuditPayload(payload.parameters),
    };
  }

  if (type === SOFTWARE_INSTALL) {
    // #6958: pre/post-install scripts run as SYSTEM/root. Like a `script`
    // command, the body is reduced to contentMetadata and the parameters go
    // through the audit sanitizer; the rest of the payload stays as before.
    // Any non-null value counts: a malformed (non-object) script must not fall
    // through to the generic sanitizer with its body intact.
    const scripts = INSTALL_SCRIPT_KEYS.filter((key) => payload[key] != null);
    if (scripts.length === 0) return sanitizeAuditPayload(payload);
    const rest: Record<string, unknown> = { ...payload };
    for (const key of scripts) delete rest[key];
    const out = sanitizeAuditPayload(rest);
    const sanitized: Record<string, unknown> = isRecord(out) ? { ...out } : {};
    for (const key of scripts) {
      const value = payload[key];
      if (!isRecord(value)) {
        sanitized[key] = { content: contentMetadata(typeof value === 'string' ? value : JSON.stringify(value)) };
        continue;
      }
      const script = value;
      sanitized[key] = {
        language: sanitizeAuditPayload(script.language),
        timeoutSeconds: script.timeoutSeconds,
        content: contentMetadata(script.content),
        parameters: sanitizeAuditPayload(script.parameters),
      };
    }
    return sanitized;
  }

  return sanitizeAuditPayload(payload);
}

export function commandAuditDetails(
  commandId: string,
  type: string,
  payload: CommandPayload | null | undefined,
): Record<string, unknown> {
  return {
    commandId,
    type,
    payload: sanitizeCommandPayloadForAudit(type, payload),
  };
}

/**
 * Command types whose result stdout is a machine artifact with no tenant or
 * secret content, and whose only delivery channel IS the stored command
 * result. `capture_pprof` stdout is JSON carrying base64 gzip-protobuf Go
 * runtime profiles of the agent's own process (heap allocation sites /
 * goroutine stacks of our binary) — nothing user-generated to leak, and
 * redacting it would make the profiles unretrievable (#2401).
 *
 * String literal (not CommandTypes.CAPTURE_PPROF) on purpose: commandQueue.ts
 * imports this module, so a value import back into commandQueue would create
 * a runtime import cycle.
 */
const RAW_STDOUT_COMMAND_TYPES = new Set(['capture_pprof']);

/**
 * True when a command type's stdout is an opaque machine artifact that must
 * be stored byte-for-byte. Both result-ingest legs (agent WS + REST) use this
 * to skip `redactSecretsFromOutput` on stdout: the secret patterns
 * (case-insensitive AKIA + 16 alnum, etc.) statistically fire inside
 * megabytes of random base64 and would silently corrupt the profile bytes.
 * stderr/error redaction is never skipped.
 */
export function isRawStdoutArtifactCommand(type: string): boolean {
  return RAW_STDOUT_COMMAND_TYPES.has(type);
}

export function sanitizeCommandResultForHistory(
  result: CommandResult | null | undefined,
  opts: { keepRawStdout?: boolean } = {},
): unknown {
  if (!isRecord(result)) return result ?? null;
  const sanitized = sanitizeAuditPayload(result, { maxStringLength: 4096 });

  return {
    ...(isRecord(sanitized) ? sanitized : {}),
    stdout:
      typeof result.stdout === 'string'
        ? opts.keepRawStdout
          ? result.stdout
          : `${REDACTED}: stdout omitted from command history`
        : result.stdout,
    stderr: typeof result.stderr === 'string' ? `${REDACTED}: stderr omitted from command history` : result.stderr,
  };
}

/**
 * A script command as a caller without `scripts:read` sees it. The script pages
 * and GET /devices/:id/scripts give a run's parameters and failure text only
 * with that permission; its output is omitted from command history for everyone.
 */
function withholdScriptDetails(payload: unknown, result: unknown): { payload: unknown; result: unknown } {
  return {
    payload: isRecord(payload) ? { ...payload, parameters: null } : payload,
    result: isRecord(result)
      ? { ...result, ...('error' in result ? { error: null } : {}), ...('data' in result ? { data: null } : {}) }
      : result,
  };
}

export function sanitizeCommandForHistory<T extends { type: string; payload?: unknown; result?: unknown }>(
  command: T,
  opts: {
    /**
     * Opt-in stdout pass-through, honored only for RAW_STDOUT_COMMAND_TYPES.
     * Only the single-command GET sets this — list endpoints stay redacted so
     * pages of history never balloon by megabytes of base64 per profile row.
     */
    allowRawStdout?: boolean;
    /** Whether the caller holds `scripts:read`. Absent means no: see `withholdScriptDetails`. */
    canReadScripts?: boolean;
  } = {},
): T {
  const keepRawStdout = opts.allowRawStdout === true && RAW_STDOUT_COMMAND_TYPES.has(command.type);
  // Server-side bookkeeping, not history: the claim-time requester check (#5137) and the order of writing (#16022).
  const { authorizationSubject: _requester, queueSeq: _order, ...visible } =
    command as T & { authorizationSubject?: unknown; queueSeq?: unknown };
  const payload = sanitizeCommandPayloadForAudit(command.type, command.payload as CommandPayload | null | undefined);
  const result = sanitizeCommandResultForHistory(command.result as CommandResult | null | undefined, { keepRawStdout });
  return {
    ...visible,
    ...(command.type === SCRIPT && !opts.canReadScripts ? withholdScriptDetails(payload, result) : { payload, result }),
  } as unknown as T;
}

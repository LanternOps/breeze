/**
 * The outcome of the last connection test of a backup destination, kept beside
 * its capabilities in `backup_configs.provider_capabilities.connection`.
 *
 * The reason is a code, so the web can say it in the reader's language and a
 * library's own text never has to be shown.
 */
export const DESTINATION_TEST_REASONS = [
  'host_not_found',
  'refused',
  'unreachable',
  'timeout',
  'certificate',
  'access_denied',
  'bucket_not_found',
] as const;
export type DestinationTestReason = (typeof DESTINATION_TEST_REASONS)[number];
export type DestinationTestStatus = 'success' | 'failed' | 'unsupported';
export type DestinationTestOutcome = { status: DestinationTestStatus; reason: DestinationTestReason | null };

const STATUSES: readonly string[] = ['success', 'failed', 'unsupported'] satisfies DestinationTestStatus[];

// Tried in this order against the error's name, code and message.
const RULES: ReadonlyArray<[DestinationTestReason, RegExp]> = [
  ['host_not_found', /\b(ENOTFOUND|EAI_NODATA|EAI_NONAME)\b/],
  ['refused', /\bECONNREFUSED\b/],
  ['unreachable', /\b(EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN|ECONNRESET|EPIPE)\b/],
  ['timeout', /\b(ETIMEDOUT|ESOCKETTIMEDOUT|TimeoutError|RequestTimeout)\b/],
  ['certificate', /\b(CERT_\w+|\w+_CERT(_\w+)?|ERR_TLS_\w+|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/],
  ['bucket_not_found', /\bNoSuchBucket\b/],
  ['access_denied', /\b(InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|Forbidden|InvalidToken|ExpiredToken)\b/],
];

/** Null when no rule knows the failure; its message then says what is wrong. */
export function destinationTestReason(error: unknown): DestinationTestReason | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const e = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; $metadata?: { httpStatusCode?: unknown } };
    const text = [e.name, e.code, e.message].filter((part) => typeof part === 'string').join(' ');
    for (const [reason, pattern] of RULES) if (pattern.test(text)) return reason;
    const status = e.$metadata?.httpStatusCode;
    if (status === 401 || status === 403) return 'access_denied';
    if (status === 404) return 'bucket_not_found';
    current = e.cause;
  }
  return null;
}

/** Null for a destination that was not tested since the outcome is kept. */
export function readLastDestinationTest(
  capabilities: unknown,
  checkedAt: string | null,
): (DestinationTestOutcome & { checkedAt: string }) | null {
  const connection = (capabilities as { connection?: { status?: unknown; reason?: unknown } } | null | undefined)?.connection;
  if (!checkedAt || !connection || typeof connection.status !== 'string' || !STATUSES.includes(connection.status)) return null;
  return {
    status: connection.status as DestinationTestStatus,
    reason: DESTINATION_TEST_REASONS.find((reason) => reason === connection.reason) ?? null,
    checkedAt,
  };
}

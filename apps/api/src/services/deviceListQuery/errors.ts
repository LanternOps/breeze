/**
 * The typed refusals of `POST /devices/query` (feature #13852, contract C2).
 * The route turns each into `{ error, code, details? }` with its status; the
 * services throw it so a refusal never reaches the database.
 */
import { ERROR_CODES } from '@breeze/shared';

export type DeviceListQueryErrorCode =
  | typeof ERROR_CODES.INVALID_LIST_QUERY
  | typeof ERROR_CODES.ACCESS_DENIED
  | typeof ERROR_CODES.DEVICE_GROUP_NOT_FOUND
  | typeof ERROR_CODES.PATCH_RING_NOT_FOUND
  | typeof ERROR_CODES.LIST_QUERY_TIMEOUT;

export type DeviceListQueryErrorStatus = 400 | 403 | 404 | 503;

/** The reads of one list request, in their order (`run.ts`). */
export type DeviceListReadName = 'references' | 'page' | 'reachability' | 'counts';

export class DeviceListQueryError extends Error {
  /**
   * On LIST_QUERY_TIMEOUT, the read that was cancelled, or that had no time left to start, when it has a name.
   * `cause` is set only when it was cancelled. For the log, never the answer.
   */
  readonly read?: DeviceListReadName;

  constructor(
    readonly status: DeviceListQueryErrorStatus,
    readonly errorCode: DeviceListQueryErrorCode,
    message: string,
    readonly details?: { path?: Array<string | number> },
    options?: { cause?: unknown; read?: DeviceListReadName },
  ) {
    super(message, options);
    this.name = 'DeviceListQueryError';
    this.read = options?.read;
  }
}

export function invalidListQuery(message: string, path?: Array<string | number>): DeviceListQueryError {
  return new DeviceListQueryError(400, ERROR_CODES.INVALID_LIST_QUERY, message, path ? { path } : undefined);
}

export function listAccessDenied(message: string): DeviceListQueryError {
  return new DeviceListQueryError(403, ERROR_CODES.ACCESS_DENIED, message);
}

/** One answer for an unknown group and one the caller cannot read, so nothing says which. */
export function deviceGroupNotFound(): DeviceListQueryError {
  return new DeviceListQueryError(404, ERROR_CODES.DEVICE_GROUP_NOT_FOUND, 'Device group not found');
}

/** One answer for an unknown ring, another partner's, and a policy that is not a ring. */
export function patchRingNotFound(): DeviceListQueryError {
  return new DeviceListQueryError(404, ERROR_CODES.PATCH_RING_NOT_FOUND, 'Update ring not found');
}

export function listQueryTimeout(cause?: unknown, read?: DeviceListReadName): DeviceListQueryError {
  return new DeviceListQueryError(
    503,
    ERROR_CODES.LIST_QUERY_TIMEOUT,
    'The list query exceeded its time budget. Narrow the filter or try again.',
    undefined,
    { ...(cause === undefined ? {} : { cause }), read },
  );
}

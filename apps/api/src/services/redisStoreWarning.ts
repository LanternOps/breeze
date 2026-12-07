// Redis replies can quote command arguments. Keep the diagnostic part of a
// reply or transport error in logs, including the client's plain timeout.
const CLIENT_MESSAGE = /^(?:Command timed out|Connection is closed\.|Reached the max retries per request limit|Unexpected Redis transaction result)/;
const TRANSPORT_MESSAGE = /^(?:connect |read |write )?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b/;
const REPLY_CODE = /^(?:ERR|NOPERM|NOAUTH|WRONGPASS|WRONGTYPE|OOM|READONLY|LOADING|BUSY|CLUSTERDOWN|MASTERDOWN|TRYAGAIN|MOVED|ASK|EXECABORT|MISCONF)\b/;

export function warnRedisStoreError(prefix: string, error: unknown): void {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const diagnostic = message.match(CLIENT_MESSAGE)?.[0]
    ?? message.match(TRANSPORT_MESSAGE)?.[0]
    ?? message.match(REPLY_CODE)?.[0]
    ?? 'Redis command failed';
  console.warn(prefix, diagnostic);
}

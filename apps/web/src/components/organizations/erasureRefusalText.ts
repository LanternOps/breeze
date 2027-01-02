import type { TFunction } from 'i18next';

/** Why an organization whose permanent deletion has begun cannot be restored. The server's own text names it by id. */
export function erasureRefusalText(code: string, name: string, t: TFunction<'organizations'>): string | undefined {
  if (code === 'ERASURE_BEGUN') return t('organizations:orgBoard.restore.errors.erasureBegun', { name });
  if (code === 'PARTLY_ERASED') return t('organizations:orgBoard.restore.errors.partlyErased', { name });
  return undefined;
}

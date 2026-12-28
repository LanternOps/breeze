import { i18n } from '@/lib/i18n';
import { fieldLabel } from './filterFields';

/**
 * Why a target filter on these fields is refused, and what to use instead. The
 * API decides (`apps/api/src/services/targetFilterRefusal.ts`) and names the
 * fields; the sentence is the same for a job and for a flow.
 */
export function refusedTargetFilterMessage(fields: readonly string[]): string {
  return i18n.t('common:filters.targets.refusedFilter', { fields: fields.map(fieldLabel).join(', ') });
}

/** `runAction`'s `friendly` for a job that was refused for its filter; undefined for any other refusal. */
export function refusedJobFilterMessage(code: string, body: unknown): string | undefined {
  if (code !== 'TARGET_FILTER_REFUSED' || !body || typeof body !== 'object') return undefined;
  return messageOfFields((body as { fields?: unknown }).fields);
}

/** The same sentence for a job that was saved with the filter it already had; undefined when the answer names no fields. */
export function keptJobFilterMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  return messageOfFields((body as { refusedFilterFields?: unknown }).refusedFilterFields);
}

function messageOfFields(fields: unknown): string | undefined {
  const names = Array.isArray(fields) ? fields.filter((field): field is string => typeof field === 'string') : [];
  return names.length > 0 ? refusedTargetFilterMessage(names) : undefined;
}

import type { TFunction } from 'i18next';
import { buildResponseValidator, type TicketFormField } from '@breeze/shared';
import { formatNumber } from '../../lib/i18n/format';

type Issue = { code: string; maximum?: unknown };

/** The shared validator speaks English only, so its issue codes are put into words here. */
function answerError(t: TFunction<'tickets'>, field: TicketFormField | undefined, answer: unknown, issue: Issue): string {
  if (answer === undefined || field?.type === 'checkbox') return t('tickets:createTicketPage.answerErrors.required');
  if (issue.code === 'too_big' && typeof issue.maximum === 'number') return t('tickets:createTicketPage.answerErrors.tooLong', { max: formatNumber(issue.maximum) });
  if (field?.type === 'number') return t('tickets:createTicketPage.answerErrors.number');
  if (field?.type === 'date') return t('tickets:createTicketPage.answerErrors.date');
  if (field?.type === 'select') return t('tickets:createTicketPage.answerErrors.choice');
  return t('tickets:createTicketPage.answerErrors.form');
}

/**
 * Checks the answers of an intake form before they are sent (the API checks them again).
 * `errors` holds a sentence per field key; `__form` when no issue belongs to a field.
 */
export function checkFormAnswers(
  t: TFunction<'tickets'>,
  fields: TicketFormField[],
  answers: Record<string, unknown>,
): { responses: Record<string, unknown> } | { errors: Record<string, string> } {
  const parsed = buildResponseValidator(fields).safeParse(answers);
  if (parsed.success) return { responses: parsed.data as Record<string, unknown> };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = String(issue.path[0] ?? '');
    if (key && !errors[key]) errors[key] = answerError(t, fields.find((f) => f.key === key), answers[key], issue as Issue);
  }
  if (Object.keys(errors).length === 0) errors.__form = t('tickets:createTicketPage.answerErrors.form');
  return { errors };
}

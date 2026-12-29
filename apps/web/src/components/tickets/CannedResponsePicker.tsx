import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { renderTemplate, type TicketTemplateVars } from '@breeze/shared';
import { ActionMenu } from '../shared/ActionMenu';
import type { CannedResponse } from '../../lib/ticketResponseTemplatesApi';

interface Props {
  templates: CannedResponse[];
  /** Values substituted into the template body on insert (built from the ticket). */
  vars: TicketTemplateVars;
  onInsert: (text: string) => void;
  disabled?: boolean;
}

/** Menu that inserts a partner canned response (with merge variables resolved
 *  from the current ticket) into the reply composer. Self-hides when the partner
 *  has no templates so the toolbar stays clean. */
export default function CannedResponsePicker({ templates, vars, onInsert, disabled }: Props) {
  const { t } = useTranslation('tickets');
  if (templates.length === 0) return null;
  const label = t('cannedResponsePicker.button');
  const buttonClass = 'rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50';
  if (disabled) {
    return <button type="button" disabled data-testid="canned-picker-button" className={buttonClass}>{label}</button>;
  }
  return (
    <ActionMenu
      label={label}
      trigger={label}
      triggerClassName={buttonClass}
      testId="canned-picker-button"
      items={templates.map((template) => ({
        id: template.id,
        label: template.category ? `${template.category} · ${template.name}` : template.name,
        onSelect: () => onInsert(renderTemplate(template.body, vars)),
        testId: `canned-picker-option-${template.id}`,
      }))}
    />
  );
}

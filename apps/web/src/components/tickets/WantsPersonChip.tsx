import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { TICKET_ROW_CHIP_CLASS } from './ticketConfig';

interface Props {
  testId?: string;
  className?: string;
}

/** #13240 W07: the person who sent this Breeze Assist request asked for a
 *  person. One chip for the queue row and the focus header, in the attention
 *  tone (DESIGN.md chip-warning: waiting on a human, not an error). */
export default function WantsPersonChip({ testId, className }: Props) {
  const { t } = useTranslation('tickets');
  return (
    <span className={cn(TICKET_ROW_CHIP_CLASS, 'border-warning/30 bg-warning/15 text-warning-ink', className)} data-testid={testId}>
      {t('ticketQueueList.wantsPerson')}
    </span>
  );
}

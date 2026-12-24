import { useTranslation } from 'react-i18next';
import { requesterLabel, type RequesterSource, type TicketRequesterOption, type TicketRequesters } from '../../lib/ticketRequesters';
import ReadFailed from '../shared/ReadFailed';

export default function TicketRequesterOptions({ options }: { options: TicketRequesterOption[] }) {
  const { t } = useTranslation('tickets');
  const contacts = options.filter((option) => option.contactId);
  return <>
    {options.filter((option) => !option.contactId).map((option) => (
      <option key={option.id} value={option.id}>{requesterLabel(option)}</option>
    ))}
    {contacts.length > 0 && <optgroup label={t('requesterPicker.contacts')}>
      {contacts.map((option) => <option key={option.id} value={option.id}>{requesterLabel(option)}</option>)}
    </optgroup>}
  </>;
}

const FAILED: Record<RequesterSource, string> = {
  portalUsers: 'requesterPicker.portalUsersFailed',
  contacts: 'requesterPicker.contactsFailed',
};

/** Under the choice: each list that is missing from it, with Retry unless it was refused. */
export function TicketRequesterFailures({ requesters, testId }: { requesters: TicketRequesters; testId: string }) {
  const { t } = useTranslation(['tickets', 'common']);
  return <>
    {requesters.failures.map(({ source, error }) => {
      const message = t(/* i18n-dynamic */ FAILED[source]);
      const id = `${testId}-${source}-failed`;
      return error.kind === 'forbidden'
        ? <p key={source} role="alert" className="mt-1 text-xs text-muted-foreground" data-testid={id}>{message} {t('common:shared.accessDenied.message')}</p>
        : <ReadFailed key={source} message={message} onRetry={() => requesters.retry(source)} testId={id} retryTestId={`${id}-retry`} />;
    })}
  </>;
}

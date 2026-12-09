import { useTranslation } from 'react-i18next';
import { requesterLabel, type TicketRequesterOption } from '../../lib/ticketRequesters';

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

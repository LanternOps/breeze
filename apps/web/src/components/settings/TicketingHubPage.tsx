import { useTranslation } from 'react-i18next';
import { PageHeader } from '../shared/PageHeader';
import TicketingSettingsTabs from './TicketingSettingsTabs';

/**
 * Standalone `/settings/ticketing` page (M0). The Partner hub's Ticketing tab
 * now links here instead of embedding TicketingSettingsTabs directly.
 */
export default function TicketingHubPage() {
  const { t } = useTranslation('settings');
  return (
    <div className="space-y-6" data-testid="ticketing-hub-page">
      <PageHeader title={t('ticketingHubPage.heading')} description={t('ticketingHubPage.description')} />
      <TicketingSettingsTabs />
    </div>
  );
}

import '@/lib/i18n';
import { useTranslation } from 'react-i18next';

/** One whole sentence per thing and language, so that each one reads right. */
const TEXT = {
  peripheralPolicies: 'shared.siteLimitNotice.peripheralPolicies',
  ruleSets: 'shared.siteLimitNotice.ruleSets',
  dnsSecurity: 'shared.siteLimitNotice.dnsSecurity',
  alertDelivery: 'shared.siteLimitNotice.alertDelivery',
  customFields: 'shared.siteLimitNotice.customFields',
  aiForOffice: 'shared.siteLimitNotice.aiForOffice',
  promptTemplates: 'shared.siteLimitNotice.promptTemplates',
  aiAgents: 'shared.siteLimitNotice.aiAgents',
  scriptAuthoring: 'shared.siteLimitNotice.scriptAuthoring',
  identityRecipes: 'shared.siteLimitNotice.identityRecipes',
  aiDataPolicy: 'shared.siteLimitNotice.aiDataPolicy',
  googleWorkspace: 'shared.siteLimitNotice.googleWorkspace',
  microsoft365: 'shared.siteLimitNotice.microsoft365',
  signerGroups: 'shared.siteLimitNotice.signerGroups',
  defaultVerdict: 'shared.siteLimitNotice.defaultVerdict',
} as const;

/**
 * Why a person who could change these settings cannot: their access is limited
 * to some sites (`useSiteLimit() === 'limited'`) and the setting holds for the
 * whole organization. For a missing permission it is the wrong reason: show it
 * only to a person who has the permission.
 */
export default function SiteLimitNotice({ about }: { about: keyof typeof TEXT }) {
  const { t } = useTranslation('common');
  return (
    <p role="status" className="text-sm text-muted-foreground" data-testid="site-limit-notice">
      {t(/* i18n-dynamic */ TEXT[about])}
    </p>
  );
}

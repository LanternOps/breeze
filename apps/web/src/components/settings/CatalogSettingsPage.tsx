import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useJwtClaims } from '../../lib/authScope';
import { usePageHistory } from '../../lib/usePageHistory';
import { PageHeader } from '../shared/PageHeader';
import CatalogItemsTab from './CatalogItemsTab';
import CatalogDefaultsCard from './CatalogDefaultsCard';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';

export default function CatalogSettingsPage() {
  // The catalog's list keeps its search, filter, order and page in the address.
  usePageHistory();
  const { t } = useTranslation('settings');
  // Catalog routes enforce requireScope('partner','system') server-side. Gate
  // the page client-side so org-scope users get a clear "partner accounts only"
  // message instead of a misleading load error. The scope is
  // unknown until the token arrives, so only a confirmed 'organization' scope is
  // blocked here; everything else falls through to the server's own check.
  const jwt = useJwtClaims();
  const { register } = useUnsavedForms();
  const isOrgScoped = jwt.status === 'resolved' && jwt.claims.scope === 'organization';

  if (isOrgScoped) {
    return (
      <div className="space-y-6" data-testid="catalog-settings-page">
        <PageHeader title={t('catalogSettingsPage.productCatalog')} />
        <p
          className="text-center text-sm text-muted-foreground"
          data-testid="catalog-settings-org-scope"
        >
          {t('catalogSettingsPage.theProductCatalogIsAvailableToPartnerAccountsOnly')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="catalog-settings-page">
      <div>
        <PageHeader
          title={t('catalogSettingsPage.productCatalog')}
          description={t('catalogSettingsPage.manageHardwareSoftwareAndServiceItemsUsedAcrossQuotesCon')}
        />
        <a
          href="/integrations#distributors" data-testid="catalog-distributors-link"
          className="text-sm font-medium text-primary hover:underline"
        >
          {t('catalogSettingsPage.distributorsLink')}
        </a>
      </div>
      <UnsavedFormsContext.Provider value={register}>
        <CatalogDefaultsCard />
        <CatalogItemsTab />
      </UnsavedFormsContext.Provider>
    </div>
  );
}

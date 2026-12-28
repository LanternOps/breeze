import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useJwtClaims } from '../../lib/authScope';
import CatalogItemsTab from './CatalogItemsTab';
import CatalogDefaultsCard from './CatalogDefaultsCard';
import { UnsavedFormsContext, useUnsavedForms } from './unsavedForms';

export default function CatalogSettingsPage() {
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
        <div>
          <h1 className="text-xl font-semibold">{t('catalogSettingsPage.productCatalog')}</h1>
        </div>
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
        <h1 className="text-xl font-semibold">{t('catalogSettingsPage.productCatalog')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('catalogSettingsPage.manageHardwareSoftwareAndServiceItemsUsedAcrossQuotesCon')}</p>
        <a
          href="/integrations#distributors" data-testid="catalog-distributors-link"
          className="text-sm font-medium text-primary hover:underline"
        >
          {t('catalogSettingsPage.distributorsLink')}
        </a>
      </div>
      <UnsavedFormsContext.Provider value={register}>
        <CatalogDefaultsCard />
      </UnsavedFormsContext.Provider>
      <CatalogItemsTab />
    </div>
  );
}

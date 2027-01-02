import { useTranslation } from 'react-i18next';

/** In a form that is locked because the person may read alerts and not write them: which permission that takes. */
export default function PermissionMissing() {
  const { t } = useTranslation('alerts');
  return (
    <p data-testid="delivery-permission-missing" className="rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground">
      {t('deliveryPage.permissionMissing')}
    </p>
  );
}

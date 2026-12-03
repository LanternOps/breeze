import { useTranslation } from 'react-i18next';

export default function PrintersPage() {
  const { t } = useTranslation('monitoring');
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">{t('printers.title')}</h1>
    </div>
  );
}

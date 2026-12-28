import { useTranslation } from 'react-i18next';

export function BackupErrorDetail({ detail }: { detail: unknown }) {
  const { t } = useTranslation('backup');
  if (typeof detail !== 'string' || !detail.trim()) return null;
  return (
    <details className="mt-1 max-w-xl text-xs text-muted-foreground">
      <summary className="cursor-pointer hover:text-foreground">{t('deviceBackupTab.fullLog')}</summary>
      <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">{detail}</p>
    </details>
  );
}

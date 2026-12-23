import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

/** `pagination.total` of a list answer; undefined when the server sent none. */
export const listTotal = (payload: { pagination?: { total?: unknown } } | null): number | undefined => {
  const total = payload?.pagination?.total;
  return typeof total === 'number' ? total : undefined;
};

/** Says that the server has more rows than the page read. Draws nothing when the list is whole. */
export default function CisListCap({
  shown,
  total,
  searches = false,
}: {
  shown: number;
  total: number | undefined;
  /** The page searches and orders the rows it read, not all of them. */
  searches?: boolean;
}): JSX.Element | null {
  const { t } = useTranslation('security');
  if (total === undefined || total <= shown) return null;
  return (
    <p className="mt-4 text-sm text-muted-foreground" data-testid="cis-list-cap">
      {t('cisHardeningListCap.notice', { shown, total })}
      {searches && <> {t('cisHardeningListCap.searchHint')}</>}
    </p>
  );
}

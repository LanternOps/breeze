import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from './useSortedPages';

export type PrincipalKey = {
  id: string;
  name: string;
  keyPrefix: string;
  status: 'active' | 'revoked';
  expiresAt: string | null;
  rateLimit: number;
  lastUsedAt?: string | null;
};

export const isPast = (iso: string | null) => iso !== null && new Date(iso).getTime() <= Date.now();
/** The API stores no "expired": it refuses an active principal or key once its expiry is past. */
export const shownStatus = <S extends string>({ status, expiresAt }: { status: S; expiresAt: string | null }) =>
  status === 'active' && isPast(expiresAt) ? 'expired' : status;
export const dateTime = (iso: string) => formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' });

/** The keys of one service principal. `actions` is left out for a reader. */
export default function PrincipalKeys({ principal, actions }: {
  principal: { id: string; keys: PrincipalKey[] };
  actions?: (key: PrincipalKey) => ReactNode;
}) {
  const { t } = useTranslation('settings');
  const statusLabel = (key: PrincipalKey) => t(/* i18n-dynamic */ `partnerServicePrincipals.keyStatuses.${shownStatus(key)}`);
  const list = useSortedPages({
    rows: principal.keys,
    testId: `principal-keys-${principal.id}`,
    // Every principal has a list of its own, so the address holds none of them.
    inAddress: false,
    valueOf: {
      name: (key) => key.name,
      prefix: (key) => key.keyPrefix,
      status: statusLabel,
      expiry: (key) => (key.expiresAt ? Date.parse(key.expiresAt) : null),
      lastUsed: (key) => (key.lastUsedAt ? Date.parse(key.lastUsedAt) : null),
      rateLimit: (key) => key.rateLimit,
    },
  });
  const head = 'whitespace-nowrap px-0 py-2 pr-4';

  return (
    <>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <SortableTh {...list.column('name', t('partnerServicePrincipals.keyName'))} className={head} />
              <SortableTh {...list.column('prefix', t('partnerServicePrincipals.prefix'))} className={head} />
              <SortableTh {...list.column('status', t('partnerServicePrincipals.status'))} className={head} />
              <SortableTh {...list.column('expiry', t('partnerServicePrincipals.expiry'))} className={head} />
              <SortableTh {...list.column('lastUsed', t('partnerServicePrincipals.lastUsed'))} className={head} />
              <SortableTh {...list.column('rateLimit', t('partnerServicePrincipals.rateLimit'))} className={head} />
              {actions && <th className="sticky right-0 whitespace-nowrap bg-card py-2 pl-2 text-right font-medium">{t('partnerServicePrincipals.actions')}</th>}
            </tr>
          </thead>
          <tbody>
            {list.pageRows.map((key) => (
              <tr key={key.id} data-testid={`principal-key-${key.id}`} className="border-b last:border-0">
                <td className="py-2 pr-4">{key.name}</td>
                <td className="pr-4 font-mono">{key.keyPrefix}…</td>
                <td className="pr-4">{statusLabel(key)}</td>
                <td className="pr-4">{key.expiresAt ? dateTime(key.expiresAt) : t('partnerServicePrincipals.neverExpires')}</td>
                <td className="pr-4">{key.lastUsedAt ? dateTime(key.lastUsedAt) : t('partnerServicePrincipals.neverUsed')}</td>
                <td className="pr-4">{t('partnerServicePrincipals.perHour', { limit: formatNumber(key.rateLimit) })}</td>
                {actions && <td className="sticky right-0 space-x-2 whitespace-nowrap bg-card pl-2 text-right">{actions(key)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
    </>
  );
}

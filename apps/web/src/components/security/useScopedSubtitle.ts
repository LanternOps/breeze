import type { TFunction } from 'i18next';
import { useOrgScope } from '../../hooks/useOrgScope';

/** Whose figures a page of totals shows, after its subtitle. Until the choice in the header is known, it says nothing. */
export function useScopedSubtitle(subtitle: string, t: TFunction<'security'>): string {
  const scope = useOrgScope();
  if (scope.scope === 'all') return `${subtitle} · ${t('security:securityScope.all')}`;
  return scope.org ? `${subtitle} · ${t('security:securityScope.org', { name: scope.org.name })}` : subtitle;
}

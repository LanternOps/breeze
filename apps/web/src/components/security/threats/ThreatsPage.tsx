import '@/lib/i18n';
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { PageHeader } from '../../shared/PageHeader';
import { LoadingState } from '../../shared/states/LoadingState';
import { FindingList, withoutOrganization } from './FindingList';
import { FINDINGS_PREFIX, THREATS_PATH } from './findingLinks';
import { threatsHrefFromOld } from './oldThreatLinks';

const LIST_ID = 'security-threats';
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** An address of the old Threats page becomes the one that shows the same rows here. */
function rewriteOldAddress(): void {
  const { hash, search } = window.location;
  const next = threatsHrefFromOld(THREATS_PATH, hash);
  if (next !== null) replaceUrl(window.location.pathname + search + next.slice(THREATS_PATH.length));
}

/** The list as it is for the next organization: page one, no open finding, and no organization of its own. */
function hashAcrossOrgSwitch(): string | null {
  const opts = { hashPrefix: FINDINGS_PREFIX };
  const now = parseListHash(window.location.hash, opts);
  return writeListHash('', { ...now, filter: withoutOrganization(now.filter), page: 1 }, opts) || null;
}

/** Security > Threats: what every source found, in one list. */
export function ThreatsPage(): JSX.Element {
  usePageHistory();
  const { t } = useTranslation('threats');
  // This hook subscribes before the list below exists, so on every change of
  // the hash an old address is rewritten before the list reads it.
  // On Back the address is already another page's while this one is still there.
  const page = useRef<string | null>(null);
  useHashState<null>(null, () => {
    page.current ??= window.location.pathname;
    if (window.location.pathname === page.current) rewriteOldAddress();
    return null;
  });
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);
  useEffect(() => keepHashAcrossOrgSwitch(hashAcrossOrgSwitch), []);

  return (
    <div className="space-y-6" data-testid="threats-page">
      <PageHeader icon={<ShieldAlert className="h-5 w-5" />} title={t('threats:title')} description={t('threats:description')} />
      {ready ? <FindingList listId={LIST_ID} testId="findings" /> : <LoadingState layout="rows" columns={8} testId="findings-settling" />}
    </div>
  );
}

export default ThreatsPage;

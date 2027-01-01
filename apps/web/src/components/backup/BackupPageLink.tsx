import type { MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useRecordOrgId } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { useOrgStore } from '@/stores/orgStore';
import '../../lib/i18n';

/**
 * A link from a device record to the backup page. That page reads the
 * organization of the header and its address names none, so the link switches
 * the header to the organization of the record first.
 */
export default function BackupPageLink({ hash, label, testId, children }: {
  /** The address on the backup page, without the leading `#`, from the writer of its tab. */
  hash: string;
  /** What a screen reader says, when the visible text alone does not name the target. */
  label?: string;
  testId?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const orgId = useRecordOrgId();
  const href = `/backup#${hash}`;

  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const { currentOrgId, organizations } = useOrgStore.getState();
    if (!orgId || currentOrgId === orgId) {
      void navigateTo(href);
      return;
    }
    const name = organizations.find((org) => org.id === orgId)?.name ?? t('labels.organization');
    void applyOrgSwitch(orgId, t('layout.org.toast.switched', { name }), href);
  };

  return (
    <a href={href} aria-label={label} data-testid={testId} onClick={open} className="text-primary hover:underline">
      {children}
    </a>
  );
}

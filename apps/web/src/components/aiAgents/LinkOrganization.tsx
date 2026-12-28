import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { useOrgStore } from '../../stores/orgStore';

const buttonClass = 'font-medium underline hover:text-foreground';

/**
 * The address names another organization than the one of the header, whose rows
 * are the ones shown. Says so, and switches to the one of the link.
 */
export function LinkOrganizationNotice({ orgId, onStay, testId }: {
  /** The organization of the address, '' for none. */
  orgId: string;
  /** Takes the organization out of the address. */
  onStay: () => void;
  testId: string;
}) {
  const { t } = useTranslation('settings');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const loaded = useOrgStore((s) => s.organizationsLoaded);
  if (!orgId || !currentOrgId || orgId === currentOrgId) return null;
  const linked = organizations.find((org) => org.id === orgId);
  // Before the list is read, nobody knows whether the person may see it.
  if (!linked && !loaded) return null;
  const current = organizations.find((org) => org.id === currentOrgId)?.name ?? '—';
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning"
    >
      <span className="min-w-0 break-words">
        {linked
          ? t('aiAgentsRuns.organization.otherInLink', { linked: linked.name, current })
          : t('aiAgentsRuns.organization.unknownInLink', { current })}
      </span>
      {linked && (
        <button
          type="button"
          data-testid={`${testId}-switch`}
          className={buttonClass}
          onClick={() => void applyOrgSwitch(linked.id, t('common:layout.org.toast.switched', { name: linked.name }))}
        >
          {t('aiAgentsRuns.organization.switchTo', { name: linked.name })}
        </button>
      )}
      <button type="button" data-testid={`${testId}-stay`} className={buttonClass} onClick={onStay}>
        {t('aiAgentsRuns.organization.stay', { name: current })}
      </button>
    </div>
  );
}

/**
 * Whether a read was refused because of the organization it was filtered to:
 * one the person may not see (403) or no organization at all (400). A refusal
 * for an organization they know has another reason.
 */
export function useOrganizationRefused(orgId: string, status: number | null): boolean {
  const known = useOrgStore((s) => s.organizations.some((org) => org.id === orgId));
  return Boolean(orgId) && !known && (status === 400 || status === 403);
}

/** In place of the rows. No Retry: it cannot help. */
export function OrganizationRefused({ onClear, testId }: { onClear: () => void; testId: string }) {
  const { t } = useTranslation('settings');
  return (
    <div role="alert" data-testid={testId} className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
      <p className="text-sm text-destructive">{t('aiAgentsRuns.organization.refused')}</p>
      <button
        type="button"
        data-testid={`${testId}-clear`}
        onClick={onClear}
        className="mt-3 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
      >
        {t('aiAgentsRuns.organization.showAll')}
      </button>
    </div>
  );
}

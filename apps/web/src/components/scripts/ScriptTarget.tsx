import { useCallback, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useJwtClaims } from '@/lib/authScope';
import { useOrgStore } from '../../stores/orgStore';
import { Dialog } from '../shared/Dialog';
import ReadFailed from '../shared/ReadFailed';
import type { Script } from './ScriptList';
import { useScriptOwnerLock } from './useScriptLock';

type ScriptTargetFieldProps = {
  /** The id and the test id of the choice; `-help` is added for the line below it. */
  id: string;
  label: string;
  /** An organization, 'partner' for all of them, or '' while nothing is chosen. */
  value: string;
  onChange: (value: string) => void;
  organizations: { id: string; name: string }[];
  /** Offers "all organizations" too. */
  allOrgs?: boolean;
  disabled?: boolean;
  /** Said below the choice. */
  help?: string;
};

/** Whom a script goes to: in the window of the library, and in the one that asks before a script is duplicated. */
export function ScriptTargetField({ id, label, value, onChange, organizations, allOrgs = false, disabled, help }: ScriptTargetFieldProps) {
  const { t } = useTranslation('scripts');
  return (
    <>
      <label htmlFor={id} className="block text-sm font-medium">{label}</label>
      <select
        id={id}
        data-testid={id}
        value={value}
        onChange={event => onChange(event.target.value)}
        disabled={disabled}
        aria-describedby={help ? `${id}-help` : undefined}
        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
      >
        {allOrgs && <option value="partner">{t('scriptsPage.library.allOrgs')}</option>}
        <option value="" disabled>{t('scriptsPage.library.chooseOrg')}</option>
        {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
      </select>
      {help && <p id={`${id}-help`} data-testid={`${id}-help`} className="text-sm text-muted-foreground">{help}</p>}
    </>
  );
}

/**
 * What a copy of a script needs to have an owner: 'ask' when the person has to choose an
 * organization, else the one to send (without one, the server finds the owner by itself).
 * It mirrors `resolveScriptCloneScope` (`apps/api/src/services/scriptWrite.ts`), which decides.
 */
export function useCopyOwner(): (script: Pick<Script, 'orgId' | 'partnerId' | 'isSystem'>) => 'ask' | { orgId?: string } {
  const ownerLock = useScriptOwnerLock();
  const session = useJwtClaims();
  const scope = session.status === 'resolved' ? session.claims.scope : null;
  const { organizations, organizationsLoaded } = useOrgStore();
  return useCallback((script) => {
    const lacksOwner = scope === 'partner'
      ? script.isSystem || ownerLock(script) === 'partnerWide'
      : scope === 'system' && (script.isSystem || !script.orgId);
    if (!lacksOwner) return {};
    // The organizations of the system can be those of one partner only, so it always chooses.
    return scope === 'partner' && organizationsLoaded && organizations.length === 1 ? { orgId: organizations[0].id } : 'ask';
  }, [ownerLock, scope, organizations, organizationsLoaded]);
}

/** Asks which organization a copy goes to. It stays while the copy is made, and after a refusal, to choose another one. */
export function ScriptCopyWindow({ busy, onCopy, onClose }: { busy: boolean; onCopy: (orgId: string) => void; onClose: () => void }) {
  const { t } = useTranslation(['scripts', 'common']);
  const { organizations, organizationsLoaded, currentOrgId, error, fetchOrganizations } = useOrgStore();
  const [chosen, setChosen] = useState<string | null>(null);
  const titleId = useId();
  const messageId = useId();
  const suggested = currentOrgId ?? (organizations.length === 1 ? organizations[0].id : null);
  const target = organizations.find(({ id }) => id === (chosen ?? suggested))?.id ?? '';
  const none = organizations.length === 0;
  const close = () => { if (!busy) onClose(); };

  return (
    <Dialog open onClose={close} title={t('scriptList.actions.duplicateTitle')} labelledBy={titleId} describedBy={messageId} maxWidth="md" className="p-6">
      <div data-testid="script-copy-dialog">
        <h2 id={titleId} className="text-lg font-semibold">{t('scriptList.actions.duplicateTitle')}</h2>
        <p id={messageId} className="mt-1 text-sm text-muted-foreground">{t('scriptsPage.copy.message')}</p>
        <div className="mt-4 space-y-2">
          {none && error ? (
            <ReadFailed message={t('common:layout.orgLoadFailed.title')} onRetry={fetchOrganizations} testId="script-copy-target-failed" />
          ) : (
            <ScriptTargetField
              id="script-copy-target"
              label={t('scriptsPage.copy.target')}
              value={target}
              onChange={setChosen}
              organizations={organizations}
              disabled={busy}
              help={!none ? undefined : organizationsLoaded ? t('common:layout.org.noneAvailable') : t('common:states.loading')}
            />
          )}
        </div>
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button
            type="button"
            onClick={close}
            disabled={busy}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={() => onCopy(target)}
            disabled={busy || target === ''}
            aria-busy={busy || undefined}
            data-testid="script-copy-confirm"
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('scriptEditPage.actions.duplicate')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

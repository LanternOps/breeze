import { useTranslation } from 'react-i18next';
import type { ScriptVersionDto } from '@breeze/shared';
import '@/lib/i18n';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { loadErrorFromStatus, useRead } from '../shared/states';

type Names = Record<string, string>;

/** Accounts open with `users:read`, and for a partner user only with access to all organizations (the rule of the users route). */
function useReadsAccounts(): boolean {
  const { can } = usePermissions();
  const claims = useJwtClaims();
  const allOrgs = useAuthStore((s) => s.user?.canManagePartnerWide === true);
  const isPartner = claims.status === 'resolved' && claims.claims.scope === 'partner';
  return can('users', 'read') && (!isPartner || allOrgs);
}

/** Who is missing in the answer has no name to show: a removed account, or one that this user may not see. */
async function loadNames(ids: string): Promise<Names> {
  const names: Names = {};
  await Promise.all(ids.split(',').map(async (id) => {
    let response: Response;
    try {
      response = await fetchWithAuth(`/users/${id}`);
    } catch (err) {
      console.warn('[ScriptApprover] could not read the name of an approver', err);
      return;
    }
    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      throw loadErrorFromStatus(401, null);
    }
    if (!response.ok) {
      if (response.status !== 403 && response.status !== 404) console.warn('[ScriptApprover] reading the name of an approver answered', response.status);
      return;
    }
    try {
      const user = (await response.json()) as { name?: string | null; email?: string | null };
      const name = user.name || user.email;
      if (name) names[id] = name;
    } catch (err) {
      console.warn('[ScriptApprover] the answer about an approver could not be read', err);
    }
  }));
  return names;
}

/** The names of the people who approved these versions, which carry only an id. Undefined: not known; null: not read yet. */
export function useApproverNames(versions: ScriptVersionDto[]): (version: ScriptVersionDto) => string | null | undefined {
  const readsAccounts = useReadsAccounts();
  const me = useAuthStore((s) => s.user);
  const unnamed = versions.flatMap((v) => (v.approvedBy && !v.approverName && v.approvedBy !== me?.id ? [v.approvedBy] : []));
  const ids = [...new Set(unnamed)].sort().join(',');
  const read = useRead(ids && readsAccounts ? ids : null, loadNames);
  return (v) => {
    if (v.approverName) return v.approverName;
    if (!v.approvedBy) return undefined;
    if (v.approvedBy === me?.id) return me.name || me.email;
    return read.data ? read.data[v.approvedBy] : read.loading ? null : undefined;
  };
}

/** "Approved by …": the person with a link to their account, and how it was approved in words. */
export function ScriptApprover({ version, name, testId }: { version: ScriptVersionDto; name?: string | null; testId?: string }) {
  const { t } = useTranslation(['scripts', 'common']);
  const readsAccounts = useReadsAccounts();
  // The own name comes without a read, so nothing says that the list of users opens for this person.
  const isMe = useAuthStore((s) => s.user?.id) === version.approvedBy;
  const { approvedBy, approvalMethod } = version;
  const method = approvalMethod && t(/* i18n-dynamic */ `scriptVersionHistory.approvalMethod.${approvalMethod}`);
  const person = approvedBy || name;
  return (
    <p data-testid={testId} className="text-muted-foreground [overflow-wrap:anywhere]">
      <span className="font-medium">{t('provenance.approvedBy')}: </span>
      {!person ? (method || t('common:states.unknown')) : (
        <>
          {name && approvedBy && !isMe && readsAccounts
            ? <a href={`/settings/users#${encodeURIComponent(approvedBy)}`} className={`${ENTITY_LINK_CLASS} text-primary`}>{name}</a>
            : name === null ? '…' : name ?? t('scriptVersionHistory.nameUnavailable')}
          {method ? ` (${method})` : ''}
        </>
      )}
    </p>
  );
}

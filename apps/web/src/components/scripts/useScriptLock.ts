import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { ACCOUNT_READ_LIMIT_MS, fetchAndApplyPreferences, useAuthStore } from '@/stores/auth';
import type { Script } from './ScriptList';

/** Why a script cannot be changed here: its owner, or the permission of the person. */
export type ScriptLock = 'builtIn' | 'provider' | 'partnerWide' | 'noWrite';
type Owner = Pick<Script, 'orgId' | 'partnerId' | 'isSystem'>;

/**
 * Why this person may not change or delete a script, as far as its owner decides
 * it: null when nothing is in the way, undefined while the session is not read
 * yet. It mirrors `authorizeScriptWrite` (`apps/api/src/services/scriptWrite.ts`).
 * UX only: the API checks again, and the permission is asked for separately.
 */
export function useScriptOwnerLock(): (script: Owner) => ScriptLock | null | undefined {
  const session = useJwtClaims();
  const scope = session.status === 'resolved' ? session.claims.scope : undefined;
  const wide = useAuthStore((s) => s.user?.canManagePartnerWide);
  return useCallback(({ orgId, partnerId, isSystem }) => {
    if (!isSystem && (orgId || !partnerId)) return null;
    if (scope === undefined) return undefined;
    if (scope === 'system') return null;
    if (isSystem) return 'builtIn';
    if (scope !== 'partner') return 'provider';
    return wide === false ? 'partnerWide' : null;
  }, [scope, wide]);
}

/** The permissions are not there after the time a read of the account gets: it failed, and is not tried again. */
export function usePermissionsUnread(unknown: boolean): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!unknown) return;
    const timer = setTimeout(() => setLate(true), ACCOUNT_READ_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [unknown]);
  return unknown && late;
}

/** The rights in the browser can be from sign-in: one that is missing is asked for once more, once for each page view. */
export function useRightsReadAgain(missing: boolean): void {
  const asked = useRef(false);
  useEffect(() => {
    if (!missing || asked.current) return;
    asked.current = true;
    void fetchAndApplyPreferences();
  }, [missing]);
}

/** The same for the form of a script, which Save needs `scripts:write` for. A new script (null) has no owner yet. */
export function useScriptLock(script: Owner | null): ScriptLock | null | undefined {
  const { permissions, can } = usePermissions();
  const ownerLock = useScriptOwnerLock();
  const unread = usePermissionsUnread(permissions === undefined);
  const lock = ((): ScriptLock | null | undefined => {
    // A failed read must not take Save from who may save: then the API decides.
    if (permissions === undefined && !unread) return undefined;
    if (permissions !== undefined && !can('scripts', 'write')) return 'noWrite';
    return script ? ownerLock(script) : null;
  })();
  // The form needs the variables too, also of a script that no right opens.
  useRightsReadAgain(lock === 'noWrite' || lock === 'partnerWide' || (permissions !== undefined && !can('variables', 'read')));
  return lock;
}

/** What a person reads about it. */
export function scriptLockText(t: TFunction, lock: ScriptLock): string {
  switch (lock) {
    case 'builtIn': return t('scripts:scriptList.bulk.codes.SYSTEM_SCRIPT_READ_ONLY');
    case 'provider': return t('scripts:scriptForm.readOnly.provider');
    case 'partnerWide': return t('scripts:scriptForm.availability.partnerWideReadOnly');
    case 'noWrite': return t('scripts:scriptForm.readOnly.noWrite');
  }
}

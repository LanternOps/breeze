import { createContext, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '@/stores/auth';

/**
 * Whether this person may use a control whose route asks for `resource:action`
 * (and, with `partnerWide`, for the right to change what holds for every
 * organization). False only when it is known that they may not: a page that is
 * read again must not lock a form while /users/me is still on its way.
 *
 * UX only: every route checks the same again.
 */
export function useMayChange(
  resource: PermissionResource,
  action: PermissionAction,
  { partnerWide = false }: { partnerWide?: boolean } = {},
): boolean {
  const { permissions, can } = usePermissions();
  const wide = useAuthStore((s) => s.user?.canManagePartnerWide);
  return (permissions === undefined || can(resource, action)) && (!partnerWide || wide !== false);
}

/** The same for the record of an organization, whose route also lets a platform administrator of the system scope in. */
export function useMayChangeOrganization(): boolean {
  const granted = useMayChange('organizations', 'write');
  const platformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin) === true;
  const session = useJwtClaims();
  return granted || (platformAdmin && session.status === 'resolved' && session.claims.scope === 'system');
}

/** The organization's rules for agents (certificates, log forwarding). Their routes ask for `orgs:write`. */
export function useMayChangeAgentRules(): boolean {
  return useMayChange('orgs' as PermissionResource, 'write');
}

/** Ticket statuses and priorities: their routes ask for an administrator of the whole partner as well. */
export function useMayChangeTicketSetup(): boolean {
  const granted = useMayChange('tickets', 'write', { partnerWide: true });
  const everything = useMayChange('*' as PermissionResource, '*' as PermissionAction);
  const platformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin) === true;
  return granted && (everything || platformAdmin);
}

/** True below a page that says above all its cards that nothing in them can be changed. */
export const ReadOnlySaidAbove = createContext(false);

/** Says above a form why nothing in it can be changed. `text` takes the place of the sentence about settings. */
export function ReadOnlyNote({ allowed, text, className = 'mb-4' }: { allowed: boolean; text?: string; className?: string }) {
  const { t } = useTranslation('settings');
  const saidAbove = useContext(ReadOnlySaidAbove);
  if (allowed || saidAbove) return null;
  return (
    <p role="note" className={`rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground ${className}`} data-testid="settings-read-only">
      {text ?? t('permissionFieldset.readOnly')}
    </p>
  );
}

/** Around fields that are locked for good, not only while something is saved: they look so (`globals.css`). */
export const lockedFields = (allowed: boolean) => (allowed ? '' : 'locked-fields');

/**
 * A form that a person without the right to save it can read, but not change.
 * The children stay mounted when the answer arrives, so no typed text is lost.
 */
export default function PermissionFieldset({ allowed, note = true, className = '', children }: {
  allowed: boolean;
  /** False where one note above several of these says it. */
  note?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <>
      {note && <ReadOnlyNote allowed={allowed} />}
      <fieldset disabled={!allowed} className={`m-0 min-w-0 border-0 p-0 ${lockedFields(allowed)} ${className}`}>{children}</fieldset>
    </>
  );
}

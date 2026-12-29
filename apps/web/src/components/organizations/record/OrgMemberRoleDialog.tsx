import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Dialog } from '@/components/shared/Dialog';
import type { RoleOption } from '@/components/settings/UserInviteForm';

export interface OrgMemberRoleDialogProps {
  member: { name: string; email: string; roleId: string; role: string };
  roles: RoleOption[];
  submitting: boolean;
  errorMessage?: string;
  /** Called with the new role; not called when the role stays as it is. */
  onSubmit: (roleId: string) => void;
  onClose: () => void;
}

/** Gives a member of one organization another of its roles. */
export default function OrgMemberRoleDialog({ member, roles, submitting, errorMessage, onSubmit, onClose }: OrgMemberRoleDialogProps) {
  const { t } = useTranslation(['organizations', 'settings', 'common']);
  const [roleId, setRoleId] = useState(member.roleId);
  // The member's own role stays on the list while the others are read, and after one is deleted.
  const options = roles.some((role) => role.id === member.roleId)
    ? roles
    : [{ id: member.roleId, name: member.role }, ...roles];

  return (
    <Dialog open onClose={onClose} title={t('orgRecord.users.changeRole.title')} labelledBy="org-member-role-title" className="p-6">
      <form
        data-testid="org-member-role-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (submitting) return;
          // The same role again would sign the member out for nothing.
          if (roleId === member.roleId) onClose();
          else onSubmit(roleId);
        }}
        className="space-y-5"
      >
        <div className="space-y-1">
          <h2 id="org-member-role-title" className="text-lg font-semibold">
            {t('orgRecord.users.changeRole.title')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('orgRecord.users.changeRole.description', { name: member.name || member.email })}
          </p>
        </div>
        <div className="space-y-2">
          <label htmlFor="org-member-role" className="text-sm font-medium">
            {t('settings:usersPage.fields.role')}
          </label>
          <select
            id="org-member-role"
            data-testid="org-member-role-select"
            value={roleId}
            onChange={(e) => setRoleId(e.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {options.map((role) => (
              <option key={role.id} value={role.id}>
                {role.name}
              </option>
            ))}
          </select>
        </div>
        {errorMessage && (
          <div
            role="alert"
            data-testid="org-member-role-error"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {errorMessage}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            data-testid="org-member-role-cancel"
            onClick={onClose}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            data-testid="org-member-role-submit"
            aria-disabled={submitting || undefined}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {submitting ? t('common:states.saving') : t('settings:usersPage.actions.saveChanges')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

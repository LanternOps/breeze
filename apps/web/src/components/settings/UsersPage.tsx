import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import UserList, { type User } from './UserList';
import UserInviteForm, { type RoleOption } from './UserInviteForm';
import { showInviteDelivery, type InviteDelivery } from './inviteDelivery';
import { toUserRow } from './userRow';
import MoveUserToOrgDialog from './MoveUserToOrgDialog';
import { useCanMoveToOrg } from './moveToOrg';
import OrgAccessFields, { type OrgAccessLevel } from './OrgAccessFields';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '../../stores/auth';
import { runAction, handleActionError } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { isLostAnswer, useLostAnswer } from '@/lib/useLostAnswer';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { useJwtClaims } from '../../lib/authScope';
import { formatDate } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import AccessDenied from '../shared/AccessDenied';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { useDiscardGuard } from './useDiscardGuard';

type ModalMode = 'closed' | 'invite' | 'edit' | 'remove' | 'resetMfa' | 'move';

/**
 * #10111 — the user id in `#<userId>`. Wisp links a user as
 * `/settings/users#<encodeURIComponent(id)>` (`wispEntityHref`), and that href
 * is persisted on Wisp link rows, so this page owns resolving it.
 */
function userIdFromHash(hash: string): string | null {
  // The keys of the list (`users.size=50`) stand behind it.
  const raw = hash.replace(/^#/, '').split('&')[0]!;
  if (!raw || raw.includes('=')) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

type InviteFormValues = {
  email: string;
  name: string;
  roleId: string;
  orgAccess?: 'all' | 'selected' | 'none';
  orgIds?: string;
};

export default function UsersPage() {
  const { t } = useTranslation('settings');
  const jwt = useJwtClaims();
  // GET /users lists by the session's scope, never by the selected customer.
  const listOwner =
    jwt.status === 'resolved' && (jwt.claims.scope === 'partner' || jwt.claims.scope === 'organization')
      ? jwt.claims.scope
      : undefined;
  const currentUser = useAuthStore((s) => s.user);
  const organizations = useOrgStore((s) => s.organizations);
  const canMoveToOrg = useCanMoveToOrg();
  const { can } = usePermissions();
  const canInvite = can('users', 'invite');
  const canWrite = can('users', 'write');
  const canDelete = can('users', 'delete');
  const rootRef = useRef<HTMLDivElement>(null);
  // The row a move was started from goes away with the person.
  const keepFocus = useFocusAfterAction(rootRef);
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<RoleOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // Distinct from `error`: a 403 is a permission denial, not a transient load
  // failure, so it renders the access-denied state (no misleading retry button).
  const [forbidden, setForbidden] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Edit-modal role choice; null while the role was not touched.
  const [editRoleId, setEditRoleId] = useState<string | null>(null);
  // #7034: Edit-modal draft of the selected partner member's organization reach.
  const [editOrgAccess, setEditOrgAccess] = useState<OrgAccessLevel>('none');
  const [editOrgIds, setEditOrgIds] = useState<string[]>([]);
  const [editOrgIdsError, setEditOrgIdsError] = useState<string>();
  const [editRefusals, setEditRefusals] = useState(0);
  // #10111 — user selected by the URL hash (Wisp entity links).
  const [linkedUserId, setLinkedUserId] = useState<string | null>(null);
  // Scroll to the linked row once per navigation, not again after each
  // refetch remounts the list. A hash navigation re-arms it.
  const scrolledToUserIdRef = useRef<string | null>(null);
  const [linkCount, setLinkCount] = useState(0);

  useEffect(() => {
    const applyHash = () => {
      scrolledToUserIdRef.current = null;
      setLinkedUserId(userIdFromHash(window.location.hash));
      setLinkCount((n) => n + 1);
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  /**
   * `background`: what is on screen stays, with the dialog that asked for it.
   * `quiet`: the dialog says itself that the read failed. Answers the rows, or
   * null when there are none to go by.
   */
  const fetchUsers = useCallback(async (background = false, quiet = false): Promise<User[] | null> => {
    const read = ++readRef.current;
    try {
      if (!background) setLoading(true);
      setError(undefined);
      setForbidden(false);
      const response = await fetchWithAuth('/users');
      if (read !== readRef.current) return null;
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return null;
        }
        if (response.status === 403) {
          setForbidden(true);
          return null;
        }
        throw new Error(t('usersPage.errors.fetchUsers'));
      }
      const data = await response.json();
      if (read !== readRef.current) return null;
      const rows: User[] = (data.data ?? []).map((u: Record<string, unknown>) =>
        toUserRow(u, at => (at ? formatDate(at) : t('usersPage.never')))
      );
      setUsers(rows);
      return rows;
    } catch (err) {
      if (read === readRef.current && !quiet) setError(err instanceof Error ? err.message : t('usersPage.errors.generic'));
      return null;
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, []);

  const fetchRoles = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/users/roles');
      if (!response.ok) return;
      const data = await response.json();
      setRoles(
        (data.data ?? []).map((r: Record<string, unknown>) => ({
          id: r.id as string,
          name: r.name as string,
          scope: r.scope as string,
          description: r.description as string | null | undefined
        }))
      );
    } catch {
      // roles will remain empty; form still works
    }
  }, []);

  useEffect(() => {
    fetchUsers();
    fetchRoles();
  }, [fetchUsers, fetchRoles]);

  const handleInvite = () => {
    setSelectedUser(null);
    setModalMode('invite');
  };

  const handleEdit = (user: User) => {
    setSelectedUser(user);
    setEditRoleId(null);
    setEditOrgAccess(user.orgAccess ?? 'none');
    setEditOrgIds(user.orgIds ?? []);
    setEditOrgIdsError(undefined);
    setModalMode('edit');
  };

  // Organization access is a partner-membership field (absent on org-scope
  // rows) and the API refuses changing your own, so the section is hidden then.
  const canEditOrgAccess = (user: User | null): user is User =>
    Boolean(canInvite && user && user.orgAccess !== undefined && user.id !== currentUser?.id);

  const orgAccessChanged = (user: User): boolean => {
    if (!canEditOrgAccess(user)) return false;
    if (editOrgAccess !== user.orgAccess) return true;
    const previous = user.orgIds ?? [];
    return editOrgAccess === 'selected' &&
      (editOrgIds.length !== previous.length || editOrgIds.some(id => !previous.includes(id)));
  };

  const handleRemove = (user: User) => {
    keepFocus();
    setSelectedUser(user);
    setModalMode('remove');
  };

  const handleResetMfa = (user: User) => {
    setSelectedUser(user);
    setModalMode('resetMfa');
  };

  const handleMoveToOrg = (user: User) => {
    keepFocus();
    setSelectedUser(user);
    setModalMode('move');
  };

  const handleConfirmResetMfa = async () => {
    if (!selectedUser) return;

    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/users/${selectedUser.id}/mfa/reset`, {
            method: 'POST'
          }),
        errorFallback: t('usersPage.errors.resetMfa'),
        onUnauthorized: handleSessionExpired,
      });

      // The server has answered: the question goes, and the list is read behind it.
      handleCloseModal();
      showToast({ type: 'success', message: t('usersPage.toasts.mfaReset', { email: selectedUser.email }) });
      void fetchUsers(true);
    } catch (err) {
      // runAction toasted the failure; the confirmation modal stays open.
      handleActionError(err, t('usersPage.errors.resetMfa'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendInvite = async (user: User) => {
    try {
      const body = await runAction<InviteDelivery>({
        request: () =>
          fetchWithAuth('/users/resend-invite', {
            method: 'POST',
            body: JSON.stringify({ userId: user.id })
          }),
        errorFallback: t('usersPage.errors.resendInvite'),
        onUnauthorized: handleSessionExpired,
      });

      showInviteDelivery(t, 'resend', user.email, body);
      void fetchUsers(true);
    } catch (err) {
      handleActionError(err, t('usersPage.errors.resendInvite'));
    }
  };

  const lostInvite = useLostAnswer();
  const handleCloseModal = () => {
    lostInvite.clear();
    setModalMode('closed');
    setSelectedUser(null);
  };

  const currentRoleId = roles.find(r => r.name === selectedUser?.role)?.id;
  const editRoleDescription = roles.find(r => r.id === (editRoleId ?? currentRoleId))?.description?.trim();
  const editDirty =
    !forbidden && modalMode === 'edit' &&
    selectedUser !== null &&
    ((editRoleId !== null && editRoleId !== currentRoleId) || orgAccessChanged(selectedUser));
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: editDirty,
    busy: submitting,
    onClose: handleCloseModal,
  });

  const wasListed = useRef(false);
  /** After an invitation without an answer: the list shows whether the person was added. */
  const lookForInvited = async (email: string) => {
    const rows = await fetchUsers(true, true);
    if (!rows) throw new Error('the users could not be read');
    const person = rows.find(user => user.email.toLowerCase() === email.toLowerCase());
    // In the list before the press: that says nothing of this invitation.
    if (!person || wasListed.current) return null;
    return () => {
      handleCloseModal();
      const [type, message] = person.inviteMail === 'sent' ? ['success', t('usersPage.lostInvite.foundSent', { email })] as const
        : person.inviteMail === 'pending' ? ['success', t('usersPage.lostInvite.foundPending', { email })] as const
        : person.inviteMail === 'not_sent' ? ['warning', t('usersPage.lostInvite.foundNotSent', { email })] as const
        : ['warning', t('usersPage.lostInvite.foundUnknown', { email })] as const;
      showToast({ type, message });
    };
  };

  const handleInviteSubmit = async (values: InviteFormValues) => { await lostInvite.press(() => sendInvite(values)); };

  const sendInvite = async (values: InviteFormValues) => {
    wasListed.current = users.some(user => user.email.toLowerCase() === values.email.toLowerCase());
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        email: values.email,
        name: values.name,
        roleId: values.roleId
      };

      // Organization reach belongs to a partner member: the API refuses the
      // field in a session of an organization.
      const withOrgAccess = listOwner !== 'organization';
      if (withOrgAccess && values.orgAccess) {
        payload.orgAccess = values.orgAccess;
      }

      if (withOrgAccess && values.orgAccess === 'selected' && values.orgIds) {
        payload.orgIds = values.orgIds
          .split(',')
          .map(id => id.trim())
          .filter(Boolean);
      }

      const body = await runAction<InviteDelivery>({
        request: () =>
          fetchWithAuth('/users/invite', {
            method: 'POST',
            body: JSON.stringify(payload)
          }),
        errorFallback: t('usersPage.errors.sendInvite'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: data => requireApiAnswer(data) as InviteDelivery,
        onUnauthorized: handleSessionExpired,
      });

      handleCloseModal();
      showInviteDelivery(t, 'invite', values.email, body);
      void fetchUsers(true);
    } catch (err) {
      if (isLostAnswer(err)) {
        lostInvite.begin(() => lookForInvited(values.email), () => {
          showToast({ type: 'warning', message: t('usersPage.lostInvite.closed', { email: values.email }) });
          void fetchUsers(true);
        });
      } else handleActionError(err, t('usersPage.errors.sendInvite'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditSubmit = async (values: InviteFormValues) => {
    if (!selectedUser) return;

    if (canEditOrgAccess(selectedUser) && editOrgAccess === 'selected' && editOrgIds.length === 0) {
      setEditOrgIdsError(t('userInviteForm.validation.orgRequired'));
      setEditRefusals(n => n + 1);
      return;
    }

    setSubmitting(true);
    let failureFallback = t('usersPage.errors.updateRole');
    const userId = selectedUser.id;
    // The row shows what is saved, before the list is read again.
    const showSaved = (saved: Partial<User>) =>
      setUsers(shown => shown.map(user => (user.id === userId ? { ...user, ...saved } : user)));
    const changesOrgAccess = orgAccessChanged(selectedUser);
    // Told when the window is gone.
    const done: string[] = [];
    try {
      // Role lives on partner_users / organization_users; the dedicated
      // POST /users/:id/role endpoint writes it. selectedUser.role is the
      // role name (display string), not the id — resolve via the roles list.
      // Global identity fields are intentionally read-only in this tenant-admin
      // UI and must not be sent through the system-only PATCH /users/:id route.
      // Only POST when the role actually changed to avoid an unnecessary
      // audit-log entry on no-op saves.
      if (values.roleId && values.roleId !== currentRoleId) {
        await runAction({
          request: () =>
            fetchWithAuth(`/users/${selectedUser.id}/role`, {
              method: 'POST',
              body: JSON.stringify({ roleId: values.roleId })
            }),
          errorFallback: t('usersPage.errors.updateRole'),
          onUnauthorized: handleSessionExpired,
        });
        // The second change can be refused, and then its reason has to come last.
        if (changesOrgAccess) showToast({ type: 'success', message: t('usersPage.toasts.roleUpdated') });
        else done.push(t('usersPage.toasts.roleUpdated'));
        // The role is committed. Record it so that if the org-access call
        // below fails, the still-open modal reflects the new role and a retry
        // does not POST the role (and audit it) a second time.
        const newRoleName = roles.find(r => r.id === values.roleId)?.name;
        if (newRoleName) {
          setSelectedUser(prev => (prev ? { ...prev, role: newRoleName } : prev));
          showSaved({ role: newRoleName });
        }
      }

      // #7034: organization access has its own endpoint (partner scope only),
      // likewise only called when it actually changed.
      if (changesOrgAccess) {
        failureFallback = t('usersPage.errors.updateOrgAccess');
        await runAction({
          request: () =>
            fetchWithAuth(`/users/${selectedUser.id}/org-access`, {
              method: 'POST',
              body: JSON.stringify(
                editOrgAccess === 'selected'
                  ? { orgAccess: editOrgAccess, orgIds: editOrgIds }
                  : { orgAccess: editOrgAccess }
              )
            }),
          errorFallback: t('usersPage.errors.updateOrgAccess'),
          onUnauthorized: handleSessionExpired,
        });
        done.push(t('usersPage.toasts.orgAccessUpdated'));
        showSaved({ orgAccess: editOrgAccess, orgIds: editOrgAccess === 'selected' ? editOrgIds : [] });
      }

      handleCloseModal();
      done.forEach(message => showToast({ type: 'success', message }));
      void fetchUsers(true);
    } catch (err) {
      // The page `error` banner renders behind this z-50 modal (#3531), so the
      // failure is toasted by runAction and the edit modal stays open.
      handleActionError(err, failureFallback);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!selectedUser) return;

    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/users/${selectedUser.id}`, {
            method: 'DELETE'
          }),
        errorFallback: t('usersPage.errors.removeUser'),
        onUnauthorized: handleSessionExpired,
      });

      // The question and the row go at once; the list is read behind them.
      handleCloseModal();
      setUsers(shown => shown.filter(user => user.id !== selectedUser.id));
      showToast({ type: 'success', message: t('usersPage.toasts.userRemoved', { name: selectedUser.name || selectedUser.email }) });
      void fetchUsers(true);
    } catch (err) {
      // The page `error` banner renders behind the remove modal's z-50 scrim
      // (#3531): runAction toasts instead, and the modal stays open to retry.
      handleActionError(err, t('usersPage.errors.removeUser'));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('usersPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (forbidden) {
    return <AccessDenied message={t('usersPage.accessDenied')} />;
  }

  if (error && users.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => void fetchUsers()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('usersPage.actions.tryAgain')}
        </button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <PageHeader
        title={t('usersPage.title')}
        description={
          <>
            {t('usersPage.description')}{' '}
            {/* #6111 — the session idle timeout is a setting of the partner. The
                server gives the settings of an organization to its partner only,
                so a person of one organization gets no link. */}
            {jwt.status !== 'resolved' ? null : jwt.claims.scope === 'organization' ? (
              t('usersPage.sessionTimeoutByPartner')
            ) : (
              <a
                href="/settings/partner#security"
                className="text-sm underline underline-offset-2 hover:text-foreground"
                data-testid="users-session-timeout-pointer"
              >
                {t('usersPage.sessionTimeoutPointer')}
              </a>
            )}
          </>
        }
      />

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* #10111 — a linked user outside this viewer's list: say so rather
          than land silently on the unfiltered list. */}
      {linkedUserId && !users.some(u => u.id === linkedUserId) && (
        <div
          role="status"
          data-testid="users-linked-user-missing"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink"
        >
          {t('usersPage.linkedUserMissing')}
        </div>
      )}

      <UserList
        users={users}
        organizations={organizations}
        owner={listOwner}
        highlightedUserId={linkedUserId}
        scrolledToUserIdRef={scrolledToUserIdRef}
        linkCount={linkCount}
        currentUserId={currentUser?.id}
        onInvite={canInvite ? handleInvite : undefined}
        onEdit={canWrite || (canInvite && listOwner === 'partner') ? handleEdit : undefined}
        onRemove={canDelete ? handleRemove : undefined}
        onResendInvite={canInvite ? handleResendInvite : undefined}
        onResetMfa={canWrite ? handleResetMfa : undefined}
        linkDevices={canWrite}
        onMoveToOrg={canMoveToOrg ? handleMoveToOrg : undefined}
      />

      {modalMode === 'move' && selectedUser && (
        <MoveUserToOrgDialog
          user={selectedUser}
          onClose={handleCloseModal}
          onMoved={() => {
            handleCloseModal();
            void fetchUsers(true);
          }}
          onListStale={() => void fetchUsers(true)}
        />
      )}

      {/* Invite Modal */}
      {modalMode === 'invite' && (
        <UserInviteForm
          isOpen
          roles={roles}
          organizations={organizations.map(o => ({ id: o.id, name: o.name }))}
          showOrgAccess={listOwner !== 'organization' && roles.some(r => r.scope === 'partner')}
          onSubmit={handleInviteSubmit}
          onCancel={handleCloseModal}
          loading={submitting}
          errorMessage={lostInvite.state === 'reading' ? t('usersPage.lostInvite.reading')
            : lostInvite.state === 'unread' ? t('usersPage.lostInvite.unread')
            : lostInvite.state === 'absent' ? (wasListed.current ? t('usersPage.lostInvite.wasListed') : t('usersPage.lostInvite.absent'))
            : undefined}
          errorAction={
            <button
              type="button"
              // Not `disabled`, which would drop focus.
              aria-disabled={lostInvite.state === 'reading' || undefined}
              onClick={lostInvite.lookAgain}
              data-testid="invite-look-again"
              className="ml-1 font-medium underline hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('common:actions.retry')}
            </button>
          }
          title={t('usersPage.invite.title')}
          description={t('usersPage.invite.description')}
        />
      )}

      {/* Edit Modal */}
      {modalMode === 'edit' && selectedUser && (
        <Dialog
          open
          onClose={requestClose}
          title={t('usersPage.edit.title')}
          labelledBy="edit-user-title"
          alignTop
          dismissOnBackdrop={!editDirty}
          className="my-auto p-6"
        >
            <div className="space-y-1">
              <h2 id="edit-user-title" className="text-lg font-semibold">{t('usersPage.edit.title')}</h2>
              <p className="text-sm text-muted-foreground">
                {t('usersPage.edit.description', { name: selectedUser.name })}
              </p>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await handleEditSubmit({
                  email: selectedUser.email,
                  name: selectedUser.name,
                  roleId: editRoleId ?? currentRoleId ?? ''
                });
              }}
              className="mt-6 space-y-5"
            >
              <div className="space-y-2">
                <label htmlFor="edit-email" className="text-sm font-medium">
                  {t('usersPage.fields.email')}
                </label>
                <input
                  id="edit-email"
                  type="email"
                  value={selectedUser.email}
                  disabled
                  className="h-10 w-full rounded-md border bg-muted px-3 text-sm"
                />
              </div>

              <div className="space-y-2">
                <label htmlFor="edit-role" className="text-sm font-medium">
                  {t('usersPage.fields.role')}
                </label>
                <div>
                  <select
                    id="edit-role"
                    name="roleId"
                    value={editRoleId ?? currentRoleId ?? ''}
                    onChange={(e) => setEditRoleId(e.target.value)}
                    aria-describedby={[editRoleDescription && 'edit-role-description', canWrite && 'edit-role-hint'].filter(Boolean).join(' ') || undefined}
                    disabled={!canWrite}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm disabled:bg-muted focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    {/* A role that is not in the list must not look like, or save as, the first one. */}
                    {!currentRoleId && <option value="" disabled>{selectedUser.role}</option>}
                    {roles.map(role => (
                      <option key={role.id} value={role.id}>
                        {role.name}
                      </option>
                    ))}
                  </select>
                  {/* In the page before its text, so that a screen reader reads each change. */}
                  <div aria-live="polite">
                    {editRoleDescription && (
                      <p id="edit-role-description" data-testid="edit-role-description" className="mt-2 break-words text-xs text-muted-foreground">
                        {editRoleDescription}
                      </p>
                    )}
                  </div>
                </div>
                {canWrite && (
                  <p id="edit-role-hint" className="text-xs text-muted-foreground">
                    {t('usersPage.edit.roleHint')}
                  </p>
                )}
              </div>

              {canEditOrgAccess(selectedUser) && (
                <OrgAccessFields
                  idPrefix="edit"
                  orgAccess={editOrgAccess}
                  orgIds={editOrgIds}
                  organizations={organizations.map(o => ({ id: o.id, name: o.name }))}
                  onChange={(access, ids) => {
                    setEditOrgAccess(access);
                    setEditOrgIds(ids);
                    setEditOrgIdsError(undefined);
                  }}
                  orgIdsError={editOrgIdsError}
                  refusals={editRefusals}
                />
              )}

              <div className="flex flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={handleCloseModal}
                  disabled={submitting}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {submitting ? t('common:states.saving') : t('usersPage.actions.saveChanges')}
                </button>
              </div>
            </form>
        </Dialog>
      )}

      {selectedUser && (
        <>
          <ConfirmDialog
            open={modalMode === 'remove'}
            onClose={requestClose}
            onConfirm={() => void handleConfirmRemove()}
            title={t('usersPage.remove.title')}
            message={t('usersPage.remove.message', { name: selectedUser.name, email: selectedUser.email })}
            confirmLabel={t('common:actions.remove')}
            confirmTestId="user-remove-confirm"
            isLoading={submitting}
          />
          <ConfirmDialog
            open={modalMode === 'resetMfa'}
            onClose={requestClose}
            onConfirm={() => void handleConfirmResetMfa()}
            variant="warning"
            title={t('usersPage.resetMfa.title')}
            message={t('usersPage.resetMfa.message', { name: selectedUser.name, email: selectedUser.email })}
            confirmLabel={t('usersPage.resetMfa.confirm')}
            confirmTestId="user-reset-mfa-confirm"
            isLoading={submitting}
          />
        </>
      )}

      {discardDialog}
    </div>
  );
}

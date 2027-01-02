import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { useState, useEffect, useCallback, useRef } from 'react';
import RoleManager, {
  type Role,
  type EffectivePermission,
  type RoleFormData,
  RoleFormModal,
  DeleteRoleModal,
  RoleUsersModal
} from './RoleManager';
import { fetchWithAuth } from '../../stores/auth';
import { HttpError } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '../../lib/runAction';
import { permissionLabel } from './permissionLabels';
import { showToast } from '../shared/Toast';
import AccessDenied from '../shared/AccessDenied';
import { PageHeader } from '../shared/PageHeader';
import { hasPermission, usePermissions } from '@/lib/permissions';
import { useJwtClaims } from '@/lib/authScope';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { getOrgScope, useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';

type ModalMode = 'closed' | 'create' | 'edit' | 'clone' | 'delete' | 'users';

type RoleUser = {
  id: string;
  name: string;
  email: string;
  status: string;
};

// What the open window shows as inherited. An unread list is not an empty one:
// drawn as empty it would show permissions the role has as not granted.
type InheritedRead = { permissions: EffectivePermission[]; loading: boolean; error: LoadError | null };
const NOTHING_INHERITED: InheritedRead = { permissions: [], loading: false, error: null };

export default function RolesPage() {
  const { t } = useTranslation('settings');
  const { permissions: ownPermissions, can } = usePermissions();
  const canWrite = can('users', 'write');
  const canDelete = can('users', 'delete');
  const jwt = useJwtClaims();
  // The server adds the roles of an organization only while that one is selected.
  const orgRolesMissing = useOrgScope().scope === 'all' && jwt.status === 'resolved' && jwt.claims.scope === 'partner';
  const [roles, setRoles] = useState<Role[]>([]);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('rolesPage.failedToFetchRoles'));
  // Distinct from `error`: a 403 is a permission denial, not a transient load
  // failure, so it renders the access-denied state (no misleading retry button).
  const [forbidden, setForbidden] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedRole, setSelectedRole] = useState<Role | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // What a clone lacks compared with its source; stays until it is dismissed.
  const [cloneNotice, setCloneNotice] = useState<string | null>(null);
  const [roleUsers, setRoleUsers] = useState<RoleUser[]>([]);
  const [roleUsersError, setRoleUsersError] = useState<LoadError | null>(null);
  const roleUsersRequestSeq = useRef(0);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [inherited, setInherited] = useState<InheritedRead>(NOTHING_INHERITED);

  // An older answer never replaces a newer one.
  const rolesRequestSeq = useRef(0);
  /** `background`: the list on screen stays, with its search and open row. */
  const fetchRoles = useCallback(async (background = false) => {
    const seq = ++rolesRequestSeq.current;
    try {
      if (!background) setLoading(true);
      setError(undefined);
      setForbidden(false);
      const response = await fetchWithAuth('/roles');
      if (seq !== rolesRequestSeq.current) return;
      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        if (response.status === 403) {
          setForbidden(true);
          return;
        }
        throw new HttpError(response.status, response.statusText);
      }
      const data = await response.json();
      if (seq !== rolesRequestSeq.current) return;
      setRoles(data.data ?? []);
    } catch (err) {
      if (seq !== rolesRequestSeq.current) return;
      setError(err);
    } finally {
      if (seq === rolesRequestSeq.current) setLoading(false);
    }
  }, []);

  const fetchRoleWithPermissions = useCallback(async (roleId: string): Promise<Role | null> => {
    try {
      const response = await fetchWithAuth(`/roles/${roleId}`);
      if (!response.ok) {
        throw new Error(t('rolesPage.failedToFetchRoleDetails'));
      }
      const data = await response.json();
      // Shape validation (#822 issue #2): if the role-detail endpoint ever
      // returns a role without a `permissions` array (renamed key, nested
      // shape, partial response), opening the Edit modal would populate
      // with zero checked cells. A user who saves then PATCHes
      // `permissions: []` over a real role — data loss. Treat any shape
      // mismatch as a load error rather than silently dropping the cells.
      if (!data || typeof data !== 'object') {
        throw new Error(t('rolesPage.roleDetailResponseIsNotAnObject'));
      }
      if (!Array.isArray(data.permissions)) {
        throw new Error(t('rolesPage.roleDetailResponseIsMissingThePermissionsArray'));
      }
      return data as Role;
    } catch (err) {
      setError(friendlyFetchError(err, t('rolesPage.failedToFetchRoleDetails')));
      return null;
    }
  }, []);

  const fetchRoleUsers = useCallback(async (roleId: string) => {
    // Only the latest request may write: an answer for a role whose window was
    // closed must not appear under another role's name.
    const seq = ++roleUsersRequestSeq.current;
    let sessionEnded = false;
    try {
      setLoadingUsers(true);
      const response = await fetchWithAuth(`/roles/${roleId}/users`);
      const data = await response.json().catch(() => null);
      if (seq !== roleUsersRequestSeq.current) return;
      if (!response.ok || !Array.isArray(data?.data)) {
        setRoleUsers([]);
        const loadError = loadErrorFromStatus(response.ok ? 500 : response.status, data);
        sessionEnded = loadError === null;
        setRoleUsersError(loadError);
        return;
      }
      setRoleUsersError(null);
      setRoleUsers(data.data);
    } catch (err) {
      if (seq !== roleUsersRequestSeq.current) return;
      setRoleUsers([]);
      const loadError = loadErrorFromThrown(err);
      sessionEnded = loadError === null;
      setRoleUsersError(loadError);
    } finally {
      // An ended session keeps the loading state until the redirect: "no users" would be a guess.
      if (seq === roleUsersRequestSeq.current && !sessionEnded) setLoadingUsers(false);
    }
  }, []);

  // The permissions a role inherits, or (`asParent`) all that a picked parent
  // grants: from the child's side each of those is inherited (#9603).
  const inheritedRequestSeq = useRef(0);
  const inheritedSource = useRef<{ roleId: string; asParent: boolean } | null>(null);
  const loadInherited = useCallback(async (source: { roleId: string; asParent: boolean } | null) => {
    // Only the latest request may write: a slower answer for an earlier parent,
    // or one that lands after the window closed, must be dropped.
    const seq = ++inheritedRequestSeq.current;
    inheritedSource.current = source;
    if (!source) {
      setInherited(NOTHING_INHERITED);
      return;
    }
    setInherited({ permissions: [], loading: true, error: null });
    let error: LoadError | null;
    try {
      const response = await fetchWithAuth(`/roles/${source.roleId}/effective-permissions`);
      const data = await response.json().catch(() => null);
      if (seq !== inheritedRequestSeq.current) return;
      if (response.ok && Array.isArray(data?.permissions)) {
        const rows = data.permissions as EffectivePermission[];
        setInherited({
          ...NOTHING_INHERITED,
          permissions: source.asParent ? rows.map((p) => ({ ...p, inherited: true })) : rows.filter((p) => p.inherited)
        });
        return;
      }
      error = loadErrorFromStatus(response.ok ? 500 : response.status, data);
    } catch (err) {
      if (seq !== inheritedRequestSeq.current) return;
      error = loadErrorFromThrown(err);
    }
    // An ended session keeps the loading state until the redirect.
    if (error) setInherited({ permissions: [], loading: false, error });
  }, []);

  const handleParentChange = useCallback((parentRoleId: string | null) => {
    void loadInherited(parentRoleId ? { roleId: parentRoleId, asParent: true } : null);
  }, [loadInherited]);

  // Compute available parent roles (system roles + custom roles, excluding descendants of selected role)
  const getAvailableParentRoles = useCallback(() => {
    // All roles can be potential parents except the selected role itself
    // The backend will validate circular inheritance
    return roles.filter((r) => r.id !== selectedRole?.id);
  }, [roles, selectedRole]);

  useEffect(() => {
    fetchRoles();
  }, [fetchRoles]);

  // The role that was asked for last is the one that opens.
  const openingRef = useRef(0);

  const handleCreateRole = () => {
    openingRef.current++;
    setSelectedRole(null);
    setModalMode('create');
  };

  const handleEditRole = async (role: Role) => {
    const opening = ++openingRef.current;
    // Fetch full role with permissions
    const fullRole = await fetchRoleWithPermissions(role.id);
    if (opening !== openingRef.current) return;
    if (fullRole) {
      setSelectedRole(fullRole);
      void loadInherited(fullRole.parentRoleId ? { roleId: fullRole.id, asParent: false } : null);
      setModalMode('edit');
    }
  };

  // The server copies only permissions that a custom role may have and that the
  // person holds. Ask before the form is filled in, not after.
  const cloneRefusal = (role: Role): string | null => {
    const granted = role.permissions ?? [];
    if (granted.some((p) => p.resource === '*' || p.action === '*')) {
      return t('rolesPage.cannotCloneWildcard', { name: role.name });
    }
    const missing = granted.filter(
      (p) => !hasPermission(ownPermissions, p.resource as PermissionResource, p.action as PermissionAction),
    );
    return missing.length > 0
      ? t('rolesPage.cannotCloneNotHeld', { name: role.name, permissions: missing.map(permissionLabel).join(', ') })
      : null;
  };

  const handleCloneRole = async (role: Role) => {
    const opening = ++openingRef.current;
    // Fetch full role with permissions
    const fullRole = await fetchRoleWithPermissions(role.id);
    if (opening !== openingRef.current) return;
    if (fullRole) {
      const refusal = cloneRefusal(fullRole);
      if (refusal) {
        showToast({ message: refusal, type: 'warning' });
        return;
      }
      setSelectedRole(fullRole);
      void loadInherited(fullRole.parentRoleId ? { roleId: fullRole.id, asParent: false } : null);
      setModalMode('clone');
    }
  };

  const handleDeleteRole = (role: Role) => {
    openingRef.current++;
    setSelectedRole(role);
    setModalMode('delete');
  };

  const handleViewUsers = async (role: Role) => {
    openingRef.current++;
    setSelectedRole(role);
    setModalMode('users');
    await fetchRoleUsers(role.id);
  };

  const handleCloseModal = () => {
    inheritedRequestSeq.current++;
    roleUsersRequestSeq.current++;
    setModalMode('closed');
    setSelectedRole(null);
    setRoleUsers([]);
    setRoleUsersError(null);
    setLoadingUsers(false);
    setInherited(NOTHING_INHERITED);
  };

  /** A role of an organization that is not selected is not in this list: say where it is, and offer to go there. */
  const sayCreated = ({ name, ownerScope, orgId }: RoleFormData) => {
    if (ownerScope !== 'organization' || !orgId || getOrgScope().orgId === orgId) {
      showToast({ message: t('rolesPage.roleCreated', { name }), type: 'success' });
      return;
    }
    const organization = useOrgStore.getState().organizations.find((org) => org.id === orgId)?.name ?? t('common:labels.organization');
    showToast({
      message: t('rolesPage.roleCreatedElsewhere', { name, organization }),
      type: 'success',
      // Long enough to read it and to decide.
      duration: 10_000,
      action: {
        label: t('rolesPage.openThisOrganization'),
        onClick: () => void applyOrgSwitch(orgId, t('common:layout.org.toast.switched', { name: organization }), '/settings/roles'),
      },
    });
  };

  const handleCreateSubmit = async (data: RoleFormData) => {
    setSubmitting(true);
    try {
      // The owner axis comes from the dialog's explicit scope choice (#8370):
      // `data` carries ownerScope (+ orgId for an org role) for a partner-scope
      // creator, and neither for an org-scope creator, whose token org owns it.
      // It is no longer read from the header org.
      await runAction({
        request: () => fetchWithAuth('/roles', {
          method: 'POST',
          body: JSON.stringify(data)
        }),
        errorFallback: t('rolesPage.failedToCreateRole'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      // The form is gone before the message offers a way off the page.
      handleCloseModal();
      sayCreated(data);
      void fetchRoles(true);
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('rolesPage.anErrorOccurred'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditSubmit = async (data: RoleFormData) => {
    if (!selectedRole) return;

    setSubmitting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/roles/${selectedRole.id}`, {
          method: 'PATCH',
          body: JSON.stringify(data)
        }),
        errorFallback: t('rolesPage.failedToUpdateRole'),
        successMessage: t('rolesPage.roleUpdated', { name: data.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      handleCloseModal();
      void fetchRoles(true);
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('rolesPage.anErrorOccurred'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCloneSubmit = async (data: RoleFormData) => {
    if (!selectedRole) return;
    setCloneNotice(null);

    setSubmitting(true);
    try {
      // Step 1: the copy, with its parent. An untouched parent is left out: the
      // server then keeps it, or makes the copy without it and says what is lost.
      const parentRoleChanged = (data.parentRoleId ?? null) !== (selectedRole.parentRoleId ?? null);
      const clonedRole = await runAction<Role & {
        parentRoleOmitted?: boolean;
        missingPermissions?: Array<{ resource: string; action: string }>;
      }>({
        request: () => fetchWithAuth(`/roles/${selectedRole.id}/clone`, {
          method: 'POST',
          body: JSON.stringify({
            name: data.name,
            description: data.description,
            ...(parentRoleChanged ? { parentRoleId: data.parentRoleId ?? null } : {})
          })
        }),
        errorFallback: t('rolesPage.failedToCloneRole'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });

      // Check if permissions were modified from original
      const keyOf = (p: { resource: string; action: string }) => `${p.resource}:${p.action}`;
      const originalPermSet = new Set((selectedRole.permissions ?? []).map(keyOf));
      const newPermSet = new Set(data.permissions.map(keyOf));

      const permissionsChanged =
        originalPermSet.size !== newPermSet.size ||
        [...originalPermSet].some((p) => !newPermSet.has(p));

      // The server copies force_mfa from the source role, so only a changed
      // toggle needs the follow-up PATCH (#5317).
      const forceMfaChanged = data.forceMfa !== (selectedRole.forceMfa === true);

      // Step 2 (#822 issue #1): edited permissions or a changed toggle go to the
      // copy in a second request. When that one fails the copy is there all the
      // same: the list shows it and the page says what it lacks. The window
      // closes, since submitting it again would make another copy.
      let editsFailed = false;
      if (permissionsChanged || forceMfaChanged) {
        try {
          await runAction({
            request: () => fetchWithAuth(`/roles/${clonedRole.id}`, {
              method: 'PATCH',
              body: JSON.stringify({
                description: data.description,
                permissions: data.permissions,
                forceMfa: data.forceMfa
              })
            }),
            errorFallback: t('rolesPage.roleClonedButApplyingTheEditedPermissionsFailedEditTheNe'),
            onUnauthorized: () => void navigateTo('/login', { replace: true })
          });
        } catch (err) {
          // runAction has said why; anything else is not about this request.
          if (!(err instanceof ActionError) || err.status === 401) throw err;
          editsFailed = true;
        }
      }

      if (clonedRole.parentRoleOmitted) {
        const kept = editsFailed ? originalPermSet : newPermSet;
        // What the original has and the copy lacks: its parent's permissions
        // and any of its own that were unticked here.
        const missing = [...new Set([
          ...originalPermSet,
          ...(clonedRole.missingPermissions ?? []).map(keyOf)
        ])].filter((key) => !kept.has(key));
        setCloneNotice(missing.length > 0
          ? t('rolesPage.roleClonedWithoutParent', { name: data.name, permissions: missing.map((key) => { const [resource = '', action = ''] = key.split(':'); return permissionLabel({ resource, action }); }).join(', ') })
          : t('rolesPage.roleClonedWithoutParentNothingMissing', { name: data.name }));
      } else if (!editsFailed) {
        showToast({ message: t('rolesPage.roleCloned', { name: data.name }), type: 'success' });
      }
      handleCloseModal();
      const read = fetchRoles(true);
      if (editsFailed) {
        // Said at once, and again when the list was read: a failed read has a message of its own.
        const seq = rolesRequestSeq.current;
        const say = () => setError(t('rolesPage.roleClonedButApplyingTheEditedPermissionsFailedEditTheNe'));
        say();
        void read.then(() => { if (seq === rolesRequestSeq.current) say(); });
      }
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('rolesPage.anErrorOccurred'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!selectedRole) return;

    setSubmitting(true);
    const deleted = selectedRole;
    try {
      await runAction({
        request: () => fetchWithAuth(`/roles/${deleted.id}`, {
          method: 'DELETE'
        }),
        errorFallback: t('rolesPage.failedToDeleteRole'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      // The question and the row first, then the message, then the list behind them.
      handleCloseModal();
      setRoles((prev) => prev.filter((role) => role.id !== deleted.id));
      showToast({ message: t('rolesPage.roleDeleted', { name: deleted.name }), type: 'success' });
      void fetchRoles(true);
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : t('rolesPage.anErrorOccurred'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const retryInherited = () => void loadInherited(inheritedSource.current);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('rolesPage.loadingRoles')}</p>
        </div>
      </div>
    );
  }

  if (forbidden) {
    return <AccessDenied message={t('rolesPage.accessDenied')} />;
  }

  if (error && roles.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => void fetchRoles()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('rolesPage.tryAgain')}</button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('rolesPage.roles')}
        description={<>
          {t('rolesPage.manageUserRolesAndPermissionsSystemRolesCannotBeModified')}
          {orgRolesMissing && <> {t('rolesPage.organizationRolesNeedSelection')}</>}
        </>}
        actions={canWrite && (
          <button
            type="button"
            onClick={handleCreateRole}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t('roleManager.createRole')}
          </button>
        )}
      />

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {cloneNotice && (
        <div
          role="status"
          data-testid="role-clone-notice"
          className="flex items-start justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
        >
          <span className="min-w-0 break-words">{cloneNotice}</span>
          <button
            type="button"
            onClick={() => setCloneNotice(null)}
            className="shrink-0 text-xs font-medium underline-offset-2 hover:underline"
          >
            {t('common:actions.close')}
          </button>
        </div>
      )}

      <RoleManager
        roles={roles}
        onEditRole={canWrite ? handleEditRole : undefined}
        onDeleteRole={canDelete ? handleDeleteRole : undefined}
        onCloneRole={canWrite ? handleCloneRole : undefined}
        onViewUsers={handleViewUsers}
      />

      {/* Create Modal */}
      <RoleFormModal
        isOpen={modalMode === 'create'}
        mode="create"
        role={null}
        availableParentRoles={getAvailableParentRoles()}
        inheritedPermissions={inherited.permissions}
        inheritedLoading={inherited.loading}
        inheritedError={inherited.error}
        onInheritedRetry={retryInherited}
        onParentChange={handleParentChange}
        onSubmit={handleCreateSubmit}
        onCancel={handleCloseModal}
        loading={submitting}
      />

      {/* Edit Modal */}
      <RoleFormModal
        isOpen={modalMode === 'edit'}
        mode="edit"
        role={selectedRole}
        availableParentRoles={getAvailableParentRoles()}
        inheritedPermissions={inherited.permissions}
        inheritedLoading={inherited.loading}
        inheritedError={inherited.error}
        onInheritedRetry={retryInherited}
        onParentChange={handleParentChange}
        onSubmit={handleEditSubmit}
        onCancel={handleCloseModal}
        loading={submitting}
      />

      {/* Clone Modal */}
      <RoleFormModal
        isOpen={modalMode === 'clone'}
        mode="clone"
        role={selectedRole}
        availableParentRoles={getAvailableParentRoles()}
        inheritedPermissions={inherited.permissions}
        inheritedLoading={inherited.loading}
        inheritedError={inherited.error}
        onInheritedRetry={retryInherited}
        onParentChange={handleParentChange}
        onSubmit={handleCloneSubmit}
        onCancel={handleCloseModal}
        loading={submitting}
      />

      {/* Delete Confirmation Modal */}
      <DeleteRoleModal
        isOpen={modalMode === 'delete'}
        role={selectedRole}
        onConfirm={handleDeleteConfirm}
        onCancel={handleCloseModal}
        loading={submitting}
      />

      {/* Role Users Modal */}
      <RoleUsersModal
        isOpen={modalMode === 'users'}
        role={selectedRole}
        users={roleUsers}
        onClose={handleCloseModal}
        loading={loadingUsers}
        error={roleUsersError}
        onRetry={() => { if (selectedRole) void fetchRoleUsers(selectedRole.id); }}
      />
    </div>
  );
}

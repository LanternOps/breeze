import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatDate } from '@/lib/dateTimeFormat';
import { useOrgScope } from '@/hooks/useOrgScope';
import { cn, friendlyFetchError } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { Dialog } from '../shared/Dialog';
import { X } from 'lucide-react';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import type { ListQueryState, ObjectAction } from '../shared/list/types';
import { UserLink } from '../remote/UserLink';
import { EntityLink } from '../shared/EntityLink';
import { useFullPartnerAccess } from '@/lib/fullPartnerAccess';
import { usePermissions } from '@/lib/permissions';
import { permissionActionLabel, permissionResourceLabel } from './permissionLabels';
import { fetchWithAuth } from '../../stores/auth';
import { HttpError } from '@/lib/httpError';
import { navigateTo } from '@/lib/navigation';
import type { OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useJwtClaims } from '@/lib/authScope';
import { useFleetOrgOwner } from '@/hooks/useFleetOrgOwner';
import { ErrorState, StateRegion, type LoadError } from '../shared/states';
import RoleOwnerScopeField from './RoleOwnerScopeField';
import { SortedPages } from './useSortedPages';
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { STATUS_CHIP, userStatusChip, userStatusLabel } from './statusChip';
import { useDiscardGuard } from './useDiscardGuard';

export type Permission = {
  resource: string;
  action: string;
};

export type EffectivePermission = Permission & {
  inherited: boolean;
  sourceRoleId: string;
  sourceRoleName: string;
};

export type Role = {
  id: string;
  name: string;
  description: string | null;
  scope: 'system' | 'partner' | 'organization';
  isSystem: boolean;
  // #5317: `roles.force_mfa` — members of this role must enroll MFA. Optional
  // so an older API payload without it reads as "not required".
  forceMfa?: boolean;
  parentRoleId?: string | null;
  parentRoleName?: string | null;
  permissions?: Permission[];
  effectivePermissions?: EffectivePermission[];
  userCount: number;
  createdAt: string;
  updatedAt: string;
};

// Authoritative permission catalog as returned by GET /permissions/catalog.
// Source of truth lives in apps/api/src/services/permissions.ts; the UI must
// never hard-code its own resource/action lists (issue #801).
export type PermissionCatalog = {
  permissions: Permission[];
  resourceLabels: Record<string, string>;
  actionLabels: Record<string, string>;
};

type RoleManagerProps = {
  roles: Role[];
  /** An action without its handler is not offered. */
  onEditRole?: (role: Role) => void;
  onDeleteRole?: (role: Role) => void;
  onCloneRole?: (role: Role) => void;
  onViewUsers: (role: Role) => void;
};

const DEFAULT_COLUMNS = ['name', 'type', 'scope', 'inherits', 'users', 'created'];
const roleId = (role: Role) => role.id;
const roleName = (role: Role) => role.name;

export default function RoleManager({ roles, onEditRole, onDeleteRole, onCloneRole, onViewUsers }: RoleManagerProps) {
  const { t } = useTranslation('settings');
  const orgScope = useOrgScope();
  // The role whose permissions are open. The window keeps it when the list is read again.
  const [shownRole, setShownRole] = useState<Role | null>(null);

  const matches = useCallback((role: Role, state: ListQueryState) => {
    const wanted = state.search.trim().toLowerCase();
    if (!role.name.toLowerCase().includes(wanted) && !role.description?.toLowerCase().includes(wanted)) return false;
    if (state.cls === 'system') return role.isSystem;
    return state.cls !== 'custom' || !role.isSystem;
  }, []);
  const source = useMemo<ListSource<Role, never>>(() => ({ kind: 'static', rows: roles, matches }), [roles, matches]);

  const columns = useMemo<ListColumn<Role>[]>(() => {
    // The list holds the built-in roles and those of the partner or of the
    // organization in view; the row says which.
    const scopeLabel = (role: Role): string => {
      if (role.scope === 'partner') return t('roleManager.ownerScopePartner');
      if (role.scope === 'system') return t('roleManager.system');
      return (!role.isSystem && orgScope.org?.name) || t('roleManager.ownerScopeOrganization');
    };
    const typeLabel = (role: Role) => (role.isSystem ? t('roleManager.system') : t('roleManager.custom'));
    return [
      {
        id: 'name',
        label: t('roleManager.name'),
        cell: (role) => (
          <span className="block min-w-0">
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setShownRole(role)}
              className="rounded-sm text-left font-medium underline underline-offset-4 decoration-border hover:decoration-current focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {role.name}
            </button>
            {role.description && <span className="block text-xs text-muted-foreground">{role.description}</span>}
          </span>
        ),
        sortKey: 'name',
        exportValue: roleName,
        locked: true,
        card: 'title',
      },
      {
        id: 'type',
        label: t('roleManager.type'),
        cell: (role) => (
          <span className="flex flex-wrap gap-2">
            <span className={cn('inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium', role.isSystem ? STATUS_CHIP.neutral : STATUS_CHIP.outline)}>
              {typeLabel(role)}
            </span>
            {role.forceMfa && (
              <span
                data-testid="role-mfa-required-badge"
                title={t('roleManager.mfaRequiredTooltip')}
                className={cn('inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium', STATUS_CHIP.neutral)}
              >
                {t('roleManager.mfaRequired')}
              </span>
            )}
          </span>
        ),
        sortKey: 'type',
        exportValue: typeLabel,
      },
      { id: 'scope', label: t('roleManager.ownerScope'), cell: scopeLabel, sortKey: 'scope', exportValue: scopeLabel },
      {
        id: 'inherits',
        label: t('roleManager.inheritsFrom'),
        cell: (role) => role.parentRoleName || '—',
        sortKey: 'inherits',
        exportValue: (role) => role.parentRoleName || null,
      },
      {
        id: 'users',
        label: t('roleManager.users'),
        cell: (role) => (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={t('rowAction', { action: t('roleManager.userCount', { count: role.userCount }), name: role.name })}
            onClick={() => onViewUsers(role)}
            className="whitespace-nowrap text-left text-primary hover:underline"
          >
            {t('roleManager.userCount', { count: role.userCount })}
          </button>
        ),
        sortKey: 'users',
        exportValue: (role) => role.userCount,
      },
      {
        id: 'created',
        label: t('roleManager.created'),
        cell: (role) => formatDate(role.createdAt),
        sortKey: 'created',
        exportValue: (role) => role.createdAt,
      },
    ];
  }, [t, orgScope.org?.name, onViewUsers]);

  const actions = useMemo<ObjectAction<Role, never>[]>(() => {
    const on = (act: (role: Role) => void): ObjectAction<Role, never>['run'] => async (targets) => {
      const role = targets.mode === 'ids' ? roles.find((row) => row.id === targets.ids[0]) : undefined;
      if (role) act(role);
    };
    // A built-in role cannot be edited or deleted, only copied.
    const own = (role: Role) => !role.isSystem;
    const named = (action: string) => (role: Role) => t('rowAction', { action, name: role.name });
    const all: ObjectAction<Role, never>[] = [];
    if (onEditRole) all.push({ id: 'edit', label: t('roleManager.edit'), visibleFor: own, appliesTo: () => true, run: on(onEditRole), surfaces: ['row'], primary: true, accessibleName: named(t('roleManager.edit')) });
    if (onCloneRole) all.push({ id: 'clone', label: t('roleManager.clone'), appliesTo: () => true, run: on(onCloneRole), surfaces: ['row'], primary: true, accessibleName: named(t('roleManager.clone')) });
    if (onDeleteRole) {
      all.push({
        id: 'delete',
        label: t('roleManager.delete'),
        confirm: 'destructive',
        visibleFor: own,
        appliesTo: (role) => (role.userCount > 0 ? { reason: t('roleManager.cannotDeleteAssignedRole') } : true),
        run: on(onDeleteRole),
        surfaces: ['row'],
      });
    }
    return all;
  }, [t, roles, onEditRole, onCloneRole, onDeleteRole]);

  return (
    <>
      <ObjectList<Role, never>
        listId="settings.roles"
        label={t('roleManager.roles')}
        object={t('roleManager.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={source}
        getRowId={roleId}
        getRowLabel={roleName}
        rowSelection={false}
        actions={actions}
        toolbar={(api) => (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <SearchBox framed className="sm:w-80" value={api.search} onChange={api.setSearch} scope={t('roleManager.searchRoles')} testId="roles-list-search" />
            <FilterSelect
              label={t('roleManager.typeFilterLabel')}
              value={api.cls === 'system' || api.cls === 'custom' ? api.cls : 'all'}
              onChange={(event) => api.setClass(event.target.value === 'all' ? null : event.target.value)}
              className="w-full sm:w-40"
            >
              <option value="all">{t('roleManager.allTypes')}</option>
              <option value="system">{t('roleManager.systemRoles')}</option>
              <option value="custom">{t('roleManager.customRoles')}</option>
            </FilterSelect>
          </div>
        )}
        testId="roles-list"
      />
      {shownRole && <RolePermissionsDialog key={shownRole.id} role={shownRole} onClose={() => setShownRole(null)} />}
    </>
  );
}

/** Wildcards of a role as the permissions they stand for in the catalog. */
function expandPermissions(perms: Permission[], catalog: PermissionCatalog): Permission[] {
  return perms.flatMap((p) =>
    p.resource === '*' || p.action === '*'
      ? catalog.permissions.filter((c) => (p.resource === '*' || c.resource === p.resource) && (p.action === '*' || c.action === p.action))
      : [{ resource: p.resource, action: p.action }],
  );
}

/** What a role grants, its own and what it inherits, to read only. */
function RolePermissionsDialog({ role, onClose }: { role: Role; onClose: () => void }) {
  const { t } = useTranslation('settings');
  const [catalog, setCatalog] = useState<PermissionCatalog | null>(null);
  const [permissions, setPermissions] = useState<EffectivePermission[] | null>(null);
  // An unread list is not an empty one: a failed read never draws the matrix (#832).
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>(null);
  const error = failure === null ? null : friendlyFetchError(failure, t('roleManager.failedToLoadPermissions'));
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    const read = async (url: string): Promise<unknown> => {
      const res = await fetchWithAuth(url);
      if (res.ok) return res.json();
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return null;
      }
      throw new HttpError(res.status, res.statusText);
    };
    Promise.all([
      read('/permissions/catalog'),
      // What a role inherits is in its effective permissions only.
      read(role.parentRoleId ? `/roles/${role.id}/effective-permissions` : `/roles/${role.id}`),
    ])
      .then(([nextCatalog, data]) => {
        if (cancelled || !nextCatalog || !data) return;
        const granted = (data as { permissions?: unknown }).permissions;
        if (!Array.isArray(granted)) throw new TypeError('the answer held no list of permissions');
        setCatalog(nextCatalog as PermissionCatalog);
        setPermissions(granted as EffectivePermission[]);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error(`Error fetching permissions for role ${role.id}:`, err);
        setError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [role.id, role.parentRoleId, reloadKey]);

  const title = t('roleManager.permissionsForRole', { role: role.name });
  return (
    <Dialog open onClose={onClose} title={title} labelledBy="role-permissions-title" maxWidth="5xl" className="flex max-h-[90vh] flex-col p-6">
      <div className="flex items-start justify-between gap-3">
        <h2 id="role-permissions-title" className="min-w-0 break-words text-lg font-semibold">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common:actions.close')}
          className="shrink-0 rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-4 min-h-0 overflow-auto" data-testid="role-permissions">
        {error ? (
          <CatalogLoadError message={error} onRetry={() => setReloadKey((key) => key + 1)} />
        ) : catalog && permissions ? (
          <PermissionMatrix
            catalog={catalog}
            permissions={expandPermissions(permissions.filter((p) => !p.inherited), catalog)}
            inheritedPermissions={expandPermissions(permissions.filter((p) => p.inherited), catalog)}
            onChange={() => {}}
            disabled
          />
        ) : (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            {t('roleManager.loadingPermissions')}
          </div>
        )}
      </div>
    </Dialog>
  );
}

// Inline error block for permission-catalog fetch failures. Surfaces the
// failure to the user with a Retry, instead of leaving the matrix wedged on
// "Loading permissions..." forever.
function CatalogLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 py-2 text-sm">
      <p className="text-destructive">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
      >
        {i18n.t('settings:roleManager.retry')}</button>
    </div>
  );
}

// Permission Matrix Component for Create/Edit modals
type PermissionMatrixProps = {
  catalog: PermissionCatalog;
  permissions: Permission[];
  inheritedPermissions?: Permission[];
  onChange: (permissions: Permission[]) => void;
  disabled?: boolean;
};

export function PermissionMatrix({ catalog, permissions, inheritedPermissions = [], onChange, disabled = false }: PermissionMatrixProps) {
  const permissionSet = useMemo(() => {
    const set = new Set<string>();
    permissions.forEach((p) => set.add(`${p.resource}:${p.action}`));
    return set;
  }, [permissions]);

  const inheritedPermissionSet = useMemo(() => {
    const set = new Set<string>();
    inheritedPermissions.forEach((p) => set.add(`${p.resource}:${p.action}`));
    return set;
  }, [inheritedPermissions]);

  const catalogKeySet = useMemo(() => {
    const set = new Set<string>();
    catalog.permissions.forEach((p) => set.add(`${p.resource}:${p.action}`));
    return set;
  }, [catalog]);

  // Derive resources and actions present in the catalog. Preserve the order in
  // which they first appear so the matrix layout is stable across loads.
  const resources = useMemo(() => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const p of catalog.permissions) {
      if (!seen.has(p.resource)) {
        seen.add(p.resource);
        result.push(p.resource);
      }
    }
    return result;
  }, [catalog]);

  const actions = useMemo(() => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const p of catalog.permissions) {
      if (!seen.has(p.action)) {
        seen.add(p.action);
        result.push(p.action);
      }
    }
    return result;
  }, [catalog]);

  // For each resource, the subset of actions it actually supports per the catalog.
  const actionsByResource = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const p of catalog.permissions) {
      if (!map.has(p.resource)) map.set(p.resource, new Set());
      map.get(p.resource)!.add(p.action);
    }
    return map;
  }, [catalog]);

  const togglePermission = (resource: string, action: string) => {
    if (disabled) return;

    const key = `${resource}:${action}`;
    // Defense in depth: never submit a pair that isn't in the catalog.
    if (!catalogKeySet.has(key)) return;
    const newPermissions = [...permissions];

    if (permissionSet.has(key)) {
      const index = newPermissions.findIndex((p) => p.resource === resource && p.action === action);
      if (index !== -1) {
        newPermissions.splice(index, 1);
      }
    } else {
      newPermissions.push({ resource, action });
    }

    onChange(newPermissions);
  };

  const toggleRow = (resource: string) => {
    if (disabled) return;

    const supported = Array.from(actionsByResource.get(resource) ?? []);
    if (supported.length === 0) return;

    const resourcePerms = permissions.filter((p) => p.resource === resource && supported.includes(p.action));
    const allChecked = resourcePerms.length === supported.length;

    let newPermissions: Permission[];

    if (allChecked) {
      newPermissions = permissions.filter((p) => p.resource !== resource);
    } else {
      const existing = permissions.filter((p) => p.resource !== resource);
      const newPerms = supported.map((action) => ({ resource, action }));
      newPermissions = [...existing, ...newPerms];
    }

    onChange(newPermissions);
  };

  const toggleColumn = (action: string) => {
    if (disabled) return;

    // Only toggle resources that actually support this action.
    const supportedResources = resources.filter((r) => actionsByResource.get(r)?.has(action));
    if (supportedResources.length === 0) return;

    const actionPerms = permissions.filter((p) => p.action === action && supportedResources.includes(p.resource));
    const allChecked = actionPerms.length === supportedResources.length;

    let newPermissions: Permission[];

    if (allChecked) {
      newPermissions = permissions.filter((p) => p.action !== action);
    } else {
      const existing = permissions.filter((p) => p.action !== action);
      const newPerms = supportedResources.map((resource) => ({ resource, action }));
      newPermissions = [...existing, ...newPerms];
    }

    onChange(newPermissions);
  };

  return (
    <div className="overflow-x-auto">
      <table className="min-w-full border-collapse text-sm">
        <thead className="bg-muted/40">
          <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <th className="px-3 py-2">{i18n.t('settings:roleManager.resource')}</th>
            {actions.map((action) => (
              <th key={action} className="px-3 py-2 text-center">
                <button
                  type="button"
                  onClick={() => toggleColumn(action)}
                  disabled={disabled}
                  className={cn(
                    'font-medium hover:underline',
                    disabled && 'cursor-not-allowed opacity-50'
                  )}
                >
                  {permissionActionLabel(action, catalog.actionLabels[action])}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {resources.map((resource) => (
            <tr key={resource} className="border-b">
              <td className="px-3 py-2">
                <button
                  type="button"
                  onClick={() => toggleRow(resource)}
                  disabled={disabled}
                  className={cn(
                    'text-left font-medium hover:underline',
                    disabled && 'cursor-not-allowed opacity-50'
                  )}
                >
                  {permissionResourceLabel(resource, catalog.resourceLabels[resource])}
                </button>
              </td>
              {actions.map((action) => {
                const key = `${resource}:${action}`;
                const supported = catalogKeySet.has(key);
                if (!supported) {
                  // Cell intentionally empty — this (resource, action) pair is
                  // not a real permission. Issue #801 fix.
                  return (
                    <td key={action} className="px-3 py-2 text-center text-muted-foreground/30">
                      {i18n.t('settings:roleManager.mdash')}</td>
                  );
                }
                const isDirectlyAssigned = permissionSet.has(key);
                const isInherited = inheritedPermissionSet.has(key);
                const isChecked = isDirectlyAssigned || isInherited;
                return (
                  <td key={action} className="px-3 py-2 text-center">
                    <div className="relative inline-flex items-center">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => togglePermission(resource, action)}
                        disabled={disabled || isInherited}
                        aria-label={`${permissionResourceLabel(resource, catalog.resourceLabels[resource])}: ${permissionActionLabel(action, catalog.actionLabels[action])}`}
                        title={isInherited ? i18n.t('settings:roleManager.inheritedFromParentRole') : undefined}
                        className={cn(
                          'h-4 w-4 rounded border-border focus:ring-primary',
                          isInherited ? 'cursor-not-allowed' : 'text-primary',
                          disabled && 'cursor-not-allowed opacity-50'
                        )}
                      />
                      {isInherited && (
                        <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-warning" title={i18n.t('settings:roleManager.inherited')} />
                      )}
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const permissionKeys = (permissions: Permission[]) =>
  [...new Set(permissions.map((p) => `${p.resource}:${p.action}`))].sort().join();

// Role Form Modal Component
export type RoleFormData = {
  name: string;
  description: string;
  permissions: Permission[];
  parentRoleId: string | null;
  forceMfa: boolean;
  // Create-only owner axis (#8370). Set only for a partner-scope creator; an
  // org-scope creator omits both and the API uses its token org.
  ownerScope?: OwnerScope;
  orgId?: string;
};

type RoleFormModalProps = {
  isOpen: boolean;
  mode: 'create' | 'edit' | 'clone';
  role?: Role | null;
  availableParentRoles?: Role[];
  inheritedPermissions?: EffectivePermission[];
  /** `inheritedPermissions` is on its way or could not be read: nothing is submitted until it was. */
  inheritedLoading?: boolean;
  inheritedError?: LoadError | null;
  onInheritedRetry?: () => void;
  /** Called when the user picks a different parent, so the page can load that parent's permissions (#9603). */
  onParentChange?: (parentRoleId: string | null) => void;
  onSubmit: (data: RoleFormData) => void;
  onCancel: () => void;
  loading?: boolean;
};

export function RoleFormModal({
  isOpen,
  mode,
  role,
  availableParentRoles = [],
  inheritedPermissions = [],
  inheritedLoading = false,
  inheritedError = null,
  onInheritedRetry,
  onParentChange,
  onSubmit,
  onCancel,
  loading = false
}: RoleFormModalProps) {
  // #9603: a clone must not inherit the source's description (it can describe
  // permissions the clone no longer has); pre-fill a localized, editable one.
  const initialDescription = () =>
    mode === 'clone'
      ? i18n.t('settings:roleManager.cloneDescription', { name: role?.name ?? '' })
      : role?.description || '';
  const [name, setName] = useState(mode === 'clone' ? '' : role?.name || '');
  const [description, setDescription] = useState(initialDescription);
  const [permissions, setPermissions] = useState<Permission[]>(role?.permissions || []);
  const [parentRoleId, setParentRoleId] = useState<string | null>(role?.parentRoleId || null);
  const [forceMfa, setForceMfa] = useState<boolean>(role?.forceMfa === true);
  const [catalog, setCatalog] = useState<PermissionCatalog | null>(null);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [catalogFailure, setCatalogError] = useState<unknown>(null);
  const catalogError = catalogFailure === null ? null : friendlyFetchError(catalogFailure, i18n.t('settings:roleManager.failedToLoadPermissions'));
  const [catalogReloadKey, setCatalogReloadKey] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);

  // #8370: the owner axis is an explicit, create-only choice for partner-scope
  // creators. It defaults to partner regardless of the header org: a partner
  // role is the one a partner admin can assign on their own Users page, and the
  // header org used to turn every create into an org role without saying so.
  // Reactive claims, not the one-shot getJwtClaims(): on a cold load the token
  // lands after first paint, and a create submitted before then would omit the
  // owner axis without the selector ever having been shown. Create waits.
  const jwt = useJwtClaims();
  const isPartnerScope = jwt.status === 'resolved' && jwt.claims.scope === 'partner' && !!jwt.claims.partnerId;
  const claimsPending = mode === 'create' && jwt.status !== 'resolved';
  const fleet = useFleetOrgOwner();
  const { setOrgId: setFleetOrgId } = fleet;
  const [ownerScope, setOwnerScope] = useState<OwnerScope>('partner');
  const showOwnerScope = mode === 'create' && isPartnerScope;
  const needsOwnerOrg = showOwnerScope && ownerScope === 'organization' && fleet.needsOrgSelection;

  const reloadCatalog = useCallback(() => setCatalogReloadKey((k) => k + 1), []);

  // Fetch permission catalog while modal is open. Issue #801: UI must render
  // from API's authoritative list so the matrix matches the allowlist gate.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setCatalogError(null);
    (async () => {
      try {
        const res = await fetchWithAuth('/permissions/catalog');
        if (!res.ok) {
          if (res.status === 401) {
            void navigateTo('/login', { replace: true });
            return;
          }
          if (!cancelled) {
            setCatalogError(new HttpError(res.status, res.statusText));
          }
          return;
        }
        const data = (await res.json()) as PermissionCatalog;
        if (!cancelled) {
          setCatalog(data);
          setCatalogError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setCatalogError(err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, catalogReloadKey]);

  // Reset form whenever the modal opens or the target role changes. Previously
  // this used useState(() => {...}), whose initializer runs only on first mount,
  // so opening Edit for a role after the page mounted left every field blank
  // (issue #801 regression report). The effect with [isOpen, role, mode] re-runs
  // on each open, repopulating name/description/permissions/parentRoleId from
  // the freshly fetched role. A layout effect: it is done before the window can
  // be typed in, so it never overwrites what a person typed.
  useLayoutEffect(() => {
    if (!isOpen) return;
    setName(mode === 'clone' ? '' : role?.name || '');
    setDescription(initialDescription());
    setPermissions(role?.permissions || []);
    setParentRoleId(role?.parentRoleId || null);
    // Clone pre-fills from the source: the server copies force_mfa onto the
    // clone, so the toggle must start from the same value it will get.
    setForceMfa(role?.forceMfa === true);
    setOwnerScope('partner');
    setFleetOrgId('');
    setFormError(null);
  }, [isOpen, role, mode, setFleetOrgId]);

  // A parent org role belongs to one org; once the owner org changes it can no
  // longer be a valid parent (the API would 400), so drop it.
  const ownerOrgId = fleet.orgId;
  useEffect(() => {
    if (!showOwnerScope || ownerScope !== 'organization') return;
    setParentRoleId((current) => {
      const parent = availableParentRoles.find((r) => r.id === current);
      return parent && parent.scope === 'organization' && !parent.isSystem ? null : current;
    });
    // Keyed on the owner org only; the parent list itself is filtered by axis
    // at render time.
  }, [ownerOrgId]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: isOpen && (
      name !== (mode === 'clone' ? '' : role?.name || '') ||
      description !== initialDescription() ||
      permissionKeys(permissions) !== permissionKeys(role?.permissions || []) ||
      parentRoleId !== (role?.parentRoleId || null) ||
      forceMfa !== (role?.forceMfa === true) ||
      (showOwnerScope && ownerScope !== 'partner')),
    busy: loading,
    onClose: onCancel,
  });

  if (!isOpen) return null;

  const title = mode === 'create'
    ? i18n.t('settings:roleManager.createRole')
    : mode === 'edit'
      ? i18n.t('settings:roleManager.editRole')
      : i18n.t('settings:roleManager.cloneRole', { name: role?.name });

  // Without them the window would show permissions the role has as not granted.
  const inheritedUnread = inheritedLoading || inheritedError !== null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (inheritedUnread) return;
    if (!showOwnerScope) {
      onSubmit({ name, description, permissions, parentRoleId, forceMfa });
      return;
    }
    if (ownerScope === 'partner') {
      onSubmit({ name, description, permissions, parentRoleId, forceMfa, ownerScope });
      return;
    }
    // The disabled submit button covers clicks; this covers Enter-key and
    // programmatic submits.
    if (fleet.needsOrgSelection) {
      setFormError(i18n.t('common:layout.orgRequired.title'));
      return;
    }
    onSubmit({ name, description, permissions, parentRoleId, forceMfa, ownerScope, orgId: fleet.bodyOrgId });
  };

  // Offer only parents the API accepts: a role never inherits from itself or
  // from the other axis. The list itself holds only the built-in roles and those
  // of the partner or organization in view, so the owner is right as well.
  const roleScope = showOwnerScope ? ownerScope : role?.scope;
  const filteredParentRoles = availableParentRoles.filter(
    (r) => r.id !== role?.id && (!roleScope || r.scope === roleScope)
  );
  // The parent a role has now is named even when it is not one to pick: the
  // field must not read "no parent" for it.
  const currentParentId = role?.parentRoleId;
  const unofferedParentId = currentParentId && !filteredParentRoles.some((r) => r.id === currentParentId) ? currentParentId : null;

  const handleOwnerScopeChange = (next: OwnerScope) => {
    setOwnerScope(next);
    setFormError(null);
    const parent = availableParentRoles.find((r) => r.id === parentRoleId);
    if (parent && parent.scope !== next) {
      setParentRoleId(null);
      onParentChange?.(null);
    }
  };

  return (
    <>
      <Dialog
        open
        onClose={requestClose}
        title={title}
        labelledBy="role-form-title"
        maxWidth="4xl"
        dismissOnBackdrop={false}
        className="max-h-[90vh] overflow-y-auto p-6"
      >
        <div className="space-y-1">
          <h2 id="role-form-title" className="text-lg font-semibold">{title}</h2>
          <p className="text-sm text-muted-foreground">
            {mode === 'create'
              ? i18n.t('settings:roleManager.createANewCustomRoleWithSpecificPermissions')
              : mode === 'edit'
              ? i18n.t('settings:roleManager.modifyTheRoleNameDescriptionAndPermissions')
              : i18n.t('settings:roleManager.createANewCustomRoleBasedOnThisOne')}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-6">
          {showOwnerScope && (
            <RoleOwnerScopeField
              ownerScope={ownerScope}
              onOwnerScopeChange={handleOwnerScopeChange}
              fleet={fleet}
              disabled={loading}
            />
          )}

          {formError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="role-name" className="text-sm font-medium">
                {i18n.t('settings:roleManager.name')}</label>
              <input
                id="role-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={i18n.t('settings:roleManager.eGTechnician')}
                required
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="role-description" className="text-sm font-medium">
                {i18n.t('settings:roleManager.description')}</label>
              <input
                id="role-description"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={i18n.t('settings:roleManager.briefDescriptionOfThisRole')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="role-parent" className="text-sm font-medium">
              {i18n.t('settings:roleManager.inheritFromParentRole')}</label>
            <p className="text-xs text-muted-foreground">
              {i18n.t('settings:roleManager.selectAParentRoleToInheritItsPermissionsThisRoleWillHave')}</p>
            <select
              id="role-parent"
              value={parentRoleId || ''}
              onChange={(e) => {
                const next = e.target.value || null;
                setParentRoleId(next);
                onParentChange?.(next);
              }}
              disabled={loading}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">{i18n.t('settings:roleManager.noParentBaseRole')}</option>
              {unofferedParentId && <option value={unofferedParentId}>{role?.parentRoleName ?? unofferedParentId}</option>}
              {filteredParentRoles.map((parentRole) => (
                <option key={parentRole.id} value={parentRole.id}>
                  {parentRole.name}
                  {parentRole.isSystem ? ` (${i18n.t('settings:roleManager.system')})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-2 rounded-md border bg-muted/40 p-4">
            <label
              htmlFor="role-force-mfa"
              className="flex items-center justify-between gap-4 text-sm font-medium"
            >
              <span>{i18n.t('settings:roleManager.requireMfaForThisRole')}</span>
              <input
                id="role-force-mfa"
                data-testid="role-force-mfa-toggle"
                type="checkbox"
                checked={forceMfa}
                onChange={(e) => setForceMfa(e.target.checked)}
                disabled={loading}
                className="h-4 w-4 disabled:cursor-not-allowed disabled:opacity-50"
              />
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t('settings:roleManager.requireMfaForThisRoleHelp')}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{i18n.t('settings:roleManager.permissions')}</label>
            <p className="text-xs text-muted-foreground">
              {i18n.t('settings:roleManager.clickOnAResourceNameToToggleAllActionsOrClickAnActionHea')}{' '}{inheritedPermissions.length > 0 && (
                <span className="ml-1">
                  {i18n.t('settings:roleManager.checkboxesWith')}<span className="inline-block h-2 w-2 rounded-full bg-warning align-middle" /> {i18n.t('settings:roleManager.areInheritedFromTheParentRole')}</span>
              )}
            </p>
            <StateRegion label={i18n.t('settings:roleManager.permissions')} className="rounded-md border">
              {catalogError ? (
                <div className="px-3 py-4">
                  <CatalogLoadError message={catalogError} onRetry={reloadCatalog} />
                </div>
              ) : inheritedError ? (
                <div className="px-3 py-4">
                  <ErrorState
                    title={i18n.t('settings:roleManager.inheritedPermissionsNotLoaded')}
                    message={inheritedError.message}
                    onRetry={inheritedError.retryable ? onInheritedRetry : undefined}
                    testId="role-inherited-error"
                  />
                </div>
              ) : catalog && !inheritedLoading ? (
                <PermissionMatrix
                  catalog={catalog}
                  permissions={permissions}
                  inheritedPermissions={inheritedPermissions}
                  onChange={setPermissions}
                  disabled={loading}
                />
              ) : (
                <div className="flex items-center gap-2 px-3 py-4 text-sm text-muted-foreground">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                  {i18n.t('settings:roleManager.loadingPermissions')}</div>
              )}
            </StateRegion>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 pt-4 border-t">
            <button
              type="button"
              onClick={onCancel}
              disabled={loading}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {i18n.t('settings:roleManager.cancel')}</button>
            <button
              type="submit"
              disabled={loading || !name.trim() || !catalog || needsOwnerOrg || claimsPending || inheritedUnread}
              title={!catalog ? i18n.t('settings:roleManager.waitingForPermissionCatalog') : undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading
                ? i18n.t('settings:roleManager.saving')
                : mode === 'create'
                ? i18n.t('settings:roleManager.createRole')
                : mode === 'clone'
                ? i18n.t('settings:roleManager.cloneRole2')
                : i18n.t('settings:roleManager.saveChanges')}
            </button>
          </div>
        </form>
      </Dialog>
      {discardDialog}
    </>
  );
}

// Delete Confirmation Modal
type DeleteRoleModalProps = {
  isOpen: boolean;
  role: Role | null;
  onConfirm: () => void;
  onCancel: () => void;
  loading?: boolean;
};

export function DeleteRoleModal({
  isOpen,
  role,
  onConfirm,
  onCancel,
  loading = false
}: DeleteRoleModalProps) {
  if (!isOpen || !role) return null;

  return (
    <Dialog
      open
      onClose={() => { if (!loading) onCancel(); }}
      title={i18n.t('settings:roleManager.deleteRole')}
      labelledBy="role-delete-title"
      maxWidth="md"
      className="p-6"
    >
        <h2 id="role-delete-title" className="text-lg font-semibold">{i18n.t('settings:roleManager.deleteRole')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {i18n.t('settings:roleManager.deleteConfirmation', { name: role.name })}
        </p>
        {role.userCount > 0 && (
          <p className="mt-2 text-sm text-destructive">
            {i18n.t('settings:roleManager.assignedUsersWarning', { count: role.userCount })}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {i18n.t('settings:roleManager.cancel')}</button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={loading || role.userCount > 0}
            className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? i18n.t('settings:roleManager.deleting') : i18n.t('settings:roleManager.delete')}
          </button>
        </div>
    </Dialog>
  );
}

/**
 * A person's name, leading to where the person is listed. The people of an
 * organization are not in a partner's Users: they are in that organization's
 * own Users tab, which only a partner member with access to every organization has.
 */
function RoleUserName({ role, user }: { role: Role; user: { id: string; name: string; email: string } }) {
  const jwt = useJwtClaims();
  const { can } = usePermissions();
  const fullPartnerAccess = useFullPartnerAccess();
  const { orgId } = useOrgScope();
  const inOwnUsers = role.scope !== 'organization' || (jwt.status === 'resolved' && jwt.claims.scope === 'organization');
  if (inOwnUsers) return <UserLink id={user.id} name={user.name} />;
  if (!orgId || !fullPartnerAccess || !can('users', 'read')) return <span>{user.name}</span>;
  return <EntityLink kind="org" id={orgId} name={user.name} hash={`users&users.q=${encodeURIComponent(user.email)}`} testId="user-record-link" />;
}

// Users List Modal
type RoleUsersModalProps = {
  isOpen: boolean;
  role: Role | null;
  users: { id: string; name: string; email: string; status: string }[];
  onClose: () => void;
  loading?: boolean;
  /** The users could not be read: nothing is said about who has the role. */
  error?: LoadError | null;
  onRetry?: () => void;
};

export function RoleUsersModal({
  isOpen,
  role,
  users,
  onClose,
  loading = false,
  error = null,
  onRetry
}: RoleUsersModalProps) {
  if (!isOpen || !role) return null;

  return (
    <Dialog
      open
      onClose={onClose}
      title={i18n.t('settings:roleManager.usersWithRoleName', { role: role.name })}
      labelledBy="role-users-title"
      maxWidth="2xl"
      className="max-h-[90vh] overflow-y-auto p-6"
    >
        <div className="flex items-center justify-between">
          <div>
            <h2 id="role-users-title" className="text-lg font-semibold">{i18n.t('settings:roleManager.usersWithRoleName', { role: role.name })}</h2>
            {!loading && !error && (
              <p className="text-sm text-muted-foreground">
                {i18n.t('settings:roleManager.assignedUserCount', { count: users.length })}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={i18n.t('common:actions.close')}
            className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {error ? (
          <ErrorState
            size="sm"
            title={i18n.t('settings:rolesPage.failedToFetchRoleUsers')}
            message={error.message}
            onRetry={error.retryable ? onRetry : undefined}
            busy={loading}
            testId="role-users-error"
          />
        ) : loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="text-center">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
              <p className="mt-4 text-sm text-muted-foreground">{i18n.t('settings:roleManager.loadingUsers')}</p>
            </div>
          </div>
        ) : users.length === 0 ? (
          <div className="py-12 text-center text-sm text-muted-foreground">
            {i18n.t('settings:roleManager.noUsersAreAssignedToThisRole')}</div>
        ) : (
          <SortedPages rows={users} testId="role-users" inAddress={false}
            valueOf={{
              name: (user) => user.name,
              email: (user) => user.email,
              status: (user) => userStatusLabel((key) => i18n.t(/* i18n-dynamic */ `settings:${key}`), user.status),
            }}>
          {(list) => <>
          <div className="mt-4 overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <SortableTh {...list.column('name', i18n.t('settings:roleManager.name'))} className="px-4 py-3" />
                  <SortableTh {...list.column('email', i18n.t('settings:roleManager.email'))} className="px-4 py-3" />
                  <SortableTh {...list.column('status', i18n.t('settings:roleManager.status'))} className="px-4 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y">
                {list.pageRows.map((user) => (
                  <tr key={user.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3 text-sm font-medium"><RoleUserName role={role} user={user} /></td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">{user.email}</td>
                    <td className="px-4 py-3 text-sm">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                          userStatusChip(user.status)
                        )}
                      >
                        {userStatusLabel((key) => i18n.t(/* i18n-dynamic */ `settings:${key}`), user.status)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {list.pager && <ListPager {...list.pager} />}
          </>}
          </SortedPages>
        )}
    </Dialog>
  );
}

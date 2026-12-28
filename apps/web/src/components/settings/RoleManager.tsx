import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatDate } from '@/lib/dateTimeFormat';
import { useOrgScope } from '@/hooks/useOrgScope';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { Dialog } from '../shared/Dialog';
import { ChevronRight } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import type { OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useJwtClaims } from '@/lib/authScope';
import { useFleetOrgOwner } from '@/hooks/useFleetOrgOwner';
import { ErrorState, StateRegion, type LoadError } from '../shared/states';
import RoleOwnerScopeField from './RoleOwnerScopeField';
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
  onCreateRole?: () => void;
  onEditRole?: (role: Role) => void;
  onDeleteRole?: (role: Role) => void;
  onCloneRole?: (role: Role) => void;
  onViewUsers?: (role: Role) => void;
};

export default function RoleManager({
  roles,
  onCreateRole,
  onEditRole,
  onDeleteRole,
  onCloneRole,
  onViewUsers
}: RoleManagerProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'system' | 'custom'>('all');
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(null);
  // As the server sent them: wildcards are expanded when they are drawn, since
  // the catalog can arrive after them.
  const [rolePermissions, setRolePermissions] = useState<Record<string, EffectivePermission[]>>({});
  const orgScope = useOrgScope();
  // Per-role error state for the expansion-row fetch. Distinct from
  // catalogError so a transient /roles/:id failure doesn't get blamed on
  // the catalog (which may still be perfectly loaded) and doesn't render
  // a misleading zero-permissions matrix (issue #832).
  const [rolePermissionsError, setRolePermissionsError] = useState<Record<string, string>>({});
  const [catalog, setCatalog] = useState<PermissionCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogReloadKey, setCatalogReloadKey] = useState(0);

  const reloadCatalog = useCallback(() => setCatalogReloadKey((k) => k + 1), []);

  useEffect(() => {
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
            setCatalogError(i18n.t('settings:roleManager.failedToLoadPermissionsStatus', {
              status: res.status,
              statusText: res.statusText || i18n.t('settings:roleManager.error')
            }));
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
          setCatalogError(err instanceof Error ? err.message : t('roleManager.failedToLoadPermissions'));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [catalogReloadKey]);

  const normalizePermissions = useCallback(
    (perms: Permission[]): Permission[] => {
      if (!catalog) return [];
      const normalized: Permission[] = [];
      for (const p of perms) {
        // Expand wildcards against the catalog (no static fallback list).
        if (p.resource === '*' && p.action === '*') {
          normalized.push(...catalog.permissions);
          continue;
        }
        if (p.resource === '*') {
          for (const cp of catalog.permissions) {
            if (cp.action === p.action) normalized.push({ resource: cp.resource, action: cp.action });
          }
          continue;
        }
        if (p.action === '*') {
          for (const cp of catalog.permissions) {
            if (cp.resource === p.resource) normalized.push({ resource: cp.resource, action: cp.action });
          }
          continue;
        }
        normalized.push({ resource: p.resource, action: p.action });
      }
      return normalized;
    },
    [catalog]
  );

  // An older answer for a row never replaces a newer one.
  const rowReads = useRef<Record<string, number>>({});
  const loadRolePermissions = useCallback(async (role: Role) => {
    // Clear any prior error from a previous failed attempt before retry.
    setRolePermissionsError(prev => {
      if (!(role.id in prev)) return prev;
      const next = { ...prev };
      delete next[role.id];
      return next;
    });
    const read = (rowReads.current[role.id] ?? 0) + 1;
    rowReads.current[role.id] = read;
    const isOld = () => rowReads.current[role.id] !== read;
    try {
      // What a role inherits is in its effective permissions only.
      const res = await fetchWithAuth(role.parentRoleId ? `/roles/${role.id}/effective-permissions` : `/roles/${role.id}`);
      if (res.ok) {
        const data = await res.json();
        if (isOld()) return;
        setRolePermissions(prev => ({ ...prev, [role.id]: data.permissions || [] }));
        return;
      }
      if (isOld()) return;
      // Match the catalog-fetch pattern: 401 → login redirect, other errors
      // surface as an inline error block with a Retry button instead of
      // rendering a misleading zero-permissions matrix (#832).
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const message = i18n.t('settings:roleManager.failedToLoadPermissionsStatus', {
        status: res.status,
        statusText: res.statusText || i18n.t('settings:roleManager.error')
      });
      console.error(`Role ${role.id}: ${message}`);
      setRolePermissionsError(prev => ({ ...prev, [role.id]: message }));
    } catch (err) {
      if (isOld()) return;
      console.error(`Error fetching permissions for role ${role.id}:`, err);
      const message = err instanceof Error ? err.message : t('roleManager.networkErrorLoadingPermissions');
      setRolePermissionsError(prev => ({ ...prev, [role.id]: message }));
    }
  }, []);

  // The list was read again: what an open row shows may have changed with it.
  const drawnRoles = useRef(roles);
  useEffect(() => {
    if (drawnRoles.current === roles) return;
    drawnRoles.current = roles;
    const open = roles.find((role) => role.id === expandedRoleId);
    setRolePermissions((prev) => (open && prev[open.id] ? { [open.id]: prev[open.id] } : {}));
    if (open) void loadRolePermissions(open);
  }, [roles, expandedRoleId, loadRolePermissions]);

  const toggleExpand = useCallback(async (role: Role) => {
    if (expandedRoleId === role.id) {
      setExpandedRoleId(null);
      return;
    }
    setExpandedRoleId(role.id);
    // Re-fetch when no prior result exists OR a prior attempt errored — so
    // expanding-after-a-failure naturally retries without an extra click.
    if (!rolePermissions[role.id] || rolePermissionsError[role.id]) {
      await loadRolePermissions(role);
    }
  }, [expandedRoleId, rolePermissions, rolePermissionsError, loadRolePermissions]);

  const filteredRoles = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return roles.filter((role) => {
      const matchesQuery =
        normalizedQuery.length === 0 ||
        role.name.toLowerCase().includes(normalizedQuery) ||
        (role.description && role.description.toLowerCase().includes(normalizedQuery));

      const matchesType =
        typeFilter === 'all' ||
        (typeFilter === 'system' && role.isSystem) ||
        (typeFilter === 'custom' && !role.isSystem);

      return matchesQuery && matchesType;
    });
  }, [roles, query, typeFilter]);

  // The list holds the built-in roles and those of the partner or of the
  // organization in view; the row says which.
  const scopeLabel = (role: Role): string => {
    if (role.scope === 'partner') return t('roleManager.ownerScopePartner');
    if (role.scope === 'system') return t('roleManager.system');
    return (!role.isSystem && orgScope.org?.name) || t('roleManager.ownerScopeOrganization');
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('roleManager.roles')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('roleManager.summary', { filtered: filteredRoles.length, total: roles.length })}</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            placeholder={t('roleManager.searchRoles')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
          />
          <FilterSelect
            label={t('roleManager.typeFilterLabel')}
            value={typeFilter}
            onChange={(event) => setTypeFilter(event.target.value as 'all' | 'system' | 'custom')}
            className="w-full sm:w-40"
          >
            <option value="all">{t('roleManager.allTypes')}</option>
            <option value="system">{t('roleManager.systemRoles')}</option>
            <option value="custom">{t('roleManager.customRoles')}</option>
          </FilterSelect>
          {onCreateRole && (
            <button
              type="button"
              onClick={() => onCreateRole()}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
            >
              {t('roleManager.createRole')}</button>
          )}
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('roleManager.name')}</th>
              <th className="px-4 py-3">{t('roleManager.type')}</th>
              <th className="px-4 py-3">{t('roleManager.ownerScope')}</th>
              <th className="px-4 py-3">{t('roleManager.inheritsFrom')}</th>
              <th className="px-4 py-3">{t('roleManager.users')}</th>
              <th className="px-4 py-3">{t('roleManager.created')}</th>
              <th className="px-4 py-3 text-right">{t('roleManager.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {filteredRoles.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  {t('roleManager.noRolesFoundTryAdjustingYourSearchOrFilters')}</td>
              </tr>
            ) : (
              filteredRoles.map((role) => (
                <React.Fragment key={role.id}>
                <tr
                  data-testid={`role-row-${role.id}`}
                  className={cn('cursor-pointer transition hover:bg-muted/40', expandedRoleId === role.id && 'bg-muted/40')}
                  onClick={() => void toggleExpand(role)}
                >
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <ChevronRight
                        aria-hidden="true"
                        className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', expandedRoleId === role.id && 'rotate-90')}
                      />
                      <div>
                        {/* The click goes on to the row, which opens it. */}
                        <button type="button" aria-expanded={expandedRoleId === role.id} className="text-left text-sm font-medium">
                          {role.name}
                        </button>
                        {role.description && (
                          <div className="text-xs text-muted-foreground">
                            {role.description}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-sm">
                    <span
                      className={cn(
                        'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                        role.isSystem ? STATUS_CHIP.neutral : STATUS_CHIP.outline
                      )}
                    >
                      {role.isSystem ? t('roleManager.system') : t('roleManager.custom')}
                    </span>
                    {role.forceMfa && (
                      <span
                        data-testid="role-mfa-required-badge"
                        title={t('roleManager.mfaRequiredTooltip')}
                        className={cn('ml-2 inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium', STATUS_CHIP.neutral)}
                      >
                        {t('roleManager.mfaRequired')}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm" data-testid={`role-scope-${role.id}`}>
                    {scopeLabel(role)}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {role.parentRoleName ? (
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <svg
                          className="h-3 w-3"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M5 10l7-7m0 0l7 7m-7-7v18"
                          />
                        </svg>
                        {role.parentRoleName}
                      </span>
                    ) : (
                      <span className="text-muted-foreground/50">-</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onViewUsers?.(role);
                      }}
                      className="text-primary hover:underline"
                    >
                      {t('roleManager.userCount', { count: role.userCount })}
                    </button>
                  </td>
                  <td className="px-4 py-3 text-sm text-muted-foreground">
                    {formatDate(role.createdAt)}
                  </td>
                  <td className="px-4 py-3 text-right" onClick={(event) => event.stopPropagation()}>
                    <div className="flex justify-end gap-2">
                      {onCloneRole && (
                        <button
                          type="button"
                          onClick={() => onCloneRole(role)}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                          title={t('roleManager.cloneRole', { name: role.name })}
                        >
                          {t('roleManager.clone')}</button>
                      )}
                      {!role.isSystem && onEditRole && (
                        <button
                          type="button"
                          onClick={() => onEditRole(role)}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                        >
                          {t('roleManager.edit')}</button>
                      )}
                      {!role.isSystem && onDeleteRole && (
                        <button
                          type="button"
                          onClick={() => onDeleteRole(role)}
                          disabled={role.userCount > 0}
                          className={cn(
                            'rounded-md border px-3 py-1 text-xs font-medium',
                            role.userCount > 0
                              ? 'cursor-not-allowed opacity-50'
                              : 'border-destructive/40 text-destructive hover:bg-destructive/10'
                          )}
                          title={role.userCount > 0
                            ? t('roleManager.cannotDeleteAssignedRole')
                            : t('roleManager.deleteRole')}
                        >
                          {t('roleManager.delete')}</button>
                      )}
                    </div>
                  </td>
                </tr>
                {expandedRoleId === role.id && (
                  <tr>
                    <td colSpan={7} data-testid="role-permissions" className="border-b bg-muted/20 px-6 py-4">
                      <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('roleManager.permissionsForRole', { role: role.name })}
                      </div>
                      {/* Render precedence (intentional ordering):
                            1. Role-specific fetch error (with Retry) — must beat
                               the matrix render so a failed /roles/:id never
                                shows a misleading zero-permissions matrix (#832).
                            2. Matrix when both role-perms AND catalog are present.
                                If `catalog` is still cached from an earlier load,
                                a later catalogError shouldn't blank out an
                                already-rendered expansion (nit #1 on issue #832).
                            3. catalogError (only when catalog is also missing)
                                so the user has SOMETHING to retry from.
                            4. Loading spinner. */}
                      {rolePermissionsError[role.id] ? (
                        <CatalogLoadError
                          message={rolePermissionsError[role.id]}
                          onRetry={() => void loadRolePermissions(role)}
                        />
                      ) : rolePermissions[role.id] && catalog ? (
                        <PermissionMatrix
                          catalog={catalog}
                          permissions={normalizePermissions(rolePermissions[role.id].filter((p) => !p.inherited))}
                          inheritedPermissions={normalizePermissions(rolePermissions[role.id].filter((p) => p.inherited))}
                          onChange={() => {}}
                          disabled
                        />
                      ) : catalogError ? (
                        <CatalogLoadError message={catalogError} onRetry={reloadCatalog} />
                      ) : (
                        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                          {t('roleManager.loadingPermissions')}</div>
                      )}
                    </td>
                  </tr>
                )}
                </React.Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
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
                  {catalog.actionLabels[action] ?? action}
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
                    'font-medium hover:underline',
                    disabled && 'cursor-not-allowed opacity-50'
                  )}
                >
                  {catalog.resourceLabels[resource] ?? resource}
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
                        aria-label={`${catalog.resourceLabels[resource] ?? resource}: ${catalog.actionLabels[action] ?? action}`}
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
  const [catalogError, setCatalogError] = useState<string | null>(null);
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
            setCatalogError(i18n.t('settings:roleManager.failedToLoadPermissionsStatus', {
              status: res.status,
              statusText: res.statusText || i18n.t('settings:roleManager.error')
            }));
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
          setCatalogError(err instanceof Error ? err.message : i18n.t('settings:roleManager.failedToLoadPermissions'));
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
    dirty:
      name !== (mode === 'clone' ? '' : role?.name || '') ||
      description !== initialDescription() ||
      permissionKeys(permissions) !== permissionKeys(role?.permissions || []) ||
      parentRoleId !== (role?.parentRoleId || null) ||
      forceMfa !== (role?.forceMfa === true) ||
      (showOwnerScope && ownerScope !== 'partner'),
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
          <div className="mt-4 overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{i18n.t('settings:roleManager.name')}</th>
                  <th className="px-4 py-3">{i18n.t('settings:roleManager.email')}</th>
                  <th className="px-4 py-3">{i18n.t('settings:roleManager.status')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {users.map((user) => (
                  <tr key={user.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3 text-sm font-medium">{user.name}</td>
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
        )}
    </Dialog>
  );
}

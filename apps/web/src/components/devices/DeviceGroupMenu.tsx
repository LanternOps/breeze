// DeviceGroupMenu — the "Groups" control in the Devices filter toolbar
// (#13184 W3b, contract C11). It replaces the saved-views menu: the device
// group is the one saved set of devices.
//
// - Lists every group the caller may see in "Created by me" and "All" (each
//   group once), with the All orgs badge on partner groups and a name search.
// - Choosing a group filters the list BY REFERENCE (`groupId equals <id>`), so
//   the list shows the group's stored members, the same set every feature that
//   targets the group sees. The chosen group's evaluated time and Refresh show
//   at the top of the menu.
// - "Edit rule" copies a group's rule into the list filter, the explicit way to
//   change it.
// - The per-browser default (key `breeze.devices.defaultView`) holds a group
//   id. It applies once, only while no filter is active. A stored id that is
//   not a visible group is ignored and left in place: before the conversion
//   runs it can be a saved filter id that becomes a group with the same id.
// - "Saved filters" lists the saved filters the conversion left unconverted,
//   and applies their conditions. Nothing here creates or changes them.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ExternalLink, FolderTree, Globe, LayoutDashboard, Loader2, Pencil, Plus, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MAX_DASHBOARD_GROUPS, type FilterConditionGroup } from '@breeze/shared';
import { useDashboardGroups } from '../../lib/dashboardGroups';
import '../../lib/i18n';
import type { SetListFilter } from '../shared/filter/types';
import { useClickOutside } from '../../hooks/useClickOutside';
import { AllOrgsBadge } from './PartnerGroupDetails';
import { GroupEvaluationStatus, useGroupRefresh } from './GroupEvaluationStatus';
import { partnerGroupFilterHasRefusedField, usePartnerGroupCapabilities } from './partnerGroups';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { usePermissions } from '../../lib/permissions';
import { DeviceGroupMenuConfirm, type GroupMenuConfirmation } from './DeviceGroupMenuConfirm';
import { groupReference, referencedGroupId, sameFilter, type MenuGroup } from './deviceGroupMenuData';
import { useMenuGroups } from './useMenuGroups';
import { useListOptionsOrgId } from './listOptionsOrg';

const DEFAULT_GROUP_KEY = 'breeze.devices.defaultView';

function readDefaultGroupId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(DEFAULT_GROUP_KEY);
  } catch {
    return null;
  }
}

function writeDefaultGroupId(id: string | null) {
  try {
    if (id) window.localStorage.setItem(DEFAULT_GROUP_KEY, id);
    else window.localStorage.removeItem(DEFAULT_GROUP_KEY);
  } catch {
    // localStorage can throw in private mode or when full; the default group
    // is a convenience and never blocks the menu.
  }
}

export interface DeviceGroupMenuProps {
  /** The list's current filter. */
  value: FilterConditionGroup | null;
  /** Replace the list's filter (a group reference, a rule, or null). */
  onApply: SetListFilter;
  /** Save as group: opens the shared group dialog with the current filter. */
  onSaveAsGroup?(): void;
  /** Why the list's filter cannot be a group's rule (it uses fields only this list reads). */
  ruleBlockedReason?: string;
  /**
   * The link's filter cannot be read: `value` is null, which is not "no filter",
   * so the default group does not take its place.
   */
  unreadable?: boolean;
  /** Bumped by the toolbar after it saves a group, so the menu re-reads the list. */
  reloadKey?: number;
}

/** A group whose rule can be copied into the list filter. */
function hasEditableRule(group: MenuGroup): boolean {
  return !group.redacted && group.type === 'dynamic' && group.filterConditions !== null;
}

/**
 * "Show on dashboard" for the chosen group (#13139). Mounted only while the
 * menu shows a chosen group, so the dashboard groups are read when the menu
 * opens, not by every list that mounts the menu.
 */
function GroupDashboardToggle({ groupId }: { groupId: string }) {
  const { t } = useTranslation('devices');
  const dashboard = useDashboardGroups();
  if (dashboard.unavailable || dashboard.groupIds === null) return null;
  const shown = dashboard.isShown(groupId);
  const blocked = !shown && dashboard.atLimit;
  return (
    <button
      type="button"
      data-testid="group-menu-dashboard-toggle"
      onClick={() => void dashboard.toggle(groupId)}
      disabled={blocked || dashboard.pendingId === groupId}
      title={blocked ? t('deviceGroupsPage.dashboard.limit', { count: MAX_DASHBOARD_GROUPS }) : undefined}
      className="mt-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-primary transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
    >
      <LayoutDashboard className="h-3 w-3" aria-hidden="true" />
      {shown ? t('deviceGroupMenu.dashboard.remove') : t('deviceGroupMenu.dashboard.show')}
    </button>
  );
}

export function DeviceGroupMenu({ value, onApply, onSaveAsGroup, ruleBlockedReason, unreadable = false, reloadKey = 0 }: DeviceGroupMenuProps) {
  const { t } = useTranslation('devices');
  const { canCreatePartnerGroup, canWritePartnerGroups } = usePartnerGroupCapabilities();
  // The group routes' write check (devices.write): create, update, Refresh and
  // Make partner-wide are offered only to a caller the server would let write.
  const { can } = usePermissions();
  const canWriteDevices = can('devices', 'write');
  const saveAsGroup = canWriteDevices ? onSaveAsGroup : undefined;
  const orgScope = useOrgScope();
  // The organization of the list the menu is in, when the list is scoped to one
  // (#14214): a list pinned to an organization lists that organization's groups
  // and saved filters, whatever the switcher points at.
  const listOrgId = useListOptionsOrgId();
  const [confirmation, setConfirmation] = useState<GroupMenuConfirmation | null>(null);
  // Keyed on the list's organization scope, as the list's rows are: the menu
  // re-reads its groups when the list does.
  const scopeKey = listOrgId ? `org:${listOrgId}` : orgScopeKey(orgScope);
  const { groups, status, legacyFilters, reload } = useMenuGroups(reloadKey, scopeKey, listOrgId);
  const { refresh, refreshingIds, retryAfterSeconds } = useGroupRefresh(() => void reload(true));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [defaultId, setDefaultId] = useState<string | null>(() => readDefaultGroupId());
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const autoAppliedRef = useRef(false);
  const rereadForIdRef = useRef<string | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);
  useClickOutside(open, rootRef, close);

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  const hasFilter = value !== null && value.conditions.length > 0;
  const activeId = referencedGroupId(value);
  const activeGroup = activeId ? groups.find((group) => group.id === activeId) ?? null : null;

  // The group whose rule "Edit rule" copied into the list filter, with the rule
  // and the group's updatedAt as they were then (Update group compares the rule
  // with the stored one, and sends the time as its precondition when its own
  // re-read yields none). Kept while the list shows a rule (changed or not); a group
  // reference or no filter ends it.
  const [editing, setEditing] = useState<{ id: string; rule: FilterConditionGroup; updatedAt: string | null } | null>(null);
  useEffect(() => {
    if (value === null || activeId !== null) setEditing(null);
  }, [value, activeId]);
  const editingGroup = editing && value && !activeId ? groups.find((group) => group.id === editing.id) ?? null : null;
  const ruleChanged = editingGroup !== null && !sameFilter(value, editingGroup.filterConditions);

  // A group the list refers to but the menu has not read yet (saved in another
  // tab, or just created): read the list again, once per id.
  useEffect(() => {
    if (status !== 'ready' || !activeId || activeGroup || rereadForIdRef.current === activeId) return;
    rereadForIdRef.current = activeId;
    void reload(true);
  }, [status, activeId, activeGroup, reload]);

  // Apply the default group once, and only when no filter is active (a shared
  // link or the hash may already have set one).
  useEffect(() => {
    if (autoAppliedRef.current || status !== 'ready') return;
    autoAppliedRef.current = true;
    if (value !== null || unreadable || !defaultId) return;
    if (groups.some((group) => group.id === defaultId)) onApply(groupReference(defaultId));
  }, [status, groups, defaultId, value, unreadable, onApply]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(
    () => (needle ? groups.filter((group) => group.name.toLocaleLowerCase().includes(needle)) : groups),
    [groups, needle],
  );
  const mine = visible.filter((group) => group.createdByMe);
  const others = visible.filter((group) => !group.createdByMe);
  const legacyVisible = needle
    ? legacyFilters.filter((filter) => filter.name.toLocaleLowerCase().includes(needle))
    : legacyFilters;

  // The Device Groups page's rule for who may change a group: anyone who sees
  // an organization group's rule, and partner-group writers for a partner group.
  const canWriteGroup = (group: MenuGroup) =>
    canWriteDevices && !group.redacted && (group.ownerScope !== 'partner' || canWritePartnerGroups);

  const canRefresh = (group: MenuGroup) => hasEditableRule(group) && canWriteGroup(group);

  // Spec decision 11: only in the all-organizations view, only for a caller who
  // may create partner groups, and only for an organization group whose rule a
  // partner group can take (no orgId or groupId condition at any depth). Not
  // for a group limited to a site: its rule holds only that site's devices,
  // and a partner group has no site, so the copy would match every site of
  // every organization.
  const canMakePartnerWide = (group: MenuGroup) =>
    listOrgId === null &&
    orgScope.scope === 'all' &&
    canWriteDevices &&
    canCreatePartnerGroup &&
    group.ownerScope === 'organization' &&
    group.siteId === null &&
    hasEditableRule(group) &&
    !partnerGroupFilterHasRefusedField(group.filterConditions);

  const confirm = (next: GroupMenuConfirmation) => {
    close();
    setConfirmation(next);
  };

  const applyGroup = (group: MenuGroup) => {
    onApply(groupReference(group.id));
    close();
  };

  const editRule = (group: MenuGroup) => {
    if (!group.filterConditions) return;
    onApply(group.filterConditions, { stored: true });
    setEditing({ id: group.id, rule: group.filterConditions, updatedAt: group.updatedAt });
    close();
  };

  const toggleDefault = (group: MenuGroup) => {
    const next = defaultId === group.id ? null : group.id;
    writeDefaultGroupId(next);
    setDefaultId(next);
  };

  const renderGroup = (group: MenuGroup) => {
    const isActive = group.id === activeId;
    const isDefault = group.id === defaultId;
    return (
      <li
        key={group.id}
        data-testid={`device-group-menu-item-${group.id}`}
        className={`flex items-center gap-1 rounded px-2 py-1.5 text-sm hover:bg-muted ${isActive ? 'bg-muted' : ''}`}
      >
        <button
          type="button"
          data-testid={`device-group-menu-apply-${group.id}`}
          onClick={() => applyGroup(group)}
          title={t('deviceGroupMenu.applyTitle', { name: group.name })}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {isActive ? <Check className="h-3.5 w-3.5 shrink-0 text-primary" /> : <span className="h-3.5 w-3.5 shrink-0" />}
          <span className="truncate">{group.name}</span>
          {group.ownerScope === 'partner' && <AllOrgsBadge groupId={group.id} />}
        </button>
        {hasEditableRule(group) && (
          <button
            type="button"
            data-testid={`device-group-menu-edit-rule-${group.id}`}
            onClick={() => editRule(group)}
            title={t('deviceGroupMenu.editRuleTitle', { name: group.name })}
            aria-label={t('deviceGroupMenu.editRuleTitle', { name: group.name })}
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          data-testid={`device-group-menu-default-${group.id}`}
          onClick={() => toggleDefault(group)}
          title={isDefault ? t('deviceGroupMenu.defaultSetTitle') : t('deviceGroupMenu.setDefaultTitle')}
          aria-label={isDefault ? t('deviceGroupMenu.defaultSetTitle') : t('deviceGroupMenu.setDefaultTitle')}
          aria-pressed={isDefault}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
        >
          <Star className={`h-3.5 w-3.5 ${isDefault ? 'fill-warning text-warning' : ''}`} />
        </button>
      </li>
    );
  };

  const sectionTitle = 'px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground';

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="device-group-menu-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        title={t('deviceGroupMenu.title')}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
          open || activeGroup ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
        }`}
      >
        <FolderTree className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="max-w-40 truncate">{activeGroup ? activeGroup.name : t('deviceGroupMenu.trigger')}</span>
      </button>

      {open && (
        // A dialog, not a menu: it holds a search box, star toggles and
        // buttons. Escape closes it and returns focus to the trigger. Below
        // `sm` it pins to the viewport gutters.
        <div
          data-testid="device-group-menu"
          role="dialog"
          aria-modal="false"
          aria-label={t('deviceGroupMenu.title')}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
            triggerRef.current?.focus();
          }}
          className="absolute right-0 top-9 z-50 w-80 rounded-md border bg-popover p-1 shadow-lg max-sm:fixed max-sm:inset-x-4 max-sm:top-auto max-sm:mt-1 max-sm:w-auto"
        >
          {editingGroup && value && (
            <div data-testid="device-group-menu-editing" className="border-b px-2 pb-2 pt-1.5">
              <p className="truncate text-sm font-medium">{t('deviceGroupMenu.editingRule', { name: editingGroup.name })}</p>
              {ruleChanged && (
                <>
                  <p className="mt-0.5 text-xs text-muted-foreground">{ruleBlockedReason ?? t('deviceGroupMenu.ruleChanged')}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {saveAsGroup && !ruleBlockedReason && (
                      <button
                        type="button"
                        data-testid="device-group-menu-save-as-new-group"
                        onClick={() => {
                          close();
                          saveAsGroup();
                        }}
                        className="inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition hover:bg-muted"
                      >
                        {t('deviceGroupMenu.saveAsNewGroup')}
                      </button>
                    )}
                    {canWriteGroup(editingGroup) && editing && !ruleBlockedReason && (
                      <button
                        type="button"
                        data-testid="device-group-menu-update-group"
                        onClick={() => confirm({ kind: 'update', group: editingGroup, filter: value, loadedRule: editing.rule, loadedUpdatedAt: editing.updatedAt })}
                        className="inline-flex h-7 items-center rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition hover:opacity-90"
                      >
                        {t('deviceGroupMenu.updateGroup')}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {activeGroup && (
            <div data-testid="device-group-menu-active" className="border-b px-2 pb-2 pt-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('deviceGroupMenu.showing')}</p>
              <div className="mt-1 flex min-w-0 items-center gap-2 text-sm font-medium">
                <span className="truncate">{activeGroup.name}</span>
                {activeGroup.ownerScope === 'partner' && <AllOrgsBadge groupId={activeGroup.id} />}
              </div>
              {activeGroup.evaluation && (
                <GroupEvaluationStatus
                  groupId={activeGroup.id}
                  evaluation={activeGroup.evaluation}
                  ownerScope={activeGroup.ownerScope}
                  onRefresh={canRefresh(activeGroup) ? () => void refresh(activeGroup) : undefined}
                  refreshing={refreshingIds.has(activeGroup.id)}
                  retryAfterSeconds={retryAfterSeconds[activeGroup.id]}
                />
              )}
              <GroupDashboardToggle groupId={activeGroup.id} />
              {canMakePartnerWide(activeGroup) && (
                <button
                  type="button"
                  data-testid="device-group-menu-make-partner-wide"
                  onClick={() => confirm({ kind: 'partnerWide', group: activeGroup })}
                  title={t('deviceGroupMenu.makePartnerWideTitle')}
                  className="mt-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-primary transition hover:bg-muted"
                >
                  <Globe className="h-3 w-3" aria-hidden="true" />
                  {t('deviceGroupMenu.makePartnerWide')}
                </button>
              )}
            </div>
          )}

          <div className="px-1 pb-1 pt-1.5">
            <input
              ref={searchRef}
              type="search"
              data-testid="device-group-menu-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('deviceGroupMenu.searchPlaceholder')}
              aria-label={t('deviceGroupMenu.searchPlaceholder')}
              className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="max-h-72 overflow-y-auto">
            {status === 'loading' ? (
              <div data-testid="device-group-menu-loading" className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> {t('common:states.loading')}
              </div>
            ) : status === 'error' ? (
              <div data-testid="device-group-menu-error" role="alert" className="flex items-center justify-between gap-2 px-2 py-3 text-sm text-muted-foreground">
                <span>{t('deviceGroupMenu.loadFailed')}</span>
                <button
                  type="button"
                  data-testid="device-group-menu-retry"
                  onClick={() => void reload()}
                  className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-muted"
                >
                  {t('deviceGroupMenu.retry')}
                </button>
              </div>
            ) : groups.length === 0 ? (
              <p data-testid="device-group-menu-empty" className="px-2 py-3 text-sm text-muted-foreground">{t('deviceGroupMenu.empty')}</p>
            ) : visible.length === 0 && legacyVisible.length === 0 ? (
              <p data-testid="device-group-menu-no-matches" className="px-2 py-3 text-sm text-muted-foreground">{t('deviceGroupMenu.noMatches')}</p>
            ) : (
              <>
                {mine.length > 0 && (
                  <section data-testid="device-group-menu-section-mine" aria-label={t('deviceGroupMenu.createdByMe')}>
                    <p className={sectionTitle}>{t('deviceGroupMenu.createdByMe')}</p>
                    <ul>{mine.map(renderGroup)}</ul>
                  </section>
                )}
                {others.length > 0 && (
                  <section data-testid="device-group-menu-section-all" aria-label={t('deviceGroupMenu.all')}>
                    <p className={sectionTitle}>{t('deviceGroupMenu.all')}</p>
                    <ul>{others.map(renderGroup)}</ul>
                  </section>
                )}
              </>
            )}
            {status !== 'loading' && legacyVisible.length > 0 && (
              <section data-testid="device-group-menu-section-saved-filters" aria-label={t('deviceGroupMenu.savedFilters')}>
                <p className={sectionTitle}>{t('deviceGroupMenu.savedFilters')}</p>
                <ul>
                  {legacyVisible.map((filter) => {
                    const isActive = sameFilter(filter.conditions, value);
                    return (
                      <li key={filter.id}>
                        <button
                          type="button"
                          data-testid={`device-group-menu-saved-filter-${filter.id}`}
                          onClick={() => {
                            onApply(filter.conditions, { stored: true });
                            // The list no longer shows the edited group's rule.
                            setEditing(null);
                            close();
                          }}
                          title={t('deviceGroupMenu.applySavedFilterTitle', { name: filter.name })}
                          className={`flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted ${isActive ? 'bg-muted' : ''}`}
                        >
                          {isActive ? <Check className="h-3.5 w-3.5 shrink-0 text-primary" /> : <span className="h-3.5 w-3.5 shrink-0" />}
                          <span className="truncate">{filter.name}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>

          <hr className="my-1" />
          {saveAsGroup && (
            <button
              type="button"
              data-testid="device-group-menu-save-as-group"
              onClick={() => {
                close();
                saveAsGroup();
              }}
              // A bare group reference would save a group whose rule is "in
              // group X", a copy of X that drifts from it.
              disabled={!hasFilter || activeId !== null || ruleBlockedReason !== undefined}
              title={
                !hasFilter
                  ? t('deviceGroupMenu.buildFilterFirst')
                  : activeId !== null
                    ? t('deviceGroupMenu.listShowsGroup')
                    : ruleBlockedReason ?? t('deviceGroupMenu.saveAsGroupTitle')
              }
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              {t('deviceGroupMenu.saveAsGroup')}
            </button>
          )}
          <a
            href="/devices/groups"
            data-testid="device-group-menu-manage"
            className="flex items-center gap-2 rounded px-2 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            {t('deviceGroupMenu.manage')}
          </a>
        </div>
      )}

      <DeviceGroupMenuConfirm
        confirmation={confirmation}
        onClose={() => setConfirmation(null)}
        onGone={() => {
          setConfirmation(null);
          // The group was deleted: drop it from the menu.
          void reload(true);
        }}
        onDone={(done) => {
          setConfirmation(null);
          void reload(true);
          // The list shows the updated group by reference, the set every
          // feature that targets it now sees.
          if (done.kind === 'update') onApply(groupReference(done.group.id));
        }}
      />
    </div>
  );
}

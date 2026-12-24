// What the Groups menu keeps while it is not on screen: the groups it read, the
// default group (applied once), and the group whose rule is being edited. On a
// phone the menu lives in the filter bar's drawer and is unmounted while that is
// closed, so the bar's owner holds this and hands it to the menu.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FilterConditionGroup } from '@breeze/shared';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import type { SetListFilter } from '../shared/filter/types';
import { groupReference, referencedGroupId } from './deviceGroupMenuData';
import { useListOptionsOrgId } from './listOptionsOrg';
import { useMenuGroups } from './useMenuGroups';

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

export interface DeviceGroupMenuStateOptions {
  /** The list's current filter. */
  value: FilterConditionGroup | null;
  onApply: SetListFilter;
  /**
   * The list's filter cannot be read: `value` is null, which is not "no filter",
   * so the default group does not take its place and an edited rule stays edited.
   */
  unreadable?: boolean;
  /** Bumped after a group is saved elsewhere, so the groups are read again. */
  reloadKey?: number;
  /** False on a list of other objects: the default group is what the Devices list opens with. */
  usesDefaultGroup?: boolean;
  /** False while it is not known that the groups may be read, or they may not: nothing is requested. */
  enabled?: boolean;
}

export function useDeviceGroupMenuState({ value, onApply, unreadable = false, reloadKey = 0, usesDefaultGroup = true, enabled = true }: DeviceGroupMenuStateOptions) {
  const orgScope = useOrgScope();
  // The organization of the list the menu is in, when the list is scoped to one
  // (#14214): a list pinned to an organization lists that organization's groups
  // and saved filters, whatever the switcher points at.
  const listOrgId = useListOptionsOrgId();
  // Keyed on the list's organization scope, as the list's rows are: the menu
  // re-reads its groups when the list does.
  const scopeKey = listOrgId ? `org:${listOrgId}` : orgScopeKey(orgScope);
  const { groups, status, legacyFilters, reload } = useMenuGroups(reloadKey, scopeKey, listOrgId, enabled);
  const [defaultId, setDefaultId] = useState<string | null>(() => readDefaultGroupId());
  const autoAppliedRef = useRef(false);
  const rereadForIdRef = useRef<string | null>(null);

  const activeId = referencedGroupId(value);
  const activeGroup = activeId ? groups.find((group) => group.id === activeId) ?? null : null;

  // The group whose rule "Edit rule" copied into the list filter, with the rule
  // and the group's updatedAt as they were then (Update group compares the rule
  // with the stored one, and sends the time as its precondition when its own
  // re-read yields none). Kept while the list shows a rule (changed or not), and
  // while it holds one that cannot be read; a group reference or no filter ends it.
  const [editing, setEditing] = useState<{ id: string; rule: FilterConditionGroup; updatedAt: string | null } | null>(null);
  useEffect(() => {
    if ((value === null && !unreadable) || activeId !== null) setEditing(null);
  }, [value, activeId, unreadable]);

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
    if (!usesDefaultGroup || autoAppliedRef.current || status !== 'ready') return;
    autoAppliedRef.current = true;
    if (value !== null || unreadable || !defaultId) return;
    if (groups.some((group) => group.id === defaultId)) onApply(groupReference(defaultId));
  }, [usesDefaultGroup, status, groups, defaultId, value, unreadable, onApply]);

  const toggleDefault = useCallback((id: string) => {
    const next = defaultId === id ? null : id;
    writeDefaultGroupId(next);
    setDefaultId(next);
  }, [defaultId]);

  return { orgScope, listOrgId, groups, status, legacyFilters, reload, usesDefaultGroup, defaultId, toggleDefault, activeId, activeGroup, editing, setEditing };
}

export type DeviceGroupMenuState = ReturnType<typeof useDeviceGroupMenuState>;

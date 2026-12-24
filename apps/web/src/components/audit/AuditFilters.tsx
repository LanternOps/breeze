import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Calendar, Check, ChevronDown, Loader2, Search, User, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { AUDIT_RESULTS, type AuditResult } from '@breeze/shared';
import { useAuditResultLabels } from './AuditResultChip';
import { auditActionFilterOptions, auditPrefixLabel } from '@/lib/auditFormat';
import type { ActiveFilters, DatePreset } from './auditFilterParams';

type AuditFiltersProps = {
  /**
   * The filters currently applied to the trail. The viewer unmounts this panel
   * on Apply, so it seeds its state from here on every open; without it the
   * panel reopened showing the defaults while a custom range was active (#9941).
   */
  initialFilters?: ActiveFilters | null;
  onApply?: (filters: ActiveFilters) => void;
  onClear?: () => void;
};

type UserOption = {
  id: string;
  name: string;
  email: string;
};

// #9672: options are real server-side values. Actions are dotted-code prefixes
// derived from the audit catalog; resources are the resource_type values the
// API writes. Both are matched as prefixes, not substrings.
const actionOptions = auditActionFilterOptions();
const resourceOptions = [
  'device',
  'device_group',
  'script',
  'user',
  'organization',
  'site',
  'alert',
  'configuration_policy',
  'automation',
  'report',
  'ticket'
];

export default function AuditFilters({ initialFilters, onApply, onClear }: AuditFiltersProps) {
  const { t } = useTranslation('admin');
  const [datePreset, setDatePreset] = useState<DatePreset>(initialFilters?.datePreset ?? 'any');
  const presetLabels: Record<DatePreset, string> = {
    any: t('audit.auditFilters.presets.any'),
    today: t('audit.auditFilters.presets.today'),
    '7d': t('audit.auditFilters.presets.last7Days'),
    '30d': t('audit.auditFilters.presets.last30Days'),
    custom: t('audit.auditFilters.presets.custom')
  };
  const [customStart, setCustomStart] = useState(initialFilters?.startDate ?? '');
  const [customEnd, setCustomEnd] = useState(initialFilters?.endDate ?? '');
  const [userSearch, setUserSearch] = useState('');
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [userNotPicked, setUserNotPicked] = useState(false);
  const userErrorId = useId();
  const [selectedUserId, setSelectedUserId] = useState<string | undefined>(initialFilters?.userId);
  const [selectedActions, setSelectedActions] = useState<string[]>(initialFilters?.actions ?? []);
  const [selectedResources, setSelectedResources] = useState<string[]>(initialFilters?.resources ?? []);
  const [selectedResults, setSelectedResults] = useState<AuditResult[]>(initialFilters?.results ?? []);
  const resultLabels = useAuditResultLabels();
  const [detailsSearch, setDetailsSearch] = useState(initialFilters?.search ?? '');
  const [users, setUsers] = useState<UserOption[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);

  const fetchUsers = useCallback(async () => {
    setLoadingUsers(true);
    try {
      const response = await fetchWithAuth('/api/users');
      if (response.ok) {
        const json = await response.json();
        const data = json.data || json.users || json;
        if (Array.isArray(data)) {
          setUsers(data.map((u: Record<string, unknown>) => ({
            id: String(u.id || ''),
            name: String(u.name || u.fullName || ''),
            email: String(u.email || '')
          })));
        }
      }
    } catch {
      // Keep empty users array on error
    } finally {
      setLoadingUsers(false);
    }
  }, []);

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  const filteredUsers = useMemo(() => {
    const search = userSearch.toLowerCase();
    return users.filter(user =>
      user.name.toLowerCase().includes(search) || user.email.toLowerCase().includes(search));
  }, [userSearch, users]);

  const selectedUser = users.find(user => user.id === selectedUserId);
  // The applied user's email, while the reopened panel's user is still the one
  // that was applied. Covers the users list not having loaded (or failing), so
  // an applied user filter is neither hidden nor dropped on re-apply (#9941).
  const appliedUserEmail =
    selectedUserId && selectedUserId === initialFilters?.userId ? initialFilters.userEmail : undefined;
  const selectedUserLabel = selectedUser?.name || selectedUser?.email || appliedUserEmail || selectedUserId;

  const toggleSelection = <T extends string>(value: T, list: T[], setter: (next: T[]) => void) => {
    if (list.includes(value)) {
      setter(list.filter(item => item !== value));
    } else {
      setter([...list, value]);
    }
  };

  /** The user the typed text names: the picked one, or the only one with exactly this name or email. */
  const typedUser = (): UserOption | undefined => {
    const typed = userSearch.trim().toLowerCase();
    const isNamed = (user: UserOption) => user.name.toLowerCase() === typed || user.email.toLowerCase() === typed;
    if (selectedUser && isNamed(selectedUser)) return selectedUser;
    const matches = users.filter(isNamed);
    return matches.length === 1 ? matches[0] : undefined;
  };

  const handleApply = () => {
    const typed = userSearch.trim() !== '';
    const user = typed ? typedUser() : selectedUser;
    if (typed && !user) {
      setUserNotPicked(true);
      return;
    }
    onApply?.({
      datePreset,
      startDate: datePreset === 'custom' ? customStart : undefined,
      endDate: datePreset === 'custom' ? customEnd : undefined,
      userId: user?.id ?? selectedUserId,
      userEmail: user?.email ?? appliedUserEmail,
      actions: selectedActions,
      resources: selectedResources,
      results: selectedResults,
      search: detailsSearch
    });
  };

  const handleClear = () => {
    setDatePreset('any');
    setCustomStart('');
    setCustomEnd('');
    setUserSearch('');
    setUserNotPicked(false);
    setSelectedUserId(undefined);
    setSelectedActions([]);
    setSelectedResources([]);
    setSelectedResults([]);
    setDetailsSearch('');
    onClear?.();
  };

  return (
    <div className="space-y-6 rounded-lg border bg-card p-6">
      <div>
        <h2 className="text-lg font-semibold">{t('audit.auditFilters.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('audit.auditFilters.description')}</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Calendar className="h-4 w-4 text-muted-foreground" />
            {t('audit.auditFilters.dateRange')}
          </div>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(presetLabels) as DatePreset[]).map(preset => (
              <button
                key={preset}
                type="button"
                data-testid={`audit-date-preset-${preset}`}
                aria-pressed={datePreset === preset}
                onClick={() => setDatePreset(preset)}
                className={cn(
                  'rounded-full border px-3 py-1 text-xs font-medium',
                  datePreset === preset
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {presetLabels[preset]}
              </button>
            ))}
          </div>
          {datePreset === 'custom' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-2 text-xs font-semibold uppercase text-muted-foreground">
                {t('audit.auditFilters.start')}
                <input
                  type="date"
                  value={customStart}
                  onChange={event => setCustomStart(event.target.value)}
                  className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm text-foreground"
                />
              </label>
              <label className="space-y-2 text-xs font-semibold uppercase text-muted-foreground">
                {t('audit.auditFilters.end')}
                <input
                  type="date"
                  value={customEnd}
                  onChange={event => setCustomEnd(event.target.value)}
                  className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm text-foreground"
                />
              </label>
            </div>
          )}
        </div>

        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <User className="h-4 w-4 text-muted-foreground" />
            {t('audit.auditFilters.user')}
          </div>
          <div className="relative">
            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2">
              <Search className="h-4 w-4 text-muted-foreground" />
              <input
                type="text"
                value={userSearch}
                onChange={event => {
                  setUserSearch(event.target.value);
                  setUserNotPicked(false);
                }}
                aria-label={t('audit.auditFilters.searchUsers')}
                aria-invalid={userNotPicked || undefined}
                aria-describedby={userNotPicked ? userErrorId : undefined}
                onFocus={() => setUserMenuOpen(true)}
                onBlur={() => setTimeout(() => setUserMenuOpen(false), 150)}
                placeholder={t('audit.auditFilters.searchUsers')}
                className="w-full bg-transparent text-sm text-foreground outline-hidden"
              />
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            </div>
            {userMenuOpen && (
              <div className="absolute z-10 mt-2 w-full rounded-md border bg-card shadow-lg">
                {loadingUsers && (
                  <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t('audit.auditFilters.loadingUsers')}
                  </div>
                )}
                {!loadingUsers && filteredUsers.length === 0 && (
                  <div className="px-3 py-2 text-sm text-muted-foreground">{t('audit.auditFilters.noUsersFound')}</div>
                )}
                {filteredUsers.map(user => (
                  <button
                    key={user.id}
                    type="button"
                    onMouseDown={event => {
                      event.preventDefault();
                      setSelectedUserId(user.id);
                      setUserSearch(user.name);
                      setUserNotPicked(false);
                      setUserMenuOpen(false);
                    }}
                    className={cn(
                      'flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-muted/60',
                      selectedUserId === user.id && 'bg-muted/60'
                    )}
                  >
                    <span>
                      <span className="font-medium text-foreground">{user.name}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{user.email}</span>
                    </span>
                    {selectedUserId === user.id && <Check className="h-4 w-4 text-primary" />}
                  </button>
                ))}
              </div>
            )}
          </div>
          {userNotPicked && (
            <p id={userErrorId} role="alert" data-testid="audit-user-not-picked" className="text-sm text-destructive-ink">
              {t('audit.auditFilters.userNotPicked')}
            </p>
          )}
          {selectedUserLabel && (
            <div
              data-testid="audit-user-filter-chip"
              className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-2 text-sm"
            >
              <span className="text-muted-foreground">
                {t('audit.auditFilters.filteringBy')} <span className="font-medium text-foreground">{selectedUserLabel}</span>
              </span>
              <button
                type="button"
                onClick={() => {
                  setSelectedUserId(undefined);
                  setUserSearch('');
                  setUserNotPicked(false);
                }}
                className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
                {t('audit.auditFilters.clear')}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <h3 className="text-sm font-semibold">{t('audit.auditFilters.actionTypes')}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {actionOptions.map(action => (
              <label
                key={action}
                data-testid={`audit-action-option-${action}`}
                className="flex items-center justify-between rounded-md border bg-background px-3 py-2 text-sm"
              >
                <span className="text-foreground">{auditPrefixLabel(action)}</span>
                <input
                  type="checkbox"
                  checked={selectedActions.includes(action)}
                  onChange={() => toggleSelection(action, selectedActions, setSelectedActions)}
                  className="h-4 w-4 rounded border-muted text-primary"
                />
              </label>
            ))}
          </div>
        </div>

        <div className="space-y-3">
          <h3 className="text-sm font-semibold">{t('audit.auditFilters.resourceTypes')}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {resourceOptions.map(resource => (
              <label
                key={resource}
                data-testid={`audit-resource-option-${resource}`}
                className="flex items-center justify-between rounded-md border bg-background px-3 py-2 text-sm"
              >
                <span className="text-foreground">{auditPrefixLabel(resource)}</span>
                <input
                  type="checkbox"
                  checked={selectedResources.includes(resource)}
                  onChange={() => toggleSelection(resource, selectedResources, setSelectedResources)}
                  className="h-4 w-4 rounded border-muted text-primary"
                />
              </label>
            ))}
          </div>
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold">{t('audit.auditFilters.result')}</h3>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {AUDIT_RESULTS.map(result => (
            <label
              key={result}
              data-testid={`audit-result-option-${result}`}
              className="flex items-center justify-between rounded-md border bg-background px-3 py-2 text-sm"
            >
              <span className="text-foreground">{resultLabels[result]}</span>
              <input
                type="checkbox"
                checked={selectedResults.includes(result)}
                onChange={() => toggleSelection(result, selectedResults, setSelectedResults)}
                className="h-4 w-4 rounded border-muted text-primary"
              />
            </label>
          ))}
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold">{t('audit.auditFilters.searchDetails')}</h3>
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2">
          <Search className="h-4 w-4 text-muted-foreground" />
          <input
            type="text"
            data-testid="audit-details-search"
            value={detailsSearch}
            onChange={event => setDetailsSearch(event.target.value)}
            placeholder={t('audit.auditFilters.searchDetailsPlaceholder')}
            className="w-full bg-transparent text-sm text-foreground outline-hidden"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleApply}
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('audit.auditFilters.applyFilters')}
        </button>
        <button
          type="button"
          onClick={handleClear}
          className="inline-flex h-10 items-center justify-center rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          {t('audit.auditFilters.clearAll')}
        </button>
      </div>
    </div>
  );
}

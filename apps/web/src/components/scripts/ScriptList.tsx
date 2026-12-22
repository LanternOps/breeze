import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ScriptLanguage, OSType, ScriptRunAs, ScriptOrigin } from '@breeze/shared';
import { formatDate } from '../../lib/dateTimeFormat';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { replaceUrl } from '../../lib/replaceUrl';
import { useHashState } from '../../lib/useHashState';
import { ScopeBadge } from '../shared/ScopeBadge';
import { ObjectList } from '../shared/list';
import type { ListColumn } from '../shared/list/types';
import { useScriptListActions } from './scriptListActions';
export type { ScriptLanguage, OSType } from '@breeze/shared';
export type ScriptStatus = 'active' | 'draft' | 'archived';
type ScriptsT = TFunction<'scripts'>;

export type Script = {
  id: string;
  name: string;
  description?: string;
  language: ScriptLanguage;
  category: string;
  osTypes: OSType[];
  runAs?: ScriptRunAs;
  // #9563 — newest execution the caller can see, from GET /scripts. Null (or
  // absent on a mock/legacy row) renders "Never".
  lastRunAt?: string | null;
  status?: ScriptStatus;
  createdAt: string;
  updatedAt: string;
  // Scope fields — present when the API returns them (after org-scope-normalization).
  orgId?: string | null;
  partnerId?: string | null;
  isSystem?: boolean;
  // Provenance (Task 22, spec §4.1/§4.8). Absent on a mock/legacy row —
  // callers must treat that as 'human' / not-reviewed, never `undefined`.
  origin?: ScriptOrigin;
  /** True when the version at `scripts.version` (the head) carries a review. */
  reviewedAtHead?: boolean;
  /** Set when the script originated from a reviewed AI proposal. Null/undefined
   *  for an `ai_proposal`-origin script created via Fleet Design apply, which
   *  is AI-authored and human-approved but never model-reviewed (#5654). */
  originProposalId?: string | null;
};

type Organization = {
  id: string;
  name: string;
};

type ScriptListProps = {
  scripts: Script[];
  categories?: string[];
  onRun?: (script: Script) => void;
  onEdit?: (script: Script) => void;
  onDuplicate?: (script: Script) => void;
  onDelete?: (script: Script) => void;
  onOpenLibrary?: () => void;
  /** A bulk action changed scripts: the page reloads them. */
  onChanged?: () => void;
  timezone?: string;
  organizations?: Organization[];
};

const languageConfig: Record<ScriptLanguage, { label: string; color: string; icon: string }> = {
  powershell: { label: 'languages.powershell', color: 'bg-blue-500/20 text-blue-700 border-blue-500/40', icon: 'PS' },
  bash: { label: 'languages.bash', color: 'bg-green-500/20 text-green-700 border-green-500/40', icon: '$' },
  python: { label: 'languages.python', color: 'bg-yellow-500/20 text-yellow-700 border-yellow-500/40', icon: 'Py' },
  cmd: { label: 'languages.cmd', color: 'bg-gray-500/20 text-gray-700 border-gray-500/40', icon: '>' }
};

const statusConfig: Record<ScriptStatus, { label: string; color: string }> = {
  active: { label: 'status.active', color: 'bg-success/15 text-success border-success/30' },
  draft: { label: 'status.draft', color: 'bg-warning/15 text-warning border-warning/30' },
  archived: { label: 'status.archived', color: 'bg-muted text-muted-foreground border-border' }
};

const osLabels: Record<OSType, string> = {
  windows: 'os.windows',
  macos: 'os.macos',
  linux: 'os.linux'
};

// Mirrors ScriptProvenancePanel.tsx's ORIGIN_KEY_SUFFIX — keeps both readers
// of the existing `provenance.origin*` i18n keys in sync.
const ORIGIN_KEY_SUFFIX: Record<ScriptOrigin, string> = {
  human: 'Human',
  ai_proposal: 'AiProposal',
  imported: 'Imported',
  system: 'System',
};

function formatLastRun(dateString: string | null | undefined, t: ScriptsT, timezone?: string): string {
  if (!dateString) return t('scriptList.never');

  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return t('scriptList.relativeTime.justNow');
  if (diffMins < 60) return t('scriptList.relativeTime.minutesAgo', { count: diffMins });
  if (diffHours < 24) return t('scriptList.relativeTime.hoursAgo', { count: diffHours });
  if (diffDays < 7) return t('scriptList.relativeTime.daysAgo', { count: diffDays });
  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return formatDate(date, { timeZone: tz });
}

const FILTER_KEYS = { search: 'sq', category: 'category', language: 'lang', os: 'os', origin: 'origin' } as const;

type ScriptFilters = { search: string; category: string; language: string; os: string; origin: string };
const NO_FILTERS: ScriptFilters = { search: '', category: 'all', language: 'all', os: 'all', origin: 'all' };

function readFilters(hash: string): ScriptFilters {
  const { params } = parseHashGrammar(hash, []);
  const one = (key: string, fallback: string) => params[key]?.join(',') ?? fallback;
  return {
    search: one(FILTER_KEYS.search, ''),
    category: one(FILTER_KEYS.category, 'all'),
    language: one(FILTER_KEYS.language, 'all'),
    os: one(FILTER_KEYS.os, 'all'),
    origin: one(FILTER_KEYS.origin, 'all'),
  };
}

/**
 * The page's own filters, kept in the hash beside the list's sort and page. They
 * narrow the rows the page hands the static source, so the list's own filter
 * state is not used; `narrowKey` sends the list back to page one on a change.
 */
function useScriptFilters(): { filters: ScriptFilters; set(patch: Partial<ScriptFilters>): void; clear(): void } {
  const [filters, setFilters] = useHashState<ScriptFilters>(NO_FILTERS, readFilters);
  const write = useCallback(
    (next: ScriptFilters) => {
      if (typeof window === 'undefined') return;
      const owned: Record<string, string[] | null> = {
        [FILTER_KEYS.search]: next.search !== '' ? [next.search] : null,
        [FILTER_KEYS.category]: next.category !== 'all' ? [next.category] : null,
        [FILTER_KEYS.language]: next.language !== 'all' ? [next.language] : null,
        [FILTER_KEYS.os]: next.os !== 'all' ? [next.os] : null,
        [FILTER_KEYS.origin]: next.origin !== 'all' ? [next.origin] : null,
        // A new set of rows starts at page one.
        page: null,
      };
      const hash = writeHashKeys(window.location.hash, owned, []);
      replaceUrl(window.location.pathname + window.location.search + hash);
      setFilters(next);
    },
    [setFilters],
  );
  const set = useCallback(
    (patch: Partial<ScriptFilters>) => write({ ...readFilters(typeof window === 'undefined' ? '' : window.location.hash), ...patch }),
    [write],
  );
  const clear = useCallback(() => write(NO_FILTERS), [write]);
  return { filters, set, clear };
}

const FILTER_CONTROL =
  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

const DEFAULT_COLUMNS = ['name', 'language', 'category', 'origin', 'os', 'lastRun', 'status'];

export default function ScriptList({
  scripts,
  categories = [],
  onRun,
  onEdit,
  onDuplicate,
  onDelete,
  onOpenLibrary,
  onChanged,
  timezone,
  organizations = [],
}: ScriptListProps) {
  // `scripts` stays the default namespace, so every `t('scriptList.…')` call is
  // unaffected; `common` is added for the shared labels.
  const { t } = useTranslation(['scripts', 'common']);
  const { filters, set, clear } = useScriptFilters();
  const filtersActive = JSON.stringify(filters) !== JSON.stringify(NO_FILTERS);

  // Categories come from the scripts unless the page names them.
  const availableCategories = useMemo(() => {
    if (categories.length > 0) return categories;
    return Array.from(new Set(scripts.map((s) => s.category))).sort();
  }, [scripts, categories]);

  const filteredScripts = useMemo(() => {
    const q = filters.search.trim().toLowerCase();
    return scripts.filter((script) => {
      const matchesQuery =
        q.length === 0 || script.name.toLowerCase().includes(q) || script.description?.toLowerCase().includes(q);
      return (
        matchesQuery &&
        (filters.category === 'all' || script.category === filters.category) &&
        (filters.language === 'all' || script.language === filters.language) &&
        (filters.os === 'all' || script.osTypes.includes(filters.os as OSType)) &&
        (filters.origin === 'all' || (script.origin ?? 'human') === filters.origin)
      );
    });
  }, [scripts, filters]);

  const { actions, element } = useScriptListActions({
    scripts,
    categories: availableCategories,
    onRun,
    onEdit,
    onDuplicate,
    onDelete,
    onChanged: onChanged ?? (() => undefined),
  });

  const columns = useMemo<ListColumn<Script>[]>(
    () => [
      {
        id: 'name',
        label: t('common:labels.name'),
        sortKey: 'name',
        locked: true,
        card: 'title',
        exportValue: (s) => s.name,
        cell: (s) => (
          <div className="min-w-0 max-w-[280px]">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onEdit?.(s)}
                className="truncate text-left text-sm font-medium hover:underline"
                title={s.name}
                data-testid={`script-name-${s.id}`}
              >
                {s.name}
              </button>
              {(s.isSystem !== undefined || s.partnerId !== undefined || s.orgId !== undefined) && (
                <ScopeBadge
                  orgId={s.orgId ?? null}
                  partnerId={s.partnerId ?? null}
                  isSystem={s.isSystem ?? false}
                  orgName={organizations.find((o) => o.id === s.orgId)?.name}
                />
              )}
            </div>
            {s.description && (
              <p className="max-w-xs truncate text-xs text-muted-foreground" title={s.description}>
                {s.description}
              </p>
            )}
          </div>
        ),
      },
      {
        id: 'language',
        label: t('scriptList.headers.language'),
        sortKey: 'language',
        card: 'field',
        exportValue: (s) => s.language,
        cell: (s) => (
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
              languageConfig[s.language].color,
            )}
          >
            <span className="font-mono text-[10px]">{languageConfig[s.language].icon}</span>
            {t(/* i18n-dynamic */ `scriptList.${languageConfig[s.language].label}`)}
          </span>
        ),
      },
      {
        id: 'category',
        label: t('scriptList.headers.category'),
        sortKey: 'category',
        card: 'field',
        exportValue: (s) => s.category,
        cell: (s) => <span className="text-sm">{s.category}</span>,
      },
      {
        id: 'origin',
        label: t('provenance.origin'),
        card: 'field',
        cell: (s) => (
          <div data-testid={`script-origin-${s.id}`} className="flex flex-wrap items-center gap-1.5 text-sm">
            <span>{t(/* i18n-dynamic */ `provenance.origin${ORIGIN_KEY_SUFFIX[s.origin ?? 'human']}`)}</span>
            {(s.origin ?? 'human') === 'ai_proposal' &&
              (s.reviewedAtHead ? (
                <span
                  data-testid={`script-badge-reviewed-${s.id}`}
                  className="inline-flex items-center rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success"
                >
                  {t('provenance.reviewed')}
                </span>
              ) : s.originProposalId ? (
                // Honest downgrade (spec §4.1): a human edit cuts a head with no
                // review, so the badge must stop claiming the AI review still
                // describes the code.
                <span
                  data-testid={`script-badge-edited-since-review-${s.id}`}
                  className="inline-flex items-center rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                >
                  {t('provenance.editedSinceReview')}
                </span>
              ) : (
                // No originProposalId at all (Fleet Design apply, #5654):
                // AI-authored, human-approved at apply, but never
                // model-reviewed. "Edited since review" would imply a review
                // once existed.
                <span
                  data-testid={`script-badge-not-reviewed-${s.id}`}
                  className="inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                >
                  {t('provenance.notReviewed')}
                </span>
              ))}
          </div>
        ),
      },
      {
        id: 'os',
        label: t('scriptList.headers.os'),
        card: 'field',
        cell: (s) => (
          <div className="flex flex-wrap gap-1">
            {s.osTypes.map((os) => (
              <span key={os} className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-xs">
                {t(/* i18n-dynamic */ `scriptList.${osLabels[os]}`)}
              </span>
            ))}
          </div>
        ),
      },
      {
        id: 'lastRun',
        label: t('scriptList.headers.lastRun'),
        sortKey: 'lastRun',
        card: 'field',
        exportValue: (s) => s.lastRunAt ?? null,
        cell: (s) => <span className="text-sm text-muted-foreground">{formatLastRun(s.lastRunAt, t, timezone)}</span>,
      },
      {
        id: 'status',
        label: t('common:labels.status'),
        sortKey: 'status',
        card: 'field',
        exportValue: (s) => s.status ?? 'active',
        cell: (s) => {
          const cfg = statusConfig[s.status ?? 'active'];
          return (
            <span className={cn('inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium', cfg.color)}>
              {t(/* i18n-dynamic */ `scriptList.${cfg.label}`)}
            </span>
          );
        },
      },
    ],
    // `t` changes with the language, so the labels are rebuilt then.
    [t, onEdit, organizations, timezone],
  );

  const isSelectable = useCallback(
    (script: Script): true | { reason: string } =>
      // System scripts are read-only on the server, so no bulk action takes them.
      script.isSystem ? { reason: t('scriptList.bulk.codes.SYSTEM_SCRIPT_READ_ONLY') } : true,
    [t],
  );

  const noMatch = (
    <div className="py-10 text-center" data-testid="script-no-match">
      <p className="text-sm text-muted-foreground">{t('scriptList.empty')}</p>
      {filtersActive && (
        <button
          type="button"
          onClick={clear}
          data-testid="script-clear-filters"
          className="mt-3 text-sm font-medium text-primary underline-offset-2 hover:underline"
        >
          {t('common:list.states.clearFilters')}
        </button>
      )}
    </div>
  );

  return (
    <div data-testid="script-list">
      <ObjectList<Script, unknown>
        listId="scripts"
        label={t('scriptsPage.title')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'static', rows: filteredScripts }}
        getRowId={(s) => s.id}
        getRowLabel={(s) => s.name}
        isSelectable={isSelectable}
        actions={actions}
        narrowKey={JSON.stringify(filters)}
        toolbar={
          <div className="flex flex-1 flex-col flex-wrap gap-2 sm:flex-row sm:items-center">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                type="search"
                aria-label={t('scriptList.searchPlaceholder')}
                placeholder={t('scriptList.searchPlaceholder')}
                value={filters.search}
                onChange={(e) => set({ search: e.target.value })}
                data-testid="script-search"
                className={cn(FILTER_CONTROL, 'pl-9 sm:w-56')}
              />
            </div>
            <select
              aria-label={t('scriptList.headers.category')}
              data-testid="script-category-filter"
              value={filters.category}
              onChange={(e) => set({ category: e.target.value })}
              className={cn(FILTER_CONTROL, 'sm:w-36')}
            >
              <option value="all">{t('scriptList.filters.allCategories')}</option>
              {availableCategories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <select
              aria-label={t('scriptList.headers.language')}
              data-testid="script-language-filter"
              value={filters.language}
              onChange={(e) => set({ language: e.target.value })}
              className={cn(FILTER_CONTROL, 'sm:w-36')}
            >
              <option value="all">{t('scriptList.filters.allLanguages')}</option>
              <option value="powershell">{t('scriptList.languages.powershell')}</option>
              <option value="bash">{t('scriptList.languages.bash')}</option>
              <option value="python">{t('scriptList.languages.python')}</option>
              <option value="cmd">{t('scriptList.languages.cmd')}</option>
            </select>
            <select
              aria-label={t('scriptList.headers.os')}
              data-testid="script-os-filter"
              value={filters.os}
              onChange={(e) => set({ os: e.target.value })}
              className={cn(FILTER_CONTROL, 'sm:w-32')}
            >
              <option value="all">{t('scriptList.filters.allOs')}</option>
              <option value="windows">{t('scriptList.os.windows')}</option>
              <option value="macos">{t('scriptList.os.macos')}</option>
              <option value="linux">{t('scriptList.os.linux')}</option>
            </select>
            <select
              aria-label={t('provenance.origin')}
              data-testid="script-origin-filter"
              value={filters.origin}
              onChange={(e) => {
                if (e.target.value === 'system' && onOpenLibrary) {
                  onOpenLibrary();
                  return;
                }
                set({ origin: e.target.value });
              }}
              className={cn(FILTER_CONTROL, 'sm:w-36')}
            >
              <option value="all">{t('provenance.allOrigins')}</option>
              <option value="human">{t('provenance.originHuman')}</option>
              <option value="ai_proposal">{t('provenance.originAiProposal')}</option>
              <option value="imported">{t('provenance.originImported')}</option>
              <option value="system">{t('provenance.originSystem')}</option>
            </select>
          </div>
        }
        states={{ empty: noMatch, noMatch }}
        testId="script"
      />
      {element}
    </div>
  );
}

import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { cn } from '@/lib/utils';
import type { ScriptLanguage, OSType, ScriptRunAs, ScriptOrigin } from '@breeze/shared';
import { formatDate } from '../../lib/dateTimeFormat';
import { usePermissions } from '../../lib/permissions';
import { scriptExecutionsHref } from '../../lib/deviceScriptsLink';
import { useOrgScope } from '../../hooks/useOrgScope';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import { ObjectList } from '../shared/list';
import type { ListColumn, ListSource } from '../shared/list/types';
import type { LoadError } from '../shared/states';
import ScriptFilterBar from './ScriptFilterBar';
import { matchesScriptList, SCRIPT_LEGACY_KEYS, scriptFilterSupports } from './scriptFilterQuery';
import { useScriptListActions } from './scriptListActions';
import { scriptLockText, useScriptOwnerLock } from './useScriptLock';
import { ScriptScope } from './ScriptScope';
import { CHIP_TONE } from '../shared/chipTones';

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
  onDuplicate?: (script: Script) => void;
  onDelete?: (script: Script) => void;
  onOpenLibrary?: () => void;
  /** A bulk action changed scripts: the page reloads them. */
  onChanged?: () => void;
  /** A bulk question opened or closed. Must keep its identity between renders. */
  onQuestion?: (open: boolean) => void;
  timezone?: string;
  organizations?: Organization[];
  /** The page is reading the scripts, or could not: the list says so under its filter bar. */
  loading?: boolean;
  error?: LoadError | null;
  onRetry?: () => void;
};

const languageConfig: Record<ScriptLanguage, { label: string; color: string; icon: string }> = {
  powershell: { label: 'languages.powershell', color: CHIP_TONE.neutral, icon: 'PS' },
  bash: { label: 'languages.bash', color: CHIP_TONE.neutral, icon: '$' },
  python: { label: 'languages.python', color: CHIP_TONE.neutral, icon: 'Py' },
  cmd: { label: 'languages.cmd', color: CHIP_TONE.neutral, icon: '>' }
};

const statusConfig: Record<ScriptStatus, { label: string; color: string }> = {
  active: { label: 'status.active', color: 'bg-success/15 text-success-ink border-success/30' },
  draft: { label: 'status.draft', color: 'bg-warning/15 text-warning-ink border-warning/30' },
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

/** False for a row that says nothing of its owner. */
const hasOwner = (s: Script) => s.isSystem !== undefined || s.partnerId !== undefined || s.orgId !== undefined;

const scriptId = (s: Script) => s.id;
const scriptName = (s: Script) => s.name;

const DEFAULT_COLUMNS = ['name', 'organization', 'status', 'language', 'category', 'origin', 'os', 'lastRun'];

export default function ScriptList({
  scripts,
  categories = [],
  onRun,
  onDuplicate,
  onDelete,
  onOpenLibrary,
  onChanged,
  onQuestion,
  timezone,
  organizations = [],
  loading,
  error,
  onRetry,
}: ScriptListProps) {
  // `scripts` stays the default namespace, so every `t('scriptList.…')` call is
  // unaffected; `common` is added for the shared labels.
  const { t } = useTranslation(['scripts', 'common']);

  // Categories come from the scripts unless the page names them.
  const availableCategories = useMemo(() => {
    if (categories.length > 0) return categories;
    return Array.from(new Set(scripts.map((s) => s.category).filter(Boolean))).sort();
  }, [scripts, categories]);

  // The list is the all-organizations view unless one is chosen, as `ObjectList` has it.
  const oneOrg = useOrgScope().scope === 'org';
  const ownerName = useCallback((s: Script): string => {
    if (s.isSystem) return t('common:shared.scope.system');
    if (!s.orgId) return s.partnerId ? t('common:shared.scope.partnerWide') : '';
    return organizations.find((o) => o.id === s.orgId)?.name ?? t('common:labels.organization');
  }, [organizations, t]);

  const supports = useMemo(() => scriptFilterSupports(t), [t]);
  const source: ListSource<Script, unknown> = { kind: 'static', rows: scripts, matches: matchesScriptList, supports, loading, error, onRetry };

  // Bulk Change category and Delete: without either, the rows take no ticks.
  const { can } = usePermissions();
  const mayBulk = can('scripts', 'write') || can('scripts', 'delete');

  const { actions, element } = useScriptListActions({
    scripts,
    categories: availableCategories,
    onRun,
    onDuplicate,
    onDelete,
    onChanged: onChanged ?? (() => undefined),
    onQuestion,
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
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <EntityLink kind="script" id={s.id} name={s.name} className="text-sm font-medium" testId={`script-name-${s.id}`} />
              {oneOrg && hasOwner(s) && (
                <ScriptScope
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
        // Locked: in this view the name no longer says whose script it is.
        id: 'organization',
        label: t('common:labels.organization'),
        sortKey: 'organization',
        locked: true,
        card: 'field',
        available: ({ scope }) => scope === 'all',
        exportValue: ownerName,
        cell: (s) => hasOwner(s) && (
          // A largest width, or a long name pushes the language under the fixed actions.
          <div className="flex min-w-0 max-sm:justify-end sm:max-w-[min(18rem,22vw)]">
            <ScriptScope
              orgId={s.orgId ?? null}
              partnerId={s.partnerId ?? null}
              isSystem={s.isSystem ?? false}
              orgName={organizations.find((o) => o.id === s.orgId)?.name}
            />
          </div>
        ),
      },
      // Early: what does not fit in the window lies under the actions at the end.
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
                  className="inline-flex items-center rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success-ink"
                >
                  {t('provenance.reviewed')}
                </span>
              ) : s.originProposalId ? (
                // Honest downgrade (spec §4.1): a human edit cuts a head with no
                // review, so the badge must stop claiming the AI review still
                // describes the code.
                <span
                  data-testid={`script-badge-edited-since-review-${s.id}`}
                  className="inline-flex items-center rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink"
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
        cell: (s) => (
          <span className="text-sm text-muted-foreground">
            {s.lastRunAt
              ? <a href={scriptExecutionsHref(s.id)} className={ENTITY_LINK_CLASS} data-testid={`script-last-run-${s.id}`}>{formatLastRun(s.lastRunAt, t, timezone)}</a>
              : formatLastRun(null, t)}
          </span>
        ),
      },
    ],
    // `t` changes with the language, so the labels are rebuilt then.
    [t, organizations, ownerName, oneOrg, timezone],
  );

  const ownerLock = useScriptOwnerLock();
  // No bulk action takes a script that is read-only here. A built-in one is that in this list for everybody.
  const isSelectable = useCallback(
    (script: Script): true | { reason: string } => {
      const lock = script.isSystem ? 'builtIn' : ownerLock(script);
      return lock ? { reason: scriptLockText(t, lock) } : true;
    },
    [t, ownerLock],
  );

  return (
    <div data-testid="script-list">
      <ObjectList<Script, unknown>
        listId="scripts"
        label={t('scriptsPage.title')}
        object={t('common:stateParts.objects.scripts')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={source}
        getRowId={scriptId}
        getRowLabel={scriptName}
        isSelectable={isSelectable}
        rowSelection={mayBulk}
        actions={actions}
        legacyFilterKeys={SCRIPT_LEGACY_KEYS}
        toolbar={(state) => (
          <ScriptFilterBar
            state={state}
            supports={supports}
            scripts={scripts}
            categories={availableCategories}
            organizations={organizations}
            onOpenLibrary={onOpenLibrary}
          />
        )}
        testId="script"
      />
      {element}
    </div>
  );
}

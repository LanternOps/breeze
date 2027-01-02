// The columns, the state and the read of the enrollment key list (EnrollmentKeyManager).
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { EntityLink } from '../shared/EntityLink';
import type { ListColumn, ListQueryState, Page } from '../shared/list';
import { lastPage } from '../shared/list/ListPager';
import { parsePagedAnswer } from '../shared/list/usePagedRead';
import { readBody } from '../shared/states';

export interface EnrollmentKey {
  id: string;
  orgId: string;
  siteId: string | null;
  /** Name of the bound site (#7217) — what tells same-named Add Device keys apart. */
  siteName?: string | null;
  name: string;
  key?: string | null;
  /**
   * Redacted (null) by the API for a caller who lacks organizations:write —
   * shortCode is an enrollment-capable secret, so a read-only role never
   * receives its value. `hasShortLink` still reports whether the underlying
   * link exists, so the row can distinguish "hidden" from "never created".
   */
  shortCode?: string | null;
  hasShortLink?: boolean;
  usageCount: number;
  maxUsage: number | null;
  expiresAt: string | null;
  createdBy: string | null;
  createdAt: string;
  /**
   * Device slots across the installers minted from this key, summed over its
   * bootstrap tokens (#2992).
   *
   * A SEPARATE counter from usageCount/maxUsage, not a replacement: the modern
   * installer downloads mint no child enrollment key, so the device count the
   * operator chose lands here and nowhere else. Both get rendered; see the
   * usage cell below.
   *
   * null in TWO cases, and the API decides both — do not try to re-derive
   * either here:
   *   1. the key never produced an installer;
   *   2. every installer token under the key is one-per-DOWNLOAD rather than
   *      one-per-device (the public /s/:code and download-handle flows mint one
   *      per click), so summing them would render a denominator that grows on
   *      every click and never reaches the key's real budget.
   *
   * Case 2 is decided PER TOKEN, on `installer_bootstrap_tokens.usage_kind`
   * (#3034) — NOT by whether the key carries a `shortCode`. A shortCode does not
   * imply either answer: an operator can build a real multi-device installer
   * FROM a short-link child row (that key reports a genuine capacity), and
   * /s/:code mints a download key with no shortCode at all (that key's tokens
   * are pure click counts). Branching on `key.shortCode` here would reintroduce
   * exactly the bug #3034 fixed. See `fetchInstallerTokenUsage` in
   * routes/enrollmentKeys.ts.
   *
   * `liveConsumed` / `liveMax` (#3039) are the same sums over UNEXPIRED tokens
   * only. They drive two things below: the capacity line marks dead slots
   * instead of rendering an expired installer as "0 / 7" free capacity, and
   * `getKeyStatus` derives the row's effective status from token liveness once
   * the parent key itself is dead (the Add-Device parent is a 60-minute
   * container; its installer can live a year). Optional so a response predating
   * the field degrades to the old all-live rendering.
   */
  installerTokens?: {
    consumed: number;
    max: number;
    liveConsumed?: number;
    liveMax?: number;
  } | null;
}

const isExpired = (key: EnrollmentKey) =>
  key.expiresAt && new Date(key.expiresAt) < new Date();

const isExhausted = (key: EnrollmentKey) =>
  key.maxUsage !== null && key.usageCount >= key.maxUsage;

/**
 * Normalized liveness cut of a key's installer capacity, or null when the
 * key has no installer figure at all. Falls back to treating every token as
 * live when the API predates the live* fields, which reproduces the old
 * behavior exactly.
 */
const installerLiveness = (key: EnrollmentKey) => {
  const tokens = key.installerTokens;
  if (!tokens || tokens.max <= 0) return null;
  return {
    ...tokens,
    liveConsumed: tokens.liveConsumed ?? tokens.consumed,
    liveMax: tokens.liveMax ?? tokens.max,
  };
};

const STATUS_STYLES = {
  expired: { key: 'expired', active: false, className: 'border-destructive/30 bg-destructive/15 text-destructive-ink' },
  exhausted: { key: 'exhausted', active: false, className: 'border-warning/30 bg-warning/15 text-warning-ink' },
  active: { key: 'active', active: true, className: 'border-success/30 bg-success/15 text-success-ink' },
} as const;

/**
 * Whether the parent key ITSELF is still a redeemable credential (CLI
 * enroll, and the gate the authenticated installer-download routes apply —
 * they 410 on an expired key). Deliberately separate from the row's
 * effective status below: the Download button must follow THIS, not the
 * token-derived badge, or an expired parent with a live installer would
 * offer a download that can only 410.
 */
export const isParentActive = (key: EnrollmentKey) => !isExpired(key) && !isExhausted(key);

/**
 * Effective row status (#3039). The parent key's own expiry wins while the
 * parent is alive, but once it is dead a key that minted installers is
 * judged by its tokens — the things that actually enroll. Without this an
 * Add-Device row flips to "Expired" 60 minutes in while its installer keeps
 * enrolling devices for months (and vice versa: a dead installer under a
 * live-looking row).
 */
export const getKeyStatus = (key: EnrollmentKey) => {
  if (isParentActive(key)) return STATUS_STYLES.active;
  const tokens = key.installerTokens;
  // Only trust token liveness when the API actually reported it — a legacy
  // response without the live* fields falls through to the parent-based
  // status rather than guessing every token alive.
  if (
    tokens &&
    tokens.max > 0 &&
    tokens.liveMax !== undefined &&
    tokens.liveConsumed !== undefined
  ) {
    if (tokens.liveConsumed < tokens.liveMax) return STATUS_STYLES.active;
    if (tokens.liveMax > 0) return STATUS_STYLES.exhausted;
    return STATUS_STYLES.expired;
  }
  if (isExpired(key)) return STATUS_STYLES.expired;
  return STATUS_STYLES.exhausted;
};

/** The endpoint answers 100 rows at most and takes no order and no search. */
export const KEY_PAGE_SIZES = [25, 50, 100] as const;

/** "Hide expired" as the list's filter, so that it stands in the address. */
export const HIDE_EXPIRED: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'expired', operator: 'equals', value: 'false' }],
};
export const hidesExpired = (filter: FilterConditionGroup | null) => valueOfField(filter, 'expired') === 'false';
/** No bar offers a filter here, so nothing shows the reason. */
export const supportsKeyFilter = oneValuePerField({ expired: ['false'] }, '');

export type KeyQuery = { page: number; pageSize: number; hideExpired: boolean };
export const toKeyQuery = ({ page, pageSize, filter }: ListQueryState): KeyQuery => ({ page, pageSize, hideExpired: hidesExpired(filter) });

async function readKeys({ page, pageSize, hideExpired }: KeyQuery, signal: AbortSignal): Promise<Page<EnrollmentKey> & { total: number }> {
  const params = new URLSearchParams({ page: String(page), limit: String(pageSize) });
  if (hideExpired) params.set('expired', 'false');
  const response = await fetchWithAuth(`/enrollment-keys?${params.toString()}`, { signal });
  if (response.status === 401) void navigateTo('/login', { replace: true });
  const answer = parsePagedAnswer<{ data: EnrollmentKey[]; pagination: { total: number } }>(await readBody<unknown>(response));
  if (answer === null) throw new Error('enrollment keys: the answer has no list or no total');
  return { rows: answer.data, total: answer.pagination.total };
}

/** One page of keys. When the last key of the last page is gone: the page before, which the pager moves to. */
export async function loadKeys(query: KeyQuery, signal: AbortSignal): Promise<Page<EnrollmentKey> & { total: number }> {
  const answer = await readKeys(query, signal);
  if (answer.rows.length > 0 || answer.total === 0 || query.page === 1) return answer;
  signal.throwIfAborted();
  return readKeys({ ...query, page: Math.min(query.page - 1, lastPage(answer.total, query.pageSize)) }, signal);
}

function KeyOrganization({ orgId, name }: { orgId: string; name?: string }) {
  const { t } = useTranslation('settings');
  return name
    ? <EntityLink kind="org" id={orgId} name={name} tone="muted" />
    : <span className="text-muted-foreground">{t('apiKeyList.organizationUnknown')}</span>;
}

function ShortCode({ row, copied, onCopy }: { row: EnrollmentKey; copied: boolean; onCopy: (code: string, id: string) => void }) {
  const { t } = useTranslation('settings');
  return row.shortCode ? (
    <div className="flex items-center gap-2">
      <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono">
        {row.shortCode}
      </code>
      <button
        type="button"
        onClick={() => onCopy(row.shortCode as string, row.id)}
        className="text-muted-foreground hover:text-foreground"
        title={t('enrollmentKeys.copyShortCode')}
      >
        {copied ? (
          <svg className="h-4 w-4 text-success-ink" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        ) : (
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
        )}
      </button>
    </div>
  ) : row.hasShortLink ? (
    <span
      className="text-xs text-muted-foreground italic"
      title={t('enrollmentKeys.shortCodeHidden')}
    >
      {t('enrollmentKeys.shortCodeHidden')}
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">—</span>
  );
}

function KeyUsage({ row, defaulted }: { row: EnrollmentKey; defaulted: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <div>
      <div data-testid={`key-usage-${row.id}`}>
        {row.usageCount}{row.maxUsage !== null ? ` / ${row.maxUsage}` : ''}
      </div>
      {defaulted && (
        <div
          data-testid={`key-usage-default-${row.id}`}
          className="text-xs text-muted-foreground"
          title={t('enrollmentKeys.usageFromDefaultTitle')}
        >
          {t('enrollmentKeys.usageFromDefault')}
        </div>
      )}
      {/*
        #2992 — device slots across the installers minted from
        this key. A second line rather than a replacement for
        the numbers above, because the two count different
        things and neither can be folded into the other:
        usageCount is enrollments claimed against THIS key,
        while this is redemptions of bootstrap tokens parented
        to it. No row is guaranteed to carry both — for the
        Add-Device / guided-setup parents (the case the bug was
        reported against) usageCount is inert and this line is
        the only true statement about the installer, whereas a
        CLI or MCP-invite key has no tokens at all and only the
        line above means anything.
      */}
      {(() => {
        /*
          #3039 — the line distinguishes live from expired
          capacity so a dead installer cannot read as free
          slots:
            - all tokens live  → "Installer devices C / M"
              (unchanged);
            - none live        → the totals plus an explicit
              expired marker — the historical count stays
              (those devices really did enroll) but the
              capacity claim is withdrawn;
            - mixed            → live figures first, dead
              slots called out ("L / N live · K expired").
        */
        const live = installerLiveness(row);
        if (!live) return null;
        const label =
          live.liveMax >= live.max
            ? t('enrollmentKeys.installerUsage', {
                consumed: live.consumed,
                max: live.max,
              })
            : live.liveMax === 0
              ? t('enrollmentKeys.installerUsageExpired', {
                  consumed: live.consumed,
                  max: live.max,
                })
              : t('enrollmentKeys.installerUsageMixed', {
                  liveConsumed: live.liveConsumed,
                  liveMax: live.liveMax,
                  expired: live.max - live.liveMax,
                });
        return (
          <div
            className="text-xs text-muted-foreground"
            data-testid={`key-installer-usage-${row.id}`}
          >
            {label}
          </div>
        );
      })()}
    </div>
  );
}

export const DEFAULT_KEY_COLUMNS = ['name', 'organization', 'site', 'shortCode', 'status', 'usage', 'expires', 'created'];

export interface KeyColumnContext {
  t: TFunction;
  /** Several organizations are in view. */
  showOrganization: boolean;
  organizationName(orgId: string): string | undefined;
  canOpenSites: boolean;
  /** Keys made during this visit whose device limit came from the default. */
  defaultedKeyIds: ReadonlySet<string>;
  copiedId: string | null;
  onCopyShortCode(code: string, id: string): void;
}

export function enrollmentKeyColumns(ctx: KeyColumnContext): ListColumn<EnrollmentKey>[] {
  const { t } = ctx;
  const columns: ListColumn<EnrollmentKey>[] = [
    {
      id: 'name', label: t('common:labels.name'), locked: true, card: 'title',
      cell: (key) => <span className="break-words font-medium">{key.name}</span>,
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: () => ctx.showOrganization,
      cell: (key) => <span data-testid={`key-org-${key.id}`}><KeyOrganization orgId={key.orgId} name={ctx.organizationName(key.orgId)} /></span>,
    },
    {
      id: 'site', label: t('common:labels.site'),
      cell: (key) => (
        <div data-testid={`key-site-${key.id}`}>
          {key.siteId && key.siteName && ctx.canOpenSites
            ? <EntityLink kind="site" id={key.siteId} name={key.siteName} tone="muted" />
            : key.siteName ?? '—'}
        </div>
      ),
    },
    {
      // No export value: who has the code can enroll a device.
      id: 'shortCode', label: t('enrollmentKeys.shortCode'),
      cell: (key) => <ShortCode row={key} copied={ctx.copiedId === key.id} onCopy={ctx.onCopyShortCode} />,
    },
    {
      id: 'status', label: t('common:labels.status'),
      cell: (key) => {
        const status = getKeyStatus(key);
        return (
          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.className}`}>
            {t(/* i18n-dynamic */ `enrollmentKeys.status.${status.key}`)}
          </span>
        );
      },
    },
    { id: 'usage', label: t('enrollmentKeys.usage'), cell: (key) => <KeyUsage row={key} defaulted={ctx.defaultedKeyIds.has(key.id)} /> },
    {
      id: 'expires', label: t('enrollmentKeys.expires'),
      cell: (key) => (
        <span className="text-muted-foreground" data-testid={`key-expires-${key.id}`}>
          {key.expiresAt ? formatDateTime(key.expiresAt) : t('enrollmentKeys.never')}
        </span>
      ),
    },
    { id: 'created', label: t('common:labels.createdAt'), cell: (key) => <span className="text-muted-foreground">{formatDate(key.createdAt)}</span> },
  ];
  // The server sends one page, the newest key first, and takes no other order.
  const sortDisabledReason = t('enrollmentKeys.sortNotHere');
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}

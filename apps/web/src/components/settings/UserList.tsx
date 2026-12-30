import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { InviteMailChip, type InviteMail } from './InviteMailChip';
import { formatDate } from '@/lib/dateTimeFormat';
import { STATUS_CHIP, userStatusChip, userStatusLabel } from './statusChip';
import type { AccessOption } from './AccessPicker';
import OrgAccessCell from './OrgAccessCell';

export type UserStatus = 'active' | 'invited' | 'disabled';

/**
 * #5690 — Admin → Users list MFA status column. Derived server-side
 * (`routes/users.ts`'s `annotateMfaStatus`) from `mfaProtected` plus the
 * account's role-force and enrolment-grace-window state:
 *   - `enrolled`: the account holds a factor (mfa_enabled OR a live passkey).
 *   - `pending`: MFA is role-forced and the account is inside its (nonrenewable,
 *     per-user) enrolment grace window — `mfaEnrollmentDeadline` is set.
 *   - `overdue`: MFA is required and the grace window has lapsed (or never
 *     applied) — the live login gate is now blocking this account.
 *   - `not_required`: no role force and no org/partner setting requires MFA.
 * Optional so a payload from an older API still renders (no column shown).
 */
export type MfaStatus = 'enrolled' | 'pending' | 'overdue' | 'not_required';

export type User = {
  id: string;
  name: string;
  email: string;
  role: string;
  status: UserStatus | string;
  lastLogin: string;
  mfaEnabled?: boolean;
  /**
   * RMM-QA-166: true when the account holds ANY second factor (mfa_enabled OR a
   * live passkey). Drives the Reset MFA action; `mfaEnabled` alone hides the
   * button for a passkey-only leftover the admin must be able to reset.
   * Optional so a payload from an older API still renders (falls back to mfaEnabled).
   */
  mfaProtected?: boolean;
  /** #5690 — see `MfaStatus` above. Omitted (no column) on a legacy payload. */
  mfaStatus?: MfaStatus;
  /**
   * #7034 — partner-scope rows only: the member's organization reach. Absent
   * on organization-scope rows, which is what hides the Edit modal's
   * organization-access section for them.
   */
  orgAccess?: 'all' | 'selected' | 'none';
  orgIds?: string[] | null;
  /** #5690 — ISO deadline, set only when `mfaStatus === 'pending'`. */
  mfaEnrollmentDeadline?: string | null;
  /**
   * #12683 — organization members on the organization record: the sites the
   * member is limited to, null for every site. Present on any row, it adds the
   * Site access column.
   */
  siteIds?: string[] | null;
  /** An open invitation only: whether its mail went out. */
  inviteMail?: InviteMail;
};

type UserListProps = {
  users: User[];
  /** Names the organizations in the column that rows with an organization reach add. */
  organizations?: AccessOption[];
  /**
   * Whose users these are: the partner's own staff, also while a customer is
   * selected, or one organization's. Unset while the session is not read.
   */
  owner?: 'partner' | 'organization';
  currentUserId?: string;
  /** An action without its handler is not offered. */
  onInvite?: () => void;
  onEdit?: (user: User) => void;
  onRemove?: (user: User) => void;
  onResendInvite?: (user: User) => void;
  onResetMfa?: (user: User) => void;
  /** #12683 — partner staff only: moves the person into one of the organizations. */
  onMoveToOrg?: (user: User) => void;
  /** What the edit action is called where it changes one thing only. Defaults to Edit. */
  editLabel?: string;
  /** Whether a row links to the user's mobile devices. Default: true */
  linkDevices?: boolean;
  /**
   * #10111 — the user selected by the page's `#<userId>` hash (Wisp links a
   * user as `/settings/users#<id>`). The row is marked and scrolled into view.
   */
  highlightedUserId?: string | null;
  /**
   * The id the highlighted row was last scrolled to. Owned by the parent so
   * it survives this list being remounted (UsersPage swaps in a spinner on
   * every refetch); without it each save would jump back to the linked row.
   */
  scrolledToUserIdRef?: MutableRefObject<string | null>;
};

const mfaStatusStyles: Record<MfaStatus, string> = {
  enrolled: STATUS_CHIP.success,
  pending: STATUS_CHIP.warning,
  overdue: STATUS_CHIP.destructive,
  not_required: STATUS_CHIP.neutral,
};
const mfaStatusLabelKeys: Record<MfaStatus, string> = {
  enrolled: 'userList.mfaStatus.enrolled',
  pending: 'userList.mfaStatus.pending',
  overdue: 'userList.mfaStatus.overdue',
  not_required: 'userList.mfaStatus.notRequired',
};

/** The API answers in no fixed order. The id settles two people with one name and address. */
const byName = (a: User, b: User) =>
  a.name.localeCompare(b.name) || a.email.localeCompare(b.email) || a.id.localeCompare(b.id);

export default function UserList({
  users,
  organizations = [],
  owner,
  currentUserId,
  onInvite,
  onEdit,
  onRemove,
  onResendInvite,
  onResetMfa,
  onMoveToOrg,
  editLabel,
  linkDevices = true,
  highlightedUserId,
  scrolledToUserIdRef,
}: UserListProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const highlightedRowRef = useRef<HTMLTableRowElement | null>(null);
  const localScrolledRef = useRef<string | null>(null);
  const scrolledRef = scrolledToUserIdRef ?? localScrolledRef;
  const highlightedVisible = Boolean(highlightedUserId && users.some(u => u.id === highlightedUserId));

  // A newly linked user must not stay hidden behind an earlier search. Reset
  // during render (not in an effect) so the row is mounted before the scroll
  // effect below runs.
  const [prevHighlightedUserId, setPrevHighlightedUserId] = useState(highlightedUserId);
  if (highlightedUserId !== prevHighlightedUserId) {
    setPrevHighlightedUserId(highlightedUserId);
    if (highlightedUserId) setQuery('');
  }

  useEffect(() => {
    if (!highlightedVisible || !highlightedRowRef.current) return;
    if (scrolledRef.current === highlightedUserId) return;
    scrollWithinNearest(highlightedRowRef.current, { block: 'center' });
    scrolledRef.current = highlightedUserId ?? null;
  }, [highlightedUserId, highlightedVisible, scrolledRef]);

  const filteredUsers = useMemo(() => {
    const sorted = [...users].sort(byName);
    const normalized = query.trim().toLowerCase();
    if (!normalized) return sorted;

    return sorted.filter(user => {
      return (
        user.name.toLowerCase().includes(normalized) ||
        user.email.toLowerCase().includes(normalized) ||
        user.role.toLowerCase().includes(normalized)
      );
    });
  }, [query, users]);

  const showSiteAccess = users.some(user => user.siteIds !== undefined);
  const showOrgAccess = users.some(user => user.orgAccess !== undefined);

  const rowActions = (user: User): { key: string; node: ReactNode }[] => {
    const isSelf = user.id === currentUserId;
    const button = (key: string, label: string, onSelect: (user: User) => void, tone = 'text-primary') => ({
      key,
      node: (
        <button
          type="button"
          data-testid={`user-${key}-${user.id}`}
          onClick={() => onSelect(user)}
          className={cn('whitespace-nowrap text-sm font-medium hover:underline', tone)}
        >
          {label}
        </button>
      ),
    });
    return [
      ...(onResendInvite && user.status === 'invited'
        ? [button('resend-invite', t('userList.actions.resendInvite'), onResendInvite)]
        : []),
      ...(onEdit && !isSelf ? [button('edit', editLabel ?? t('common:actions.edit'), onEdit)] : []),
      ...(linkDevices && !isSelf
        ? [
            {
              key: 'mobile-devices',
              node: (
                <a
                  href={`/admin/users/${user.id}/devices`}
                  data-testid={`user-mobile-devices-${user.id}`}
                  className="whitespace-nowrap text-sm font-medium text-primary hover:underline"
                  title={t('userList.actions.manageMobileDevices')}
                >
                  {t('userList.actions.mobileDevices')}
                </a>
              ),
            },
          ]
        : []),
      ...(onResetMfa && !isSelf && (user.mfaProtected ?? user.mfaEnabled)
        ? [button('reset-mfa', t('userList.actions.resetMfa'), onResetMfa)]
        : []),
      ...(onMoveToOrg && !isSelf ? [button('move-to-org', t('moveUserToOrg.action'), onMoveToOrg)] : []),
      ...(onRemove && !isSelf ? [button('remove', t('common:actions.remove'), onRemove, 'text-destructive')] : []),
    ];
  };

  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold" data-testid="user-list-title">
            {owner === 'partner'
              ? t('userList.partnerTitle')
              : owner === 'organization' ? t('userList.organizationTitle') : t('userList.title')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {owner === 'partner'
              ? t('userList.partnerDescription')
              : owner === 'organization' ? t('userList.organizationDescription') : t('userList.description')}
          </p>
        </div>
        {onInvite && (
          <button
            type="button"
            data-testid="user-list-invite"
            onClick={() => onInvite()}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t('userList.actions.invite')}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1 min-w-[220px]">
          <label htmlFor="user-search" className="sr-only">
            {t('userList.searchLabel')}
          </label>
          <input
            id="user-search"
            data-testid="user-search"
            type="search"
            placeholder={t('userList.searchPlaceholder')}
            value={query}
            onChange={event => setQuery(event.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <div className="text-sm text-muted-foreground">
          {t('userList.count', { filtered: filteredUsers.length, total: users.length })}
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.name')}</th>
              <th className="px-4 py-3">{t('userList.columns.email')}</th>
              <th className="px-4 py-3">{t('userList.columns.role')}</th>
              {showSiteAccess && <th className="px-4 py-3">{t('userList.columns.siteAccess')}</th>}
              {showOrgAccess && <th className="px-4 py-3">{t('userInviteForm.orgAccess.title')}</th>}
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3">{t('userList.columns.mfaStatus')}</th>
              <th className="px-4 py-3">{t('userList.columns.lastLogin')}</th>
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {filteredUsers.map(user => {
              const highlighted = user.id === highlightedUserId;
              return (
              <tr
                key={user.id}
                ref={highlighted ? highlightedRowRef : undefined}
                data-testid={`user-row-${user.id}`}
                aria-current={highlighted ? 'true' : undefined}
                className={cn('border-t', highlighted && 'bg-primary/5 outline outline-2 -outline-offset-2 outline-primary/60')}
              >
                <td className="px-4 py-3 font-medium">{user.name}</td>
                <td className="px-4 py-3 text-muted-foreground">{user.email}</td>
                <td className="px-4 py-3">{user.role}</td>
                {showSiteAccess && (
                  <td className="px-4 py-3" data-testid={`user-sites-${user.id}`}>
                    {user.siteIds
                      ? t('userList.siteAccess.count', { count: user.siteIds.length })
                      : t('userList.siteAccess.all')}
                  </td>
                )}
                {showOrgAccess && (
                  <td className="px-4 py-3" data-testid={`user-orgs-${user.id}`}>
                    <OrgAccessCell orgAccess={user.orgAccess} orgIds={user.orgIds ?? []} organizations={organizations} />
                  </td>
                )}
                <td className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1">
                    <span
                      className={cn(
                        'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                        userStatusChip(user.status)
                      )}
                    >
                      {userStatusLabel(t, user.status)}
                    </span>
                    <InviteMailChip state={user.inviteMail} testId={`user-invite-mail-${user.id}`} />
                  </div>
                </td>
                <td className="px-4 py-3">
                  {user.mfaStatus && (
                    <span
                      className={cn(
                        'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium',
                        mfaStatusStyles[user.mfaStatus]
                      )}
                    >
                      {user.mfaStatus === 'pending' && user.mfaEnrollmentDeadline
                        ? t('userList.mfaStatus.pendingByDate', {
                            date: formatDate(user.mfaEnrollmentDeadline),
                          })
                        : t(/* i18n-dynamic */ mfaStatusLabelKeys[user.mfaStatus])}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-muted-foreground">{user.lastLogin}</td>
                <td className="px-4 py-3 text-right">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {rowActions(user).map(({ key, node }, index, { length }) => (
                      // The separator stays with the action before it when the row wraps.
                      <span key={key} className="inline-flex items-center gap-2">
                        {node}
                        {index < length - 1 && <span className="text-muted-foreground">|</span>}
                      </span>
                    ))}
                  </div>
                </td>
              </tr>
              );
            })}
            {filteredUsers.length === 0 && (
              <tr className="border-t">
                <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={7 + Number(showSiteAccess) + Number(showOrgAccess)}>
                  {t('userList.empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

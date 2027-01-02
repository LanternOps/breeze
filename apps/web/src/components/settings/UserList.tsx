import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { cn } from '@/lib/utils';
import { InviteMailChip, type InviteMail } from './InviteMailChip';
import { formatDate } from '@/lib/dateTimeFormat';
import { STATUS_CHIP, userStatusChip, userStatusLabel } from './statusChip';
import type { AccessOption } from './AccessPicker';
import OrgAccessCell from './OrgAccessCell';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { SearchBox } from '../shared/filter/SearchBox';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource } from '../shared/list';
import { parseListHash } from '../shared/list/useListHashState';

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
  roleId?: string;
  status: UserStatus | string;
  lastLogin: string;
  /** The time behind `lastLogin`, which the column sorts by. */
  lastLoginAt?: string | null;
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
  /** Its promise holds a second press for the same user back until the first is answered. */
  onResendInvite?: (user: User) => void | Promise<void>;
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
   * The id the highlighted row was last scrolled to. Owned by the parent, which
   * sets it back when a link is followed again.
   */
  scrolledToUserIdRef?: MutableRefObject<string | null>;
  /** Counts the links that were followed, so that the same one followed again shows its user again. */
  linkCount?: number;
  /** Where the person's columns and order are kept: one place for each page with this list. */
  listId?: string;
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

/** What needs attention first. */
const MFA_ORDER: MfaStatus[] = ['overdue', 'pending', 'not_required', 'enrolled'];
/** Above every number of sites or organizations. */
const EVERY = Number.MAX_SAFE_INTEGER;

/** The API answers in no fixed order. The id settles two people with one name and address. */
const byName = (a: User, b: User) =>
  a.name.localeCompare(b.name) || a.email.localeCompare(b.email) || a.id.localeCompare(b.id);

const USER_COLUMNS = ['name', 'email', 'role', 'sites', 'orgs', 'status', 'mfa', 'lastLogin'];
/** The address names a user or a tab before the keys of the list. */
const HASH = { hashPrefix: 'users' };
const DEFAULT_PAGE_SIZE = 50;
/** The list has a search and no filter: one in a link is not passed over. */
const takesNoFilter = () => ({ ok: false as const, unsupported: [] });
const CHIP = 'inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium';
const LINKED_ROW = '[data-linked-user]';
/** The whole row, and the whole card, of the user a link names. */
const LINKED_ROW_CLASS =
  '[&_tr:has([data-linked-user])]:bg-primary/5 [&_tr:has([data-linked-user])]:outline [&_tr:has([data-linked-user])]:outline-2 [&_tr:has([data-linked-user])]:-outline-offset-2 [&_tr:has([data-linked-user])]:outline-primary/60 [&_li:has([data-linked-user])]:rounded-md [&_li:has([data-linked-user])]:outline [&_li:has([data-linked-user])]:outline-2 [&_li:has([data-linked-user])]:outline-primary/60 '
  // The fixed cell has a ground of its own, which covers the ring: it draws its piece itself.
  + '[&_tr:has([data-linked-user])>td.sticky]:bg-linear-to-r [&_tr:has([data-linked-user])>td.sticky]:from-primary/5 [&_tr:has([data-linked-user])>td.sticky]:to-primary/5 [&_tr:has([data-linked-user])>td.sticky]:shadow-[inset_-2px_0_0_0_color-mix(in_srgb,var(--color-primary)_60%,transparent),inset_0_2px_0_0_color-mix(in_srgb,var(--color-primary)_60%,transparent),inset_0_-2px_0_0_color-mix(in_srgb,var(--color-primary)_60%,transparent)]';
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const userId = (user: User) => user.id;
const userName = (user: User) => user.name || user.email;

function matchesUser(user: User, { search }: ListQueryState): boolean {
  const wanted = search.trim().toLowerCase();
  return [user.name, user.email, user.role].some((text) => text.toLowerCase().includes(wanted));
}

/** The name of the user a link opened the list for; tells when it is on screen. */
function LinkedName({ name, onShown }: { name: string; onShown: () => void }) {
  const shown = useRef(onShown);
  shown.current = onShown;
  useIsomorphicLayoutEffect(() => shown.current(), []);
  return <span aria-current="true" data-linked-user="">{name}</span>;
}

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
  linkCount = 0,
  listId = 'settings.users',
}: UserListProps) {
  const { t } = useTranslation('settings');
  const rootRef = useRef<HTMLDivElement>(null);
  const localScrolledRef = useRef<string | null>(null);
  const scrolledRef = scrolledToUserIdRef ?? localScrolledRef;
  // The page's, not the list's own: the list then follows the page number written for a linked user.
  const filterState = useListFilterHash({ ...HASH, supports: takesNoFilter });

  const rows = useMemo(() => [...users].sort(byName), [users]);
  const source = useMemo<ListSource<User, never>>(
    () => ({ kind: 'static', whole: true, rows, matches: matchesUser }),
    [rows],
  );

  // Once per link: the page that holds the row, then the row itself.
  const [inOrder, setInOrder] = useState<User[]>([]);
  const showLinkedRow = useCallback(() => {
    if (!highlightedUserId || scrolledRef.current === highlightedUserId) return;
    const names = [...(rootRef.current?.querySelectorAll<HTMLElement>(LINKED_ROW) ?? [])];
    // The row is there twice, for a wide screen and for a phone; one of them is drawn.
    const drawn = names.find((el) => el.getClientRects().length > 0) ?? names[0];
    const row = drawn?.closest<HTMLElement>('tr,li');
    if (!row) return;
    scrollWithinNearest(row, { block: 'center' });
    scrolledRef.current = highlightedUserId;
  }, [highlightedUserId, scrolledRef]);
  useEffect(() => {
    if (!highlightedUserId || scrolledRef.current === highlightedUserId) return;
    const index = inOrder.findIndex((user) => user.id === highlightedUserId);
    if (index < 0) return;
    const size = parseListHash(window.location.hash, HASH).pageSize ?? DEFAULT_PAGE_SIZE;
    const page = Math.floor(index / size) + 1;
    const next = writeHashKeys(
      window.location.hash,
      { 'users.page': page > 1 ? [String(page)] : null, 'users.size': [String(size)] },
      [],
    );
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [highlightedUserId, linkCount, inOrder, scrolledRef]);

  const showSiteAccess = users.some(user => user.siteIds !== undefined);
  const showOrgAccess = users.some(user => user.orgAccess !== undefined);

  const columns = useMemo<ListColumn<User>[]>(() => {
    const all: (ListColumn<User> | false)[] = [
      {
        id: 'name',
        label: t('common:labels.name'),
        locked: true,
        card: 'title',
        sortKey: 'name',
        exportValue: (user) => user.name,
        cell: (user) => (
          <span className="font-medium">
            {user.id === highlightedUserId ? <LinkedName key={`${user.id} ${linkCount}`} name={user.name} onShown={showLinkedRow} /> : user.name}
          </span>
        ),
      },
      {
        id: 'email',
        label: t('userList.columns.email'),
        card: 'subtitle',
        sortKey: 'email',
        exportValue: (user) => user.email,
        cell: (user) => <span className="block min-w-48 break-words text-muted-foreground">{user.email}</span>,
      },
      { id: 'role', label: t('userList.columns.role'), sortKey: 'role', exportValue: (user) => user.role, cell: (user) => user.role },
      showSiteAccess && {
        id: 'sites',
        label: t('userList.columns.siteAccess'),
        sortKey: 'sites',
        exportValue: (user) => user.siteIds?.length ?? EVERY,
        cell: (user) => (
          <span data-testid={`user-sites-${user.id}`}>
            {user.siteIds ? t('userList.siteAccess.count', { count: user.siteIds.length }) : t('userList.siteAccess.all')}
          </span>
        ),
      },
      showOrgAccess && {
        id: 'orgs',
        label: t('userInviteForm.orgAccess.title'),
        sortKey: 'orgs',
        exportValue: (user) => (user.orgAccess === 'all' ? EVERY : user.orgAccess === 'selected' ? (user.orgIds?.length ?? 0) : 0),
        cell: (user) => (
          <div data-testid={`user-orgs-${user.id}`}>
            <OrgAccessCell orgAccess={user.orgAccess} orgIds={user.orgIds ?? []} organizations={organizations} />
          </div>
        ),
      },
      {
        id: 'status',
        label: t('common:labels.status'),
        sortKey: 'status',
        exportValue: (user) => userStatusLabel(t, user.status),
        cell: (user) => (
          <span className="inline-flex flex-wrap items-center gap-1">
            <span className={cn(CHIP, userStatusChip(user.status))}>{userStatusLabel(t, user.status)}</span>
            <InviteMailChip state={user.inviteMail} testId={`user-invite-mail-${user.id}`} />
          </span>
        ),
      },
      {
        id: 'mfa',
        label: t('userList.columns.mfaStatus'),
        sortKey: 'mfa',
        exportValue: (user) => (user.mfaStatus ? MFA_ORDER.indexOf(user.mfaStatus) : null),
        cell: (user) =>
          user.mfaStatus ? (
            <span className={cn(CHIP, mfaStatusStyles[user.mfaStatus])}>
              {user.mfaStatus === 'pending' && user.mfaEnrollmentDeadline
                ? t('userList.mfaStatus.pendingByDate', { date: formatDate(user.mfaEnrollmentDeadline) })
                : t(/* i18n-dynamic */ mfaStatusLabelKeys[user.mfaStatus])}
            </span>
          ) : (
            '—'
          ),
      },
      {
        id: 'lastLogin',
        label: t('userList.columns.lastLogin'),
        sortKey: 'lastLogin',
        exportValue: (user) => (user.lastLoginAt ? Date.parse(user.lastLoginAt) : null),
        cell: (user) => <span className="text-muted-foreground">{user.lastLoginAt === null ? t('usersPage.never') : user.lastLogin}</span>,
      },
    ];
    return all.filter((column) => column !== false);
  }, [t, showSiteAccess, showOrgAccess, organizations, highlightedUserId, linkCount, showLinkedRow]);

  // A newer invitation ends the link of the older one, so two quick presses send one. The ref holds the
  // second press back before the state is drawn.
  const resendingRef = useRef(new Set<string>());
  const [resending, setResending] = useState<ReadonlySet<string>>(new Set());
  const resendInvite = async (user: User) => {
    if (!onResendInvite || resendingRef.current.has(user.id)) return;
    resendingRef.current.add(user.id);
    setResending(new Set(resendingRef.current));
    try {
      await onResendInvite(user);
    } finally {
      resendingRef.current.delete(user.id);
      setResending(new Set(resendingRef.current));
    }
  };

  // Drawn here and not from the list's `actions`, which has no links: the mobile devices of a user are a page.
  const renderRowActions = (user: User): ReactNode => {
    const isSelf = user.id === currentUserId;
    const item = (key: string, label: string, onSelect: (user: User) => void, more?: Partial<ActionMenuItem>): ActionMenuItem => ({
      id: key,
      label,
      testId: `user-${key}-${user.id}`,
      onSelect: () => onSelect(user),
      ...more,
    });
    const items: ActionMenuItem[] = [];
    if (onResendInvite && user.status === 'invited') items.push(item('resend-invite', t('userList.actions.resendInvite'), (u) => void resendInvite(u), { disabled: resending.has(user.id) }));
    if (linkDevices && !isSelf) {
      items.push({
        id: 'mobile-devices',
        label: t('userList.actions.mobileDevices'),
        hint: t('userList.actions.manageMobileDevices'),
        href: `/admin/users/${user.id}/devices`,
        testId: `user-mobile-devices-${user.id}`,
      });
    }
    if (onResetMfa && !isSelf && (user.mfaProtected ?? user.mfaEnabled)) items.push(item('reset-mfa', t('userList.actions.resetMfa'), onResetMfa));
    if (onMoveToOrg && !isSelf) items.push(item('move-to-org', t('moveUserToOrg.action'), onMoveToOrg));
    if (onRemove && !isSelf) items.push(item('remove', t('common:actions.remove'), onRemove, { tone: 'destructive', separatorBefore: items.length > 0 }));
    const editable = onEdit !== undefined && !isSelf;
    if (!editable && items.length === 0) return null;
    return (
      <div className="flex items-center justify-end gap-1">
        {editable && (
          <button
            type="button"
            data-testid={`user-edit-${user.id}`}
            onClick={() => onEdit(user)}
            className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted"
          >
            {editLabel ?? t('common:actions.edit')}
          </button>
        )}
        <ActionMenu
          label={t('common:list.row.menuLabel', { name: userName(user) })}
          items={items}
          testId={`user-menu-${user.id}`}
          triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
        />
      </div>
    );
  };
  const offersActions = Boolean(onEdit || onRemove || onResendInvite || onResetMfa || onMoveToOrg || linkDevices);

  const title = owner === 'partner'
    ? t('userList.partnerTitle')
    : owner === 'organization' ? t('userList.organizationTitle') : t('userList.title');

  return (
    <div ref={rootRef} className={cn('space-y-4 rounded-lg border bg-card p-4 shadow-xs sm:p-6', LINKED_ROW_CLASS)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold" data-testid="user-list-title">
            {title}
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

      <ObjectList<User, never>
        listId={listId}
        hashPrefix={HASH.hashPrefix}
        label={title}
        object={t('userList.object')}
        columns={columns}
        defaultColumns={USER_COLUMNS}
        source={source}
        filterState={filterState}
        onSortedRows={setInOrder}
        getRowId={userId}
        getRowLabel={userName}
        rowSelection={false}
        renderRowActions={offersActions ? renderRowActions : undefined}
        toolbar={(api) => (
          <SearchBox
            value={api.search}
            onChange={api.setSearch}
            scope={t('userList.searchPlaceholder')}
            wait={false}
            testId="user-search"
            framed
            className="sm:w-96"
          />
        )}
        testId="users"
      />
    </div>
  );
}

import '@/lib/i18n';
import { usePageHistory } from '@/lib/usePageHistory';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MemoryBlockDto } from '@breeze/shared';
import { fetchAndApplyPreferences, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useAiStore } from '../../stores/aiStore';
import { useJwtClaims } from '../../lib/authScope';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { SortableTh } from '../shared/SortableTh';
import { OverflowTabs } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { useDeviceFacts } from '../incidents/useDeviceNames';
import { IncidentDeviceLink } from '../incidents/IncidentDeviceLink';
import { UserLink } from '../remote/UserLink';
import { permissionLabel } from './permissionLabels';
import { useSortedPages } from './useSortedPages';
import { MemoryContent, memoryDeviceId, memorySubject } from './wispMemoryContent';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { asList } from '@/lib/asList';
import { useHashState } from '@/lib/useHashState';
import { useHashParam } from '@/lib/useHashParam';
import { writeHashKeys } from '@/lib/hashParams';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { useWispServerState } from '@/lib/wispVisibility';

type TabId = 'mine' | 'org' | 'partner' | 'users';
type UserOption = { id: string; name?: string; email?: string };

/** The API answers at most this many, the most recently updated first (`MEMORY_LIST_LIMIT`), and does not say when it left some out. */
const LIST_LIMIT = 500;

/** What GET /users asks for, which fills the choice of a technician. */
const USERS_READ = { resource: 'users', action: 'read' } as const;

const NONE: MemoryBlockDto[] = [];
const CONFIDENCE_WEIGHT: Record<string, number> = { low: 0, medium: 1, high: 2 };

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

const STATUS_PILL: Record<MemoryBlockDto['status'], string> = {
  unconfirmed: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  confirmed: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  retracted: 'bg-muted text-muted-foreground',
};

const userName = (user: UserOption): string => user.name || user.email || user.id;

const parseHashTab = (hash: string): TabId | undefined => {
  const id = /(?:^|&)tab=([a-z]+)/.exec(hash)?.[1];
  return id === 'mine' || id === 'org' || id === 'partner' || id === 'users' ? id : undefined;
};

/**
 * Wisp memory (W03): review what Wisp remembered and confirm or retract it.
 * What a block holds is drawn as inert text (`MemoryContent`).
 */
export default function WispMemoryPage() {
  usePageHistory();
  const { t } = useTranslation('settings');
  const { t: tCommon } = useTranslation('common');
  // Wisp routes answer 404 where Wisp is off: say so instead of "Failed to load".
  // `error` (no usable answer) falls through to the normal read, which reports its own failure.
  const wispState = useWispServerState();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) === true;
  const viewerId = useAuthStore((s) => s.user?.id);
  const organizations = useOrgStore((s) => s.organizations);
  // UX only; the API re-checks. Undecodable token ⇒ treat as partner (server decides).
  const jwt = useJwtClaims();
  const scope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  const showPartnerTab = scope === null || scope === 'partner';

  const { permissions, can } = usePermissions();
  const mayReadUsers = can(USERS_READ.resource, USERS_READ.action);
  const showUsersTab = canManagePartnerWide && mayReadUsers;

  const tabs = useMemo(() => {
    const list: TabId[] = ['mine', 'org'];
    if (showPartnerTab) list.push('partner');
    if (showUsersTab) list.push('users');
    return list;
  }, [showPartnerTab, showUsersTab]);

  const [tab, setTabState] = useHashState<TabId>('mine', parseHashTab);
  const activeTab: TabId = tabs.includes(tab) ? tab : 'mine';
  // An address that names the technicians for a person who may not see them opens the first tab and
  // says why. The address stays, so that it opens once the role allows it.
  const usersRefused = tab === 'users' && permissions !== undefined && !showUsersTab;
  // The stored permissions can be older than the role: ask once before the refusal stands.
  useEffect(() => {
    if (usersRefused) void fetchAndApplyPreferences();
  }, [usersRefused]);
  // The choice of a link holds; without one the tab follows the organization in the header.
  const [pickedOrgId, setPickedOrgId] = useHashParam('org');
  const headerOrgId = useOrgStore((s) => s.currentOrgId);
  const orgId = pickedOrgId || headerOrgId || '';
  const [userId, setUserId] = useHashParam('user');
  const [users, setUsers] = useState<UserOption[]>([]);
  const [usersError, setUsersError] = useState(false);
  const [usersAttempt, setUsersAttempt] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [retracting, setRetracting] = useState<MemoryBlockDto | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // The tab stays when the header moves to another organization; `org` and `user` belong to the one before.
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    const open = parseHashTab(window.location.hash.replace(/^#/, ''));
    return open ? `tab=${open}` : null;
  }), []);

  const setTab = (next: TabId) => {
    setTabState(next);
    window.location.hash = writeHashKeys(window.location.hash, { tab: [next], page: null }, []);
  };

  useEffect(() => {
    if (activeTab !== 'users' || users.length > 0) return;
    let live = true;
    setUsersError(false);
    void fetchWithAuth('/users')
      .then(async (response) => {
        if (response.status === 401) {
          UNAUTHORIZED();
          return;
        }
        if (!response.ok) throw new Error(`GET /users failed (${response.status})`);
        const data = await response.json();
        if (live) setUsers(asList(data, 'users') as UserOption[]);
      })
      .catch((error: unknown) => {
        // Without this an empty picker reads as "no colleagues" rather than "failed to load".
        console.error('[WispMemoryPage] user list failed', error);
        if (live) setUsersError(true);
      });
    return () => {
      live = false;
    };
  }, [activeTab, users.length, usersAttempt]);

  const listUrl = useMemo<string | null>(() => {
    if (activeTab === 'mine') return '/wisp/memory?scope=mine';
    if (activeTab === 'partner') return '/wisp/memory?scope=partner';
    if (activeTab === 'org') return orgId ? `/wisp/memory?scope=org&orgId=${encodeURIComponent(orgId)}` : null;
    return userId ? `/wisp/memory/users/${encodeURIComponent(userId)}` : null;
  }, [activeTab, orgId, userId]);

  const read = useRead<MemoryBlockDto[]>(
    wispState === 'loading' || wispState === 'off' ? null : listUrl,
    async (url, signal) => {
      const response = await fetchWithAuth(url);
      if (response.status === 401 && !signal.aborted) UNAUTHORIZED();
      return (await readBody<{ blocks?: MemoryBlockDto[] }>(response)).blocks ?? [];
    },
    { keepOnFailure: (rows) => rows.length > 0 },
  );
  const canOpenDevices = can('devices', 'read');
  const deviceIds = canOpenDevices ? (read.data ?? []).flatMap((block) => memoryDeviceId(block) ?? []) : [];
  const deviceFacts = useDeviceFacts(deviceIds, activeTab === 'org' ? orgId : null, read.data);
  const subjectOf = (block: MemoryBlockDto) => memorySubject(block) ?? t(/* i18n-dynamic */ `wispMemory.type.${block.blockType}`);

  const blocks = read.data ?? NONE;
  const cut = blocks.length >= LIST_LIMIT;
  const list = useSortedPages({
    rows: blocks,
    complete: !cut,
    testId: 'wisp-memory',
    valueOf: {
      subject: subjectOf,
      type: (block) => t(/* i18n-dynamic */ `wispMemory.type.${block.blockType}`),
      status: (block) => t(/* i18n-dynamic */ `wispMemory.statusValue.${block.status}`),
      confidence: (block) => CONFIDENCE_WEIGHT[block.confidence],
      updated: (block) => Date.parse(block.updatedAt),
    },
  });
  const COLUMNS = ['subject', 'type', 'status', 'confidence', 'updated'] as const;
  const columnLabel = (key: (typeof COLUMNS)[number]) => t(/* i18n-dynamic */ `wispMemory.columns.${key}`);

  const mutate = async (block: MemoryBlockDto, action: 'confirm' | 'retract') => {
    const failed = t(/* i18n-dynamic */ action === 'confirm' ? 'wispMemory.confirmFailed' : 'wispMemory.retractFailed');
    const closeQuestion = () => setRetracting((open) => (open?.id === block.id ? null : open));
    setBusyId(block.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/wisp/memory/${block.id}/${action}`, { method: 'POST' }),
        errorFallback: failed,
        successMessage: t(/* i18n-dynamic */ action === 'confirm' ? 'wispMemory.confirmed' : 'wispMemory.retracted'),
        onUnauthorized: UNAUTHORIZED,
      });
      if (action === 'retract') closeQuestion();
      read.reload();
    } catch (error) {
      handleActionError(error, failed);
      // 404 (gone) / 409 (retracted or superseded meanwhile): the row is stale — reload so it stops offering actions.
      if (error instanceof ActionError && (error.status === 404 || error.status === 409)) {
        if (action === 'retract') closeQuestion();
        read.reload();
      }
    } finally {
      setBusyId((id) => (id === block.id ? null : id));
    }
  };

  const openConversation = async (sessionId: string) => {
    try {
      await useAiStore.getState().loadSession(sessionId);
    } catch (error) {
      console.error('[WispMemoryPage] loadSession failed', error);
    }
    // loadSession clears the session on a 404 (erased or expired) without raising;
    // opening then would show an empty panel with no explanation.
    if (useAiStore.getState().sessionId !== sessionId) {
      showToast({ type: 'error', message: t('wispMemory.conversationUnavailable') });
      return;
    }
    useAiStore.getState().open();
  };

  // The API refuses the rest: memory for everyone is changed only by someone who manages
  // every organization, and a person's own memory only by that person.
  const mayChange = (block: MemoryBlockDto) => {
    if (block.ownerKind === 'partner') return canManagePartnerWide;
    return block.ownerKind !== 'user' || block.ownerUserId === viewerId;
  };

  const memoryDevice = (block: MemoryBlockDto) => {
    const deviceId = memoryDeviceId(block);
    if (!deviceId) return null;
    const facts = deviceFacts(deviceId);
    return (
      <div className="mt-0.5 text-xs font-normal">
        {facts?.left && !facts.name
          ? <span className="text-muted-foreground">{t('wispMemory.deviceGone')}</span>
          : <IncidentDeviceLink deviceId={deviceId} name={facts && facts.name} />}
      </div>
    );
  };

  // No flash of the tabs and a spinner before an `off` answer replaces them.
  if (wispState === 'loading') return null;
  if (wispState === 'off') {
    return (
      <div className="space-y-6">
        <PageHeader title={t('wispMemory.title')} />
        <p data-testid="wisp-memory-unavailable" className="rounded-lg border p-6 text-sm text-muted-foreground">
          {tCommon('nav.wispLockedServer')}
        </p>
      </div>
    );
  }

  const pickedUser = users.find((user) => user.id === userId);
  const selectClass = 'h-9 rounded-md border bg-background px-3 text-sm';

  return (
    <div className="space-y-6">
      <PageHeader title={t('wispMemory.title')} description={t('wispMemory.description')} />

      <OverflowTabs
        tabs={tabs.map((id) => ({ id, label: t(/* i18n-dynamic */ `wispMemory.tabs.${id}`), icon: null }))}
        activeTab={activeTab}
        onTabChange={(id) => setTab(id as TabId)}
        testIdPrefix="wisp-memory-tab-"
        ariaLabel={t('wispMemory.title')}
        mobileMode="scroll"
      />

      {/* In the page before its text, so that a screen reader reads the line. */}
      <div role="status" className={usersRefused ? undefined : 'sr-only'} data-testid="wisp-memory-tab-refused-live">
        {usersRefused && (
          <p className="text-sm text-muted-foreground" data-testid="wisp-memory-tab-refused">
            {mayReadUsers
              ? t('wispMemory.tabRefusedAllOrganizations', { tab: t('wispMemory.tabs.users') })
              : t('wispMemory.tabRefusedPermission', { tab: t('wispMemory.tabs.users'), permission: permissionLabel(USERS_READ) })}
          </p>
        )}
      </div>

      {activeTab === 'org' && (
        <select
          data-testid="wisp-memory-org-picker"
          aria-label={t('wispMemory.pickOrg')}
          value={orgId}
          onChange={(e) => {
            setPickedOrgId(e.target.value);
            list.resetPage();
          }}
          className={selectClass}
        >
          {!orgId && <option value="">{t('wispMemory.pickOrg')}</option>}
          {orgId && !organizations.some((org) => org.id === orgId) && (
            <option value={orgId}>{t('wispMemory.pickedUnavailable')}</option>
          )}
          {organizations.map((org) => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
        </select>
      )}
      {activeTab === 'users' && (
        <select
          data-testid="wisp-memory-user-picker"
          aria-label={t('wispMemory.pickUser')}
          value={userId}
          onChange={(e) => {
            setUserId(e.target.value);
            list.resetPage();
          }}
          className={selectClass}
        >
          <option value="">{t('wispMemory.pickUser')}</option>
          {userId && !pickedUser && <option value={userId}>{t('wispMemory.pickedUnavailable')}</option>}
          {users.map((user) => (
            <option key={user.id} value={user.id}>
              {userName(user)}
            </option>
          ))}
        </select>
      )}
      {activeTab === 'users' && <p className="text-sm text-muted-foreground">{t('wispMemory.ownerOnly')}</p>}
      {activeTab === 'users' && usersError && (
        <ReadFailed
          message={t('wispMemory.usersLoadFailed')}
          onRetry={() => setUsersAttempt((n) => n + 1)}
          testId="wisp-memory-users-error"
        />
      )}
      {activeTab === 'users' && pickedUser && (
        <p className="flex items-center gap-1 text-sm text-muted-foreground">
          {t('wispMemory.technician')} <UserLink id={pickedUser.id} name={userName(pickedUser)} />
        </p>
      )}

      {!listUrl ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{t('wispMemory.pickPrompt')}</p>
      ) : (
        <ReadRegion read={read} label={t('wispMemory.title')} errorTitle={t('wispMemory.loadFailed')} layout="rows" testId="wisp-memory">
          {() => (
            <>
              {cut && (
                <p data-testid="wisp-memory-truncated" className="mb-3 text-sm text-muted-foreground">
                  {t('wispMemory.truncated', { count: LIST_LIMIT })}
                </p>
              )}
              {!cut && blocks.length > 1 && (
                <ListSortSelect
                  {...list.sortSelect}
                  options={COLUMNS.map((key) => ({ key, label: columnLabel(key) }))}
                  className="md:hidden"
                />
              )}
              <div className="rounded-md border">
              <div className="overflow-x-auto">
                <table className="block min-w-full divide-y md:table" data-testid="wisp-memory-table">
                  <thead className="hidden bg-muted/40 md:table-header-group">
                    <tr className="text-left text-xs text-muted-foreground">
                      {COLUMNS.map((key) => (cut
                        ? <th key={key} className="px-4 py-3 font-medium">{columnLabel(key)}</th>
                        : <SortableTh key={key} {...list.column(key, columnLabel(key))} className="px-4 py-3" />))}
                      <th className="px-4 py-3 text-right font-medium">{t('wispMemory.columns.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="block divide-y md:table-row-group">
                    {blocks.length === 0 ? (
                      <tr className="block md:table-row">
                        <td colSpan={6} className="block md:table-cell px-4 py-12 text-center text-sm text-muted-foreground">
                          {t('wispMemory.empty')}
                        </td>
                      </tr>
                    ) : (
                      list.pageRows.map((block) => (
                        <tr
                          key={block.id}
                          data-testid={`wisp-memory-row-${block.id}`}
                          data-status={block.status}
                          className={`block py-2 md:table-row md:py-0 ${block.status === 'retracted' ? 'opacity-50' : 'transition hover:bg-muted/40'}`}
                        >
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top text-sm">
                            <div className="break-words font-medium" data-testid={`wisp-memory-subject-${block.id}`}>
                              {subjectOf(block)}
                            </div>
                            {canOpenDevices && memoryDevice(block)}
                            <button
                              type="button"
                              data-testid={`wisp-memory-toggle-${block.id}`}
                              onClick={() => setExpanded((prev) => ({ ...prev, [block.id]: !prev[block.id] }))}
                              className="mt-1 text-xs text-primary hover:underline"
                            >
                              {expanded[block.id] ? t('wispMemory.hideContent') : t('wispMemory.showContent')}
                            </button>
                            {expanded[block.id] && (
                              <MemoryContent content={block.content} testId={`wisp-memory-content-${block.id}`} />
                            )}
                          </td>
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top text-sm">{t(/* i18n-dynamic */ `wispMemory.type.${block.blockType}`)}</td>
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top text-sm">
                            <span
                              data-testid={`wisp-memory-status-${block.id}`}
                              className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_PILL[block.status]}`}
                            >
                              {t(/* i18n-dynamic */ `wispMemory.statusValue.${block.status}`)}
                            </span>
                            {block.expired && (
                              <span
                                data-testid={`wisp-memory-expired-${block.id}`}
                                className="ml-1 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                              >
                                {t('wispMemory.expired')}
                              </span>
                            )}
                          </td>
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top text-sm text-muted-foreground">
                            <span className="md:hidden">{t('wispMemory.columns.confidence')}: </span>
                            {t(/* i18n-dynamic */ `wispMemory.confidenceValue.${block.confidence}`)}
                          </td>
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top text-sm text-muted-foreground">
                            <span className="md:hidden">{t('wispMemory.columns.updated')}: </span>
                            {formatDateTime(block.updatedAt)}
                          </td>
                          <td className="block px-4 py-1 md:table-cell md:py-3 align-top md:text-right">
                            <div className="flex flex-wrap gap-2 md:justify-end">
                              {block.sourceSessionId && (block.ownerKind !== 'user' || block.ownerUserId === viewerId) && (
                                <button
                                  type="button"
                                  data-testid="wisp-memory-from-conversation"
                                  onClick={() => void openConversation(block.sourceSessionId as string)}
                                  className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted"
                                >
                                  {t('wispMemory.fromConversation')}
                                </button>
                              )}
                              {block.status === 'unconfirmed' && mayChange(block) && (
                                <button
                                  type="button"
                                  data-testid={`wisp-memory-confirm-${block.id}`}
                                  disabled={busyId === block.id || read.loading}
                                  onClick={() => void mutate(block, 'confirm')}
                                  className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                                >
                                  {t('wispMemory.confirm')}
                                </button>
                              )}
                              {block.status !== 'retracted' && mayChange(block) && (
                                <button
                                  type="button"
                                  data-testid={`wisp-memory-retract-${block.id}`}
                                  disabled={busyId === block.id || read.loading}
                                  onClick={() => setRetracting(block)}
                                  className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                                >
                                  {t('wispMemory.retract')}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {list.pager && <ListPager {...list.pager} />}
              </div>
            </>
          )}
        </ReadRegion>
      )}
      <ConfirmDialog
        open={retracting !== null}
        onClose={() => setRetracting(null)}
        onConfirm={() => retracting && void mutate(retracting, 'retract')}
        title={t('wispMemory.retractConfirm.title')}
        message={retracting ? t('wispMemory.retractConfirm.message', { subject: subjectOf(retracting) }) : ''}
        confirmLabel={t('wispMemory.retract')}
        isLoading={retracting !== null && busyId === retracting.id}
        dialogTestId="wisp-memory-retract-dialog"
        confirmTestId="wisp-memory-retract-confirm"
      />
    </div>
  );
}

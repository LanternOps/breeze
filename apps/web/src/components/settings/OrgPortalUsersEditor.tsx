import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { InviteMailChip, type InviteMail } from './InviteMailChip';
import { runAction, ActionError } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { showToast } from '../shared/Toast';
import { isValidEmail } from '@/lib/email';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Drawer } from '../shared/Drawer';
import { EmptyState } from '../shared/EmptyState';
import { MailAddress } from '../shared/MailAddress';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import { STATUS_CHIP } from './statusChip';
import { useDiscardGuard } from './useDiscardGuard';
import { useReportDirty } from './useReportDirty';
import { PortalAccessRequestsList } from './portalAccess/PortalAccessRequestsList';
import {
  AccountDisabledBy,
  DisabledIdentityBadge,
  QuestionError,
  RemoveIdentityDialog,
  RestoreIdentityDialog,
  type IdentityTarget,
  type RestoreChoice,
} from './portalAccess/PortalUserIdentityControls';
import type { PortalAccountDisabledBy, PortalUserIdentityState } from './portalAccess/types';

type PortalUser = {
  id: string; email: string; name: string | null; status: string;
  effectiveStatus: 'active' | 'disabled' | 'pending_setup';
  /** An open invitation only: whether its mail went out. */
  inviteMail?: InviteMail;
  receiveNotifications?: boolean;
  lastLoginAt: string | null; invitedAt: string | null;
  browserAccess?: 'granted' | 'none';
  identityProviders?: Array<'entra' | 'google'>;
  // W8 (#11385): who disabled the account, and each sign-in method's directory state.
  disabledBy?: PortalAccountDisabledBy | null;
  identities?: PortalUserIdentityState[];
};

/** Providers with a usable sign-in method; a disabled one gets its own badge instead. */
function enabledProviders(u: PortalUser): Array<'entra' | 'google'> {
  if (!u.identities) return u.identityProviders ?? [];
  return u.identities.filter((i) => i.disabledAt === null).map((i) => i.provider);
}

const PROVIDER_BADGE_KEYS: Record<'entra' | 'google', string> = {
  entra: 'orgPortalUsersEditor.badges.microsoft',
  google: 'orgPortalUsersEditor.badges.google',
};

const STATUS_BADGE_CLASS: Record<PortalUser['effectiveStatus'], string> = {
  active: STATUS_CHIP.success,
  disabled: STATUS_CHIP.neutral,
  pending_setup: STATUS_CHIP.warning,
};
const STATUS_LABEL_KEYS: Record<PortalUser['effectiveStatus'], string> = {
  active: 'orgPortalUsersEditor.status.active',
  disabled: 'orgPortalUsersEditor.status.disabled',
  pending_setup: 'orgPortalUsersEditor.status.pending_setup',
};

const COLUMNS = ['email', 'name', 'status', 'lastLogin'];
const portalUserId = (u: PortalUser) => u.id;
const portalUserEmail = (u: PortalUser) => u.email;

function matchesPortalUser(u: PortalUser, { search }: ListQueryState): boolean {
  const wanted = search.trim().toLowerCase();
  return u.email.toLowerCase().includes(wanted) || (u.name ?? '').toLowerCase().includes(wanted);
}

/** What a row shows of an account once the server has changed it. One without a way to sign in is invited again. */
function accountState(status: unknown): Partial<PortalUser> {
  // Who disabled it and the mail of an invitation belong to the former state.
  if (status === 'disabled') return { status, effectiveStatus: 'disabled', inviteMail: null };
  if (status === 'invited') return { status, effectiveStatus: 'pending_setup', disabledBy: null };
  return status === 'active' ? { status, effectiveStatus: 'active', disabledBy: null, inviteMail: null } : {};
}

const base = (orgId: string) => `/orgs/organizations/${orgId}/portal-users`;

/** Nothing of one organization, not even an open question, stays for the next. */
export default function OrgPortalUsersEditor(props: PortalUsersProps) {
  return <PortalUsersOfOrg key={props.orgId} {...props} />;
}

type PortalUsersProps = {
  orgId: string;
  /** Hears when an invitation holds typed text, so that the page asks before its tab is left. */
  onDirty?: (dirty?: boolean) => void;
};

function PortalUsersOfOrg({ orgId, onDirty }: PortalUsersProps) {
  const { t } = useTranslation('settings');
  // What every change here asks for; the list itself asks for read only.
  const canWrite = usePermissions().can('organizations', 'write');
  const [users, setUsers] = useState<PortalUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // A change went through and the reading after it did not: the other rows may be old.
  const [stale, setStale] = useState(false);
  const canAct = canWrite && !stale;
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [invitingPending, setInvitingPending] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<PortalUser | null>(null);
  const [pendingDisable, setPendingDisable] = useState<PortalUser | null>(null);
  // Of the one question that is open.
  const [questionError, setQuestionError] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<IdentityTarget | null>(null);
  const [removeIdentityTarget, setRemoveIdentityTarget] = useState<IdentityTarget | null>(null);

  const emailRef = useRef<HTMLInputElement>(null);
  const [emailRefused, setEmailRefused] = useState(false);
  const closeInvite = () => { setInviteOpen(false); setEmail(''); setName(''); setMessage(''); setEmailRefused(false); };
  const inviteTyped = inviteOpen && [email, name, message].some((text) => text.trim() !== '');
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: inviteTyped, busy: inviting, onClose: closeInvite,
    // The settings page knows the same text and asks for another tab itself.
    closesOnHash: onDirty ? false : undefined,
  });
  useReportDirty(inviteTyped, onDirty);

  const pendingCount = users.filter((u) => u.effectiveStatus === 'pending_setup').length;
  const offersPending = canAct && pendingCount > 0;
  const inviteRef = useRef<HTMLButtonElement>(null);
  const invitePressed = useRef(false);
  const [readingInvited, setReadingInvited] = useState(false);
  const invitedReads = useRef(0);
  // "Invite pending" can go once it was pressed; the button beside it takes its focus.
  useLayoutEffect(() => {
    if (!offersPending && invitePressed.current && document.activeElement === document.body) inviteRef.current?.focus();
  }, [offersPending]);
  // After the one above: both can come with the same answer.
  useEffect(() => { if (!invitingPending && !readingInvited) invitePressed.current = false; }, [invitingPending, readingInvited]);

  // `silent` reloads (after a change) keep the section mounted, so that the
  // request list with its ticks and the page on screen stay. A failed silent reload
  // keeps the users already shown, says that they are old and offers nothing on them.
  const seq = useRef(0);
  const load = useCallback(async (silent = false) => {
    const mine = (seq.current += 1);
    if (!silent) {
      setLoading(true);
      setLoadError(false);
    }
    try {
      const res = await fetchWithAuth(base(orgId));
      if (mine !== seq.current) return;
      if (res.status === 401) { void navigateTo('/login', { replace: true }); return; }
      if (!res.ok) throw new Error(`portal users load failed: ${res.status}`);
      const body = await res.json();
      // An older answer never replaces a newer one.
      if (mine !== seq.current) return;
      setUsers(body.data ?? []);
      setLoadError(false);
      setStale(false);
    } catch (err) {
      if (mine !== seq.current) return;
      console.warn('[OrgPortalUsersEditor] load failed', err);
      if (silent) setStale(true);
      else setLoadError(true);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [orgId, t]);

  useEffect(() => {
    void load();
    return () => { seq.current += 1; };
  }, [load]);

  const invite = async () => {
    if (inviting) return;
    // The server checks it again.
    if (!isValidEmail(email)) {
      setEmailRefused(true);
      emailRef.current?.focus();
      return;
    }
    setInviting(true);
    try {
      const result = await runAction<{ data: { contactLink?: string }; emailSent: boolean }>({
        request: () => fetchWithAuth(`${base(orgId)}/invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, name: name || undefined, message: message || undefined })
        }),
        errorFallback: t('orgPortalUsersEditor.errors.sendInvite'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      closeInvite();
      // `emailSent: false` (e.g. Redis down, no email provider configured) means
      // the portal user row exists but nothing was ever delivered — a plain
      // success toast here told the tech "Invite sent" for an invite that never
      // left the building (sweep 2026-09-08 G5-4). Checked first: a customer who
      // never got an email cannot act on a contact-linking nuance either.
      //
      // 'ambiguous' means the org has several contacts sharing this email, so
      // the invite was created with no contact link — the new login will not
      // see tickets that person emailed in until a contact is linked by hand.
      // A plain success toast here would hide that silently, so this one gets
      // a warning instead of (not in addition to) the generic success toast.
      if (result.emailSent === false) {
        showToast({ message: t('orgPortalUsersEditor.toasts.inviteEmailFailed'), type: 'warning' });
      } else if (result.data?.contactLink === 'ambiguous') {
        showToast({ message: t('orgPortalUsersEditor.toasts.inviteSentAmbiguousContact'), type: 'warning' });
      } else {
        showToast({ message: t('orgPortalUsersEditor.toasts.inviteSent'), type: 'success' });
      }
      void load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setInviting(false);
    }
  };

  /** Unlocks only its own row: another row's request can still be running. */
  const release = (userId: string) => setBusyId((current) => (current === userId ? null : current));

  /** The row shows what the server saved, before the list is read again. */
  const showSaved = (userId: string, saved: (u: PortalUser) => Partial<PortalUser>) =>
    setUsers((shown) => shown.map((u) => (u.id === userId ? { ...u, ...saved(u) } : u)));

  const mutate = async (userId: string, path: string, method: string, body?: unknown, successMessage?: string) => {
    setBusyId(userId);
    try {
      const result = await runAction<{ data?: { status?: string; browserAccess?: PortalUser['browserAccess'] } } | null>({
        request: () => fetchWithAuth(`${base(orgId)}${path}`, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined
        }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        successMessage,
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      const { status, browserAccess } = result?.data ?? {};
      showSaved(userId, () => ({ ...accountState(status), ...(browserAccess ? { browserAccess } : {}) }));
      void load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      release(userId);
    }
  };

  // A question stays open on a failure and shows the reason, so no toast repeats it.
  const answerQuestion = async (
    userId: string,
    path: string,
    { method, body, successMessage, close, show }: {
      method: string; body?: unknown; successMessage: string; close: () => void;
      /** Puts what was saved into the list. */
      show: (answer: { status?: string; accountStatus?: string }) => void;
    },
  ) => {
    setBusyId(userId);
    setQuestionError(null);
    try {
      const result = await runAction<{ data?: { status?: string; accountStatus?: string } } | null>({
        request: () => fetchWithAuth(`${base(orgId)}${path}`, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined
        }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        suppressErrorToast: () => true,
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      // The question goes, the row shows what was saved, then the message; the list is read behind them.
      close();
      show(result?.data ?? {});
      showToast({ message: successMessage, type: 'success' });
      void load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      if (err.status !== 401) setQuestionError(err.message);
    } finally {
      release(userId);
    }
  };

  // A question about a row that turned out to be old closes, unless its answer is on the way.
  useEffect(() => {
    if (!stale) return;
    const keepBusy = <T,>(idOf: (target: T) => string) => (target: T | null) => (target && idOf(target) === busyId ? target : null);
    setPendingDisable(keepBusy((u) => u.id));
    setPendingRemove(keepBusy((u) => u.id));
    setRestoreTarget(keepBusy((target) => target.user.id));
    setRemoveIdentityTarget(keepBusy((target) => target.user.id));
    // Only at the moment the list turns old: a question that fails later keeps its reason.
  }, [stale]);

  /** Opens a question without the reason of an earlier one. */
  const ask = <T,>(open: (target: T) => void, target: T) => { setQuestionError(null); open(target); };

  const disable = (target: PortalUser) => answerQuestion(target.id, `/${target.id}`, {
    method: 'PATCH',
    body: { status: 'disabled' },
    successMessage: t('orgPortalUsersEditor.toasts.disabled'),
    close: () => setPendingDisable(null),
    show: () => showSaved(target.id, () => ({ ...accountState('disabled'), disabledBy: 'msp' })),
  });

  const remove = (target: PortalUser) => answerQuestion(target.id, `/${target.id}`, {
    method: 'DELETE',
    successMessage: t('orgPortalUsersEditor.toasts.removed'),
    close: () => setPendingRemove(null),
    show: () => setUsers((shown) => shown.filter((u) => u.id !== target.id)),
  });

  // The invitation answers say what was sent: an account can be invited without
  // any e-mail having left (no mail provider, a refused address).
  const resendInvite = async (userId: string) => {
    setBusyId(userId);
    try {
      const result = await runAction<{ emailSent?: boolean }>({
        request: () => fetchWithAuth(`${base(orgId)}/${userId}/resend-invite`, { method: 'POST' }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      if (result?.emailSent === true) showToast({ message: t('orgPortalUsersEditor.toasts.inviteResent'), type: 'success' });
      else showToast({ message: t('orgPortalUsersEditor.toasts.resendEmailFailed'), type: 'warning' });
      void load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      release(userId);
    }
  };

  const invitePending = async () => {
    if (invitingPending) return;
    invitePressed.current = true;
    setInvitingPending(true);
    try {
      const result = await runAction<{ data?: Array<{ emailSent: boolean; skipped?: string }> }>({
        request: () => fetchWithAuth(`${base(orgId)}/bulk-invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      const rows = result?.data ?? [];
      const sent = rows.filter((row) => row.emailSent).length;
      const skipped = rows.filter((row) => row.skipped).length;
      const failed = rows.length - sent - skipped;
      if (rows.length > 0 && sent === rows.length) {
        showToast({ message: t('orgPortalUsersEditor.toasts.pendingInvited', { count: sent }), type: 'success' });
      } else {
        showToast({ message: t('orgPortalUsersEditor.toasts.pendingInvitedPartly', { sent, failed, skipped }), type: 'warning' });
      }
      const read = ++invitedReads.current;
      setReadingInvited(true);
      void load(true).finally(() => { if (read === invitedReads.current) setReadingInvited(false); });
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setInvitingPending(false);
    }
  };

  const source = useMemo<ListSource<PortalUser, never>>(
    () => ({ kind: 'static', whole: true, rows: users, matches: matchesPortalUser }),
    [users],
  );
  const columns: ListColumn<PortalUser>[] = [
    {
      id: 'email',
      label: t('orgPortalUsersEditor.columns.email'),
      locked: true,
      card: 'title',
      sortKey: 'email',
      exportValue: portalUserEmail,
      cell: (u) => <span className="wrap-anywhere"><MailAddress email={u.email} /></span>,
    },
    { id: 'name', label: t('common:labels.name'), card: 'subtitle', sortKey: 'name', exportValue: (u) => u.name, cell: (u) => u.name ?? '—' },
    {
      id: 'status',
      label: t('common:labels.status'),
      sortKey: 'status',
      exportValue: (u) => t(/* i18n-dynamic */ STATUS_LABEL_KEYS[u.effectiveStatus]),
      cell: (u) => (
        <div>
          <span
            data-testid={`portal-user-status-${u.id}`}
            className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${STATUS_BADGE_CLASS[u.effectiveStatus]}`}
          >
            {t(/* i18n-dynamic */ STATUS_LABEL_KEYS[u.effectiveStatus])}
          </span>
          <InviteMailChip state={u.inviteMail} testId={`portal-user-invite-mail-${u.id}`} className="ml-1" />
          {u.effectiveStatus === 'disabled' && u.disabledBy && (
            <AccountDisabledBy userId={u.id} disabledBy={u.disabledBy} />
          )}
          {enabledProviders(u).map((provider) => (
            <span
              key={provider}
              data-testid={`portal-user-badge-${provider}-${u.id}`}
              className="ml-1 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
            >
              {t(/* i18n-dynamic */ PROVIDER_BADGE_KEYS[provider])}
            </span>
          ))}
          {(u.identities ?? []).filter((i) => i.disabledAt !== null).map((identity) => (
            <DisabledIdentityBadge
              key={identity.id}
              identity={identity}
              busy={busyId === u.id}
              onRestore={canAct ? () => ask(setRestoreTarget, { user: u, identity }) : undefined}
              onRemove={canAct ? () => ask(setRemoveIdentityTarget, { user: u, identity }) : undefined}
            />
          ))}
          {u.browserAccess === 'none' && (
            <span
              data-testid={`portal-user-badge-no-browser-${u.id}`}
              className="ml-1 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
            >
              {t('orgPortalUsersEditor.badges.noBrowserAccess')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'lastLogin',
      label: t('orgPortalUsersEditor.columns.lastLogin'),
      sortKey: 'lastLogin',
      exportValue: (u) => (u.lastLoginAt ? Date.parse(u.lastLoginAt) : null),
      cell: (u) => <span className="whitespace-nowrap">{u.lastLoginAt ? formatDate(u.lastLoginAt) : '—'}</span>,
    },
  ];

  const action = (
    id: string,
    label: string,
    act: (u: PortalUser) => void,
    more?: Pick<ObjectAction<PortalUser, never>, 'visibleFor' | 'primary' | 'confirm'>,
  ): ObjectAction<PortalUser, never> => ({
    id,
    label,
    surfaces: ['row'],
    // One request for a row at a time.
    appliesTo: (u) => (busyId === u.id ? { reason: t('common:states.processing') } : true),
    run: async (targets) => {
      const target = targets.mode === 'ids' ? users.find((u) => u.id === targets.ids[0]) : undefined;
      if (target) act(target);
    },
    ...more,
  });
  const actions: ObjectAction<PortalUser, never>[] = !canAct ? [] : [
    // W4 (#11381): an add-in account gets browser access without
    // losing its add-in session (the API does not bump its epoch).
    action('grant-browser', t('orgPortalUsersEditor.actions.grantBrowserAccess'),
      (u) => void mutate(u.id, `/${u.id}/browser-access`, 'POST', undefined, t('orgPortalUsersEditor.toasts.browserAccessGranted')),
      { primary: true, visibleFor: (u) => u.browserAccess === 'none' && u.effectiveStatus === 'active' }),
    action('resend', t('orgPortalUsersEditor.actions.resend'), (u) => void resendInvite(u.id),
      { primary: true, visibleFor: (u) => u.effectiveStatus === 'pending_setup' }),
    action('enable', t('orgPortalUsersEditor.actions.reactivate'),
      (u) => void mutate(u.id, `/${u.id}`, 'PATCH', { status: 'active' }, t('orgPortalUsersEditor.toasts.reactivated')),
      { primary: true, visibleFor: (u) => u.effectiveStatus === 'disabled' }),
    action('disable', t('common:actions.disable'), (u) => ask(setPendingDisable, u), { visibleFor: (u) => u.effectiveStatus !== 'disabled' }),
    action('delete', t('common:actions.remove'), (u) => ask(setPendingRemove, u), { confirm: 'destructive' }),
  ];

  const restoreIdentity = ({ user, identity }: IdentityTarget, choice: RestoreChoice) =>
    answerQuestion(user.id, `/${user.id}/identities/${identity.id}/restore`, {
      method: 'POST',
      body: choice,
      successMessage: t('portalDirectory.toasts.restored'),
      close: () => setRestoreTarget(null),
      show: ({ accountStatus }) => showSaved(user.id, (u) => ({
        ...accountState(accountStatus),
        identities: u.identities?.map((shown) => (shown.id === identity.id
          ? { ...shown, disabledAt: null, disabledBlockers: [], disabledReason: null }
          : shown)),
      })),
    });

  const removeIdentity = ({ user, identity }: IdentityTarget) =>
    answerQuestion(user.id, `/${user.id}/identities/${identity.id}`, {
      method: 'DELETE',
      successMessage: t('portalDirectory.toasts.removed'),
      close: () => setRemoveIdentityTarget(null),
      show: () => showSaved(user.id, (u) => ({ identities: u.identities?.filter(({ id }) => id !== identity.id) })),
    });

  if (loading) {
    return <LoadingState layout="rows" columns={COLUMNS.length} testId="portal-users-loading" />;
  }

  if (loadError) {
    return <ErrorState title={t('orgPortalUsersEditor.errors.load')} onRetry={() => void load()} testId="portal-users-load-error" />;
  }

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4 shadow-xs sm:p-6" data-testid="portal-users-editor">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('orgPortalUsersEditor.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('orgPortalUsersEditor.description')}</p>
        </div>
        {canWrite && <div className="flex flex-wrap gap-2">
          {offersPending && (
            <button
              type="button"
              data-testid="portal-users-bulk-invite"
              aria-disabled={invitingPending || undefined}
              onClick={() => void invitePending()}
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('orgPortalUsersEditor.invitePending', { count: pendingCount })}
            </button>
          )}
          <button
            ref={inviteRef}
            type="button"
            data-testid="portal-users-invite-open"
            onClick={() => setInviteOpen(true)}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('orgPortalUsersEditor.inviteUser')}
          </button>
        </div>}
      </div>

      <PortalAccessRequestsList orgId={orgId} onChanged={() => void load(true)} />

      {stale && (
        <p role="alert" data-testid="portal-users-refresh-error" className="text-sm text-destructive">
          {t('orgPortalUsersEditor.refreshFailed')}{' '}
          <button type="button" onClick={() => void load(true)} className="underline hover:text-foreground">
            {t('common:actions.retry')}
          </button>
        </p>
      )}

      <ObjectList<PortalUser, never>
        listId="organization.portal-users"
        hashPrefix="portal-users"
        label={t('orgPortalUsersEditor.title')}
        object={t('orgPortalUsersEditor.object')}
        columns={columns}
        defaultColumns={COLUMNS}
        source={source}
        getRowId={portalUserId}
        getRowLabel={portalUserEmail}
        rowSelection={false}
        actions={actions}
        toolbar={(api) => (
          <SearchBox
            value={api.search}
            onChange={api.setSearch}
            scope={t('orgPortalUsersEditor.searchPlaceholder')}
            wait={false}
            testId="portal-users-search"
            framed
            className="sm:w-80"
          />
        )}
        states={{ empty: <EmptyState title={t('orgPortalUsersEditor.empty')} testId="portal-users-empty" /> }}
        testId="portal-users"
      />

      <Drawer
        open={inviteOpen}
        onClose={requestClose}
        closeDisabled={inviting}
        title={t('orgPortalUsersEditor.inviteUser')}
        dataTestId="portal-users-invite-modal"
      >
        <form
          noValidate
          onSubmit={(e) => { e.preventDefault(); void invite(); }}
          className="flex-1 space-y-4 overflow-y-auto px-5 py-4"
        >
          <div>
            <label className="text-sm font-medium" htmlFor="portal-users-invite-email">{t('orgPortalUsersEditor.columns.email')}</label>
            <input
              ref={emailRef}
              id="portal-users-invite-email"
              data-testid="portal-users-invite-email"
              type="email"
              placeholder={t('orgPortalUsersEditor.placeholders.email')}
              value={email}
              readOnly={inviting}
              onChange={(e) => { setEmail(e.target.value); setEmailRefused(false); }}
              aria-invalid={emailRefused || undefined}
              aria-describedby={emailRefused ? 'portal-users-invite-email-error' : undefined}
              className={`mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm ${emailRefused ? 'border-destructive' : ''}`}
            />
            {emailRefused && (
              <p id="portal-users-invite-email-error" role="alert" className="mt-1 text-xs text-destructive" data-testid="portal-users-invite-email-error">
                {t('orgPortalUsersEditor.errors.invalidEmail')}
              </p>
            )}
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="portal-users-invite-name">{t('orgPortalUsersEditor.fields.nameOptional')}</label>
            <input
              id="portal-users-invite-name"
              data-testid="portal-users-invite-name"
              placeholder={t('common:labels.name')}
              value={name}
              readOnly={inviting}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="portal-users-invite-message">{t('orgPortalUsersEditor.fields.messageOptional')}</label>
            <textarea
              id="portal-users-invite-message"
              data-testid="portal-users-invite-message"
              rows={3}
              placeholder={t('orgPortalUsersEditor.placeholders.message')}
              value={message}
              readOnly={inviting}
              onChange={(e) => setMessage(e.target.value)}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="portal-users-invite-cancel"
              aria-disabled={inviting || undefined}
              onClick={requestClose}
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="submit"
              data-testid="portal-users-invite-submit"
              aria-disabled={inviting || undefined}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t('orgPortalUsersEditor.actions.sendInvite')}
            </button>
          </div>
        </form>
      </Drawer>
      {discardDialog}

      <ConfirmDialog
        open={pendingDisable !== null}
        onClose={() => { if (busyId !== pendingDisable?.id) setPendingDisable(null); }}
        onConfirm={() => { if (pendingDisable) void disable(pendingDisable); }}
        title={t('orgPortalUsersEditor.disableDialog.title')}
        message={pendingDisable
          ? t('orgPortalUsersEditor.disableDialog.message', {
            person: pendingDisable.name ? `${pendingDisable.name} (${pendingDisable.email})` : pendingDisable.email,
          })
          : ''}
        confirmLabel={t('common:actions.disable')}
        variant="warning"
        isLoading={busyId !== null && busyId === pendingDisable?.id}
        confirmTestId="portal-user-disable-confirm"
        dialogTestId="portal-user-disable-dialog"
      >
        {questionError === null ? null : <QuestionError message={questionError} />}
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingRemove !== null}
        onClose={() => { if (busyId !== pendingRemove?.id) setPendingRemove(null); }}
        onConfirm={() => { if (pendingRemove) void remove(pendingRemove); }}
        title={t('orgPortalUsersEditor.removeDialog.title')}
        message={pendingRemove
          ? t('orgPortalUsersEditor.removeDialog.message', { email: pendingRemove.email })
          : ''}
        confirmLabel={t('common:actions.remove')}
        variant="destructive"
        isLoading={busyId !== null && busyId === pendingRemove?.id}
        confirmTestId="portal-user-delete-confirm"
      >
        {questionError === null ? null : <QuestionError message={questionError} />}
      </ConfirmDialog>

      <RestoreIdentityDialog
        target={restoreTarget}
        busy={busyId !== null && busyId === restoreTarget?.user.id}
        error={questionError}
        onCancel={() => setRestoreTarget(null)}
        onConfirm={(choice) => { if (restoreTarget) void restoreIdentity(restoreTarget, choice); }}
      />
      <RemoveIdentityDialog
        target={removeIdentityTarget}
        busy={busyId !== null && busyId === removeIdentityTarget?.user.id}
        error={questionError}
        onCancel={() => setRemoveIdentityTarget(null)}
        onConfirm={() => { if (removeIdentityTarget) void removeIdentity(removeIdentityTarget); }}
      />
    </section>
  );
}

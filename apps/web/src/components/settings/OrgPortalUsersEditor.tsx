import { useCallback, useEffect, useRef, useState } from 'react';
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
import { ListPager } from '../shared/list/ListPager';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from './useSortedPages';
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
  active: 'bg-emerald-500/10 text-emerald-600',
  disabled: 'bg-muted text-muted-foreground',
  pending_setup: 'bg-amber-500/10 text-amber-600'
};
const STATUS_LABEL_KEYS: Record<PortalUser['effectiveStatus'], string> = {
  active: 'orgPortalUsersEditor.status.active',
  disabled: 'orgPortalUsersEditor.status.disabled',
  pending_setup: 'orgPortalUsersEditor.status.pending_setup',
};

const base = (orgId: string) => `/orgs/organizations/${orgId}/portal-users`;

/** Nothing of one organization, not even an open question, stays for the next. */
export default function OrgPortalUsersEditor({ orgId }: { orgId: string }) {
  return <PortalUsersOfOrg key={orgId} orgId={orgId} />;
}

function PortalUsersOfOrg({ orgId }: { orgId: string }) {
  const { t } = useTranslation('settings');
  // What every change here asks for; the list itself asks for read only.
  const canWrite = usePermissions().can('organizations', 'write');
  const [users, setUsers] = useState<PortalUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // A change went through and the reading after it did not: the rows are from before it.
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

  // Client-side email-format guard for the invite form (server still validates).
  const emailValid = isValidEmail(email);
  const showEmailError = email.trim() !== '' && !emailValid;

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
    if (!emailValid || inviting) return;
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
      setInviteOpen(false); setEmail(''); setName(''); setMessage('');
      void load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setInviting(false);
    }
  };

  /** Unlocks only its own row: another row's request can still be running. */
  const release = (userId: string) => setBusyId((current) => (current === userId ? null : current));

  const mutate = async (userId: string, path: string, method: string, body?: unknown, successMessage?: string) => {
    setBusyId(userId);
    try {
      await runAction({
        request: () => fetchWithAuth(`${base(orgId)}${path}`, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined
        }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        successMessage,
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      await load(true);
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
    { method, body, successMessage, close }: { method: string; body?: unknown; successMessage: string; close: () => void },
  ) => {
    setBusyId(userId);
    setQuestionError(null);
    try {
      await runAction({
        request: () => fetchWithAuth(`${base(orgId)}${path}`, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined
        }),
        errorFallback: t('orgPortalUsersEditor.errors.action'),
        successMessage,
        suppressErrorToast: () => true,
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      close();
      await load(true);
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
  });

  const remove = (target: PortalUser) => answerQuestion(target.id, `/${target.id}`, {
    method: 'DELETE',
    successMessage: t('orgPortalUsersEditor.toasts.removed'),
    close: () => setPendingRemove(null),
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
      await load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      release(userId);
    }
  };

  const invitePending = async () => {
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
      await load(true);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setInvitingPending(false);
    }
  };

  const list = useSortedPages({
    rows: users,
    testId: 'portal-users',
    // The address of Organization settings names the open tab and nothing else.
    inAddress: false,
    valueOf: {
      email: (u) => u.email,
      name: (u) => u.name,
      status: (u) => t(/* i18n-dynamic */ STATUS_LABEL_KEYS[u.effectiveStatus]),
      lastLogin: (u) => (u.lastLoginAt ? Date.parse(u.lastLoginAt) : null),
    },
  });

  const pendingCount = users.filter((u) => u.effectiveStatus === 'pending_setup').length;

  const restoreIdentity = ({ user, identity }: IdentityTarget, choice: RestoreChoice) =>
    answerQuestion(user.id, `/${user.id}/identities/${identity.id}/restore`, {
      method: 'POST',
      body: choice,
      successMessage: t('portalDirectory.toasts.restored'),
      close: () => setRestoreTarget(null),
    });

  const removeIdentity = ({ user, identity }: IdentityTarget) =>
    answerQuestion(user.id, `/${user.id}/identities/${identity.id}`, {
      method: 'DELETE',
      successMessage: t('portalDirectory.toasts.removed'),
      close: () => setRemoveIdentityTarget(null),
    });

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('orgPortalUsersEditor.loading')}</p>;
  }

  if (loadError) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="portal-users-load-error">
        {t('orgPortalUsersEditor.errors.load')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <section className="rounded-lg border bg-card p-6 shadow-xs space-y-4" data-testid="portal-users-editor">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('orgPortalUsersEditor.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('orgPortalUsersEditor.description')}</p>
        </div>
        {canWrite && <div className="flex flex-wrap gap-2">
          {canAct && pendingCount > 0 && (
            <button
              type="button"
              data-testid="portal-users-bulk-invite"
              disabled={invitingPending}
              onClick={() => void invitePending()}
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
            >
              {t('orgPortalUsersEditor.invitePending', { count: pendingCount })}
            </button>
          )}
          <button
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

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <SortableTh {...list.column('email', t('orgPortalUsersEditor.columns.email'))} className="py-2 pr-4" />
              <SortableTh {...list.column('name', t('common:labels.name'))} className="py-2 pr-4" />
              <SortableTh {...list.column('status', t('common:labels.status'))} className="py-2 pr-4" />
              <SortableTh {...list.column('lastLogin', t('orgPortalUsersEditor.columns.lastLogin'))} className="py-2 pr-4" />
              {canAct && <th className="sticky right-0 bg-card py-2 font-medium"><span className="sr-only">{t('common:labels.actions')}</span></th>}
            </tr>
          </thead>
          <tbody>
            {list.pageRows.map((u) => (
              <tr key={u.id} data-testid={`portal-user-row-${u.id}`} className="border-b last:border-0">
                <td className="py-2 pr-4">{u.email}</td>
                <td className="py-2 pr-4">{u.name ?? '—'}</td>
                <td className="py-2 pr-4">
                  <span
                    data-testid={`portal-user-status-${u.id}`}
                    className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[u.effectiveStatus]}`}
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
                </td>
                <td className="whitespace-nowrap py-2 pr-4">{u.lastLoginAt ? formatDate(u.lastLoginAt) : '—'}</td>
                {canAct && <td className="sticky right-0 bg-card py-2 pl-2">
                  <div className="flex flex-col items-end justify-end gap-2 sm:flex-row">
                    {/* W4 (#11381): an add-in account gets browser access without
                        losing its add-in session (the API does not bump its epoch). */}
                    {u.browserAccess === 'none' && u.effectiveStatus === 'active' && (
                      <button
                        type="button"
                        data-testid={`portal-user-grant-browser-${u.id}`}
                        disabled={busyId === u.id}
                        onClick={() => void mutate(u.id, `/${u.id}/browser-access`, 'POST', undefined, t('orgPortalUsersEditor.toasts.browserAccessGranted'))}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
                      >
                        {t('orgPortalUsersEditor.actions.grantBrowserAccess')}
                      </button>
                    )}
                    {u.effectiveStatus === 'pending_setup' && (
                      <button
                        type="button"
                        data-testid={`portal-user-resend-${u.id}`}
                        disabled={busyId === u.id}
                        onClick={() => void resendInvite(u.id)}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
                      >
                        {t('orgPortalUsersEditor.actions.resend')}
                      </button>
                    )}
                    {u.effectiveStatus === 'disabled' ? (
                      <button
                        type="button"
                        data-testid={`portal-user-enable-${u.id}`}
                        disabled={busyId === u.id}
                        onClick={() => void mutate(u.id, `/${u.id}`, 'PATCH', { status: 'active' }, t('orgPortalUsersEditor.toasts.reactivated'))}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
                      >
                        {t('orgPortalUsersEditor.actions.reactivate')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid={`portal-user-disable-${u.id}`}
                        disabled={busyId === u.id}
                        onClick={() => ask(setPendingDisable, u)}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50"
                      >
                        {t('common:actions.disable')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid={`portal-user-delete-${u.id}`}
                      disabled={busyId === u.id}
                      onClick={() => ask(setPendingRemove, u)}
                      className="rounded-md border px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-500/10 disabled:opacity-50"
                    >
                      {t('common:actions.remove')}
                    </button>
                  </div>
                </td>}
              </tr>
            ))}
            {users.length === 0 && (
              <tr>
                <td colSpan={canAct ? 5 : 4} className="py-4 text-center text-muted-foreground">
                  {t('orgPortalUsersEditor.empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}

      {inviteOpen && (
        <fieldset disabled={inviting} data-testid="portal-users-invite-modal" className="min-w-0 space-y-3 rounded-md border bg-muted/30 p-4">
          <div>
            <label className="text-sm font-medium" htmlFor="portal-users-invite-email">{t('orgPortalUsersEditor.columns.email')}</label>
            <input
              id="portal-users-invite-email"
              data-testid="portal-users-invite-email"
              type="email"
              placeholder={t('orgPortalUsersEditor.placeholders.email')}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={showEmailError}
              className={`mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm ${showEmailError ? 'border-destructive' : ''}`}
            />
            {showEmailError && (
              <p className="mt-1 text-xs text-destructive" data-testid="portal-users-invite-email-error">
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
              onChange={(e) => setMessage(e.target.value)}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setInviteOpen(false)}
              className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              data-testid="portal-users-invite-submit"
              disabled={!emailValid}
              onClick={() => void invite()}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {t('orgPortalUsersEditor.actions.sendInvite')}
            </button>
          </div>
        </fieldset>
      )}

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

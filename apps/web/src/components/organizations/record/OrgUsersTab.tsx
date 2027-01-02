import { useCallback, useMemo, useState } from 'react';
import { assertRead } from '@/lib/outcomeCheck';
import { UserCog } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { showInviteDelivery, type InviteDelivery } from '@/components/settings/inviteDelivery';
import MoveUserToOrgDialog from '@/components/settings/MoveUserToOrgDialog';
import { useCanMoveToOrg } from '@/components/settings/moveToOrg';
import UserInviteForm, { type InviteFormValues, type RoleOption } from '@/components/settings/UserInviteForm';
import UserList, { type User } from '@/components/settings/UserList';
import { sameIds, useLostInvite } from '@/components/settings/useLostInvite';
import { toUserRow } from '@/components/settings/userRow';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { EmptyState, ReadRegion, readBody, useRead } from '@/components/shared/states';
import { showToast } from '@/components/shared/Toast';
import { withRequestLimit } from '@/hooks/requestLimit';
import { formatDate } from '@/lib/dateTimeFormat';
import { fetchAllPages } from '@/lib/fetchAllPages';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { sortByDisplayName } from '@/lib/sortByDisplayName';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { isLostAnswer } from '@/lib/useLostAnswer';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '@/stores/auth';
import { orgMemberFriendly } from './orgMemberRefusals';
import OrgMemberRoleDialog from './OrgMemberRoleDialog';
import type { OrgFetch } from './orgRecordFetch';

export interface OrgUsersTabProps {
  orgId: string;
  orgName: string;
  orgFetch: OrgFetch;
  /** The record's own `useFocusAfterAction`: the row that opened a dialog can be gone when it closes. */
  keepFocus: () => void;
}

type Member = User & { roleId: string };
type MemberDialog = { kind: 'role' | 'remove' | 'resetMfa'; userId: string };

const sameEmail = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** A refusal the form that sent it explains. The rest (no answer, a server fault) is a toast. */
const isRefusal = (status: number): boolean => status >= 400 && status < 500;

/**
 * The organization record's Users tab (#12683): the people who sign in for this
 * organization, managed from the partner side over `/orgs/:orgId/users`.
 *
 * The list and the invite form are the ones of the Users page in Settings. The
 * page shows this tab only to a partner member with access to every
 * organization and `users:read` (`visibleTabs`); each action asks for the
 * grant its route asks for.
 */
export default function OrgUsersTab({ orgId, orgName, orgFetch, keepFocus }: OrgUsersTabProps) {
  const { t } = useTranslation(['organizations', 'settings', 'common']);
  const { t: tSettings } = useTranslation('settings');
  const { can } = usePermissions();
  const currentUserId = useAuthStore((s) => s.user?.id);
  const currentUserEmail = useAuthStore((s) => s.user?.email);
  const canInvite = can('users', 'invite');
  const canWrite = can('users', 'write');
  const canDelete = can('users', 'delete');
  const canReadSites = can('sites', 'read');
  const canMove = useCanMoveToOrg();

  const [inviting, setInviting] = useState(false);
  const [dialog, setDialog] = useState<MemberDialog | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  /** The address an invite was refused for because it is on the partner team (#12683): move that person instead. */
  const [teamEmail, setTeamEmail] = useState<string | null>(null);
  const [moving, setMoving] = useState<User | null>(null);

  const membersUrl = `/orgs/${orgId}/users`;
  const members = useRead(membersUrl, async (url, signal) => {
    const body = await readBody<{ data?: Record<string, unknown>[] }>(await orgFetch(url, { signal }));
    return body.data ?? [];
  });
  // The organization's own roles and the built-in ones come with the partner's: only an organization role can be given here.
  const roles = useRead(inviting || dialog?.kind === 'role' ? '/roles' : null, async (url, signal) => {
    const body = await readBody<{ data?: RoleOption[] }>(await orgFetch(url, { signal }));
    return (body.data ?? []).filter((role) => role.scope === 'organization');
  });
  const sites = useRead(inviting && canReadSites ? `/orgs/sites?organizationId=${orgId}` : null, async (url, signal) =>
    sortByDisplayName(await fetchAllPages<{ id: string; name: string }>(
      (page, limit) => withRequestLimit(signal, async (limited) =>
        readBody(await fetchWithAuth(`${url}&page=${page}&limit=${limit}`, { signal: limited, orgIdOverride: orgId }))),
      { aliasKeys: ['sites'], strictShape: true },
    ) ?? []),
  { eachRequest: true });
  const ownEmail = sameEmail(teamEmail, currentUserEmail);
  // The refusal names nobody, so the person is looked up in the team's list.
  const team = useRead(teamEmail && canMove && !ownEmail ? '/users' : null, async (url, signal) => {
    const body = await readBody<{ data?: Record<string, unknown>[] }>(await orgFetch(url, { signal }));
    return (body.data ?? []).map((raw) => toUserRow(raw, (at) => at ?? ''));
  });
  const teammate = team.data?.find((user) => sameEmail(user.email, teamEmail));
  // Nobody can move themselves (`USER_MOVE_SELF`). The id also counts: the signed-in email can be out of date.
  const isSelf = ownEmail || (!!teammate && teammate.id === currentUserId);

  const toMember = useCallback((raw: Record<string, unknown>): Member => ({
    ...toUserRow(raw, (at) => (at ? formatDate(at) : tSettings('usersPage.never'))),
    roleId: raw.roleId as string,
    siteIds: (raw.siteIds as string[] | null | undefined) ?? null,
  }), [tSettings]);
  const rows = useMemo<Member[]>(() => (members.data ?? []).map(toMember), [members.data, toMember]);
  // From the list, not from the click: a member who is gone after a reload takes their dialog along.
  const selected = dialog && rows.find((row) => row.id === dialog.userId);

  const friendly = useMemo(() => orgMemberFriendly(t), [t]);
  const rolesError = roles.error ? t('orgRecord.users.rolesError') : undefined;

  const lostInvite = useLostInvite({
    readUsers: async () => {
      const response = await orgFetch(membersUrl);
      assertRead(response);
      return ((await readBody<{ data?: Record<string, unknown>[] }>(response)).data ?? []).map(toMember);
    },
    onFound: () => {
      setInviting(false);
      members.reload();
    },
    onUnknown: members.reload,
  });

  const openInvite = () => {
    keepFocus();
    lostInvite.clear();
    setRefusal(undefined);
    setTeamEmail(null);
    setInviting(true);
  };
  const openDialog = (kind: MemberDialog['kind']) => (user: User) => {
    keepFocus();
    setRefusal(undefined);
    setDialog({ kind, userId: user.id });
  };
  const close = () => {
    if (submitting) return;
    lostInvite.clear();
    setInviting(false);
    setDialog(null);
  };

  /** One write from a dialog. The dialog closes when it is done and stays open when it was refused. */
  const submit = async <T,>(
    options: { path: string; method: 'POST' | 'DELETE'; body?: unknown; fallback: string; inForm?: boolean; onRefused?: (code?: string) => void; onLost?: () => void },
    onDone: (data: T) => void,
  ) => {
    if (submitting) return;
    setSubmitting(true);
    setRefusal(undefined);
    setTeamEmail(null);
    try {
      const data = await runAction<T>({
        request: () =>
          orgFetch(options.path, {
            method: options.method,
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          }),
        errorFallback: options.fallback,
        friendly,
        onUnauthorized: handleSessionExpired,
        suppressErrorToast: options.inForm
          ? (status, code, body) => isRefusal(status) || (!!options.onLost && isUnknownOutcome(status, code, body))
          : undefined,
        ...(options.onLost ? { parseSuccess: (data) => requireApiAnswer(data) as T } : {}),
      });
      setInviting(false);
      setDialog(null);
      onDone(data);
    } catch (err) {
      if (options.onLost && isLostAnswer(err)) {
        options.onLost();
        return;
      }
      handleActionError(err, options.fallback);
      if (options.inForm && err instanceof ActionError && err.status !== 401 && isRefusal(err.status)) {
        setRefusal(err.message);
        options.onRefused?.(err.code);
      }
      if (err instanceof ActionError && err.status === 401) return;
    } finally {
      setSubmitting(false);
    }
    // After a failure too: most refusals mean that the list is out of date.
    members.reload();
  };

  const invite = async (values: InviteFormValues) => { await lostInvite.press(() => sendInvite(values)); };

  const sendInvite = (values: InviteFormValues) =>
    submit<InviteDelivery>(
      {
        path: `${membersUrl}/invite`,
        method: 'POST',
        // The route refuses any other field, and an empty site list.
        body: {
          email: values.email,
          name: values.name,
          roleId: values.roleId,
          ...(values.siteAccess === 'selected' ? { siteIds: values.siteIds } : {}),
        },
        fallback: t('settings:usersPage.errors.sendInvite'),
        inForm: true,
        onRefused: (code) => {
          if (code === 'PARTNER_MEMBER_USE_MOVE') setTeamEmail(values.email);
        },
        onLost: () => lostInvite.begin({
          email: values.email,
          listed: rows.some((row) => sameEmail(row.email, values.email)),
          fits: (person) => person.roleId === values.roleId
            && sameIds(person.siteIds, values.siteAccess === 'selected' ? values.siteIds : null),
        }),
      },
      (delivery) => showInviteDelivery(tSettings, 'invite', values.email, delivery),
    );

  const changeRole = (member: Member, roleId: string) =>
    submit(
      {
        path: `${membersUrl}/${member.id}/role`,
        method: 'POST',
        body: { roleId },
        fallback: t('settings:usersPage.errors.updateRole'),
        inForm: true,
      },
      () => showToast({ type: 'success', message: t('settings:usersPage.toasts.roleUpdated') }),
    );

  const remove = (member: Member) =>
    submit(
      { path: `${membersUrl}/${member.id}`, method: 'DELETE', fallback: t('settings:usersPage.errors.removeUser') },
      () => showToast({ type: 'success', message: t('settings:usersPage.toasts.userRemoved', { name: member.name || member.email }) }),
    );

  const resetMfa = (member: Member) =>
    submit(
      { path: `${membersUrl}/${member.id}/mfa/reset`, method: 'POST', fallback: t('settings:usersPage.errors.resetMfa') },
      () => showToast({ type: 'success', message: t('settings:usersPage.toasts.mfaReset', { email: member.email }) }),
    );

  const resendInvite = async (user: User) => {
    const fallback = t('settings:usersPage.errors.resendInvite');
    try {
      const delivery = await runAction<InviteDelivery>({
        request: () => orgFetch(`${membersUrl}/${user.id}/resend-invite`, { method: 'POST' }),
        errorFallback: fallback,
        friendly,
        onUnauthorized: handleSessionExpired,
      });
      showInviteDelivery(tSettings, 'resend', user.email, delivery);
      members.reload();
    } catch (err) {
      handleActionError(err, fallback);
      if (!(err instanceof ActionError && err.status === 401)) members.reload();
    }
  };

  const person = selected ? `${selected.name || selected.email} (${selected.email})` : '';

  return (
    <div data-testid="org-users-tab">
      <ReadRegion
        read={members}
        label={t('orgRecord.tabs.users')}
        errorTitle={t('orgRecord.users.loadError')}
        layout="rows"
        testId="org-users"
      >
        {() =>
          rows.length === 0 ? (
            <EmptyState
              testId="org-users-empty"
              icon={<UserCog className="h-7 w-7" />}
              title={t('orgRecord.users.empty.title')}
              description={t('orgRecord.users.empty.description', { orgName })}
              action={
                canInvite && (
                  <button
                    type="button"
                    data-testid="org-users-empty-invite"
                    onClick={openInvite}
                    className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
                  >
                    {t('settings:userList.actions.invite')}
                  </button>
                )
              }
            />
          ) : (
            <UserList
              users={rows}
              owner="organization"
              currentUserId={currentUserId}
              listId="organization.users"
              linkDevices={false}
              editLabel={t('orgRecord.users.changeRole.title')}
              onInvite={canInvite ? openInvite : undefined}
              onEdit={canWrite ? openDialog('role') : undefined}
              onRemove={canDelete ? openDialog('remove') : undefined}
              onResetMfa={canWrite ? openDialog('resetMfa') : undefined}
              onResendInvite={canInvite ? resendInvite : undefined}
            />
          )
        }
      </ReadRegion>

      {inviting && (
        <UserInviteForm
          roles={roles.data ?? []}
          showSiteAccess={canReadSites}
          sites={sites.data}
          sitesFailed={sites.error !== null}
          onRetrySites={sites.reload}
          onSubmit={invite}
          onCancel={close}
          loading={submitting}
          {...lostInvite.form}
          errorMessage={refusal && isSelf ? t('orgRecord.users.refusals.partnerSelf') : (refusal ?? rolesError)}
          errorAction={
            refusal &&
            teammate &&
            !isSelf && (
              <button
                type="button"
                data-testid="org-users-move-teammate"
                onClick={() => {
                  setInviting(false);
                  setMoving(teammate);
                }}
                className="mt-2 block font-medium underline underline-offset-4"
              >
                {t('settings:moveUserToOrg.actionFor', { name: teammate.name || teammate.email })}
              </button>
            )
          }
          title={t('orgRecord.users.invite.title', { orgName })}
          description={t('orgRecord.users.invite.description')}
        />
      )}

      {moving && (
        <MoveUserToOrgDialog
          user={moving}
          org={{ id: orgId, name: orgName }}
          onClose={() => setMoving(null)}
          onMoved={() => {
            setMoving(null);
            members.reload();
          }}
          onListStale={members.reload}
        />
      )}

      {dialog?.kind === 'role' && selected && (
        <OrgMemberRoleDialog
          key={selected.id}
          member={selected}
          roles={roles.data ?? []}
          submitting={submitting}
          errorMessage={refusal ?? rolesError}
          onSubmit={(roleId) => void changeRole(selected, roleId)}
          onClose={close}
        />
      )}

      {dialog?.kind === 'remove' && selected && (
        <ConfirmDialog
          open
          onClose={close}
          onConfirm={() => void remove(selected)}
          title={t('settings:usersPage.remove.title')}
          message={t('orgRecord.users.remove.message', { person, orgName })}
          confirmLabel={t('common:actions.remove')}
          isLoading={submitting}
          dialogTestId="org-member-remove-dialog"
          confirmTestId="org-member-remove-confirm"
        />
      )}

      {dialog?.kind === 'resetMfa' && selected && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={close}
          onConfirm={() => void resetMfa(selected)}
          title={t('settings:usersPage.resetMfa.title')}
          message={t('orgRecord.users.resetMfa.message', { person })}
          confirmLabel={t('settings:usersPage.resetMfa.confirm')}
          isLoading={submitting}
          dialogTestId="org-member-reset-mfa-dialog"
          confirmTestId="org-member-reset-mfa-confirm"
        />
      )}
    </div>
  );
}

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Dialog } from '@/components/shared/Dialog';
import MissingFieldsHint from '@/components/shared/MissingFieldsHint';
import { StepUpSmsSend, useStepUpSms } from '@/components/shared/StepUpSmsSend';
import { readBody, useRead } from '@/components/shared/states';
import { withRequestLimit } from '@/hooks/requestLimit';
import { fetchAllOrganizations } from '@/lib/fetchAllOrganizations';
import { fetchAllPages } from '@/lib/fetchAllPages';
import { mintStepUpGrant, StepUpMintError } from '@/lib/mfaStepUp';
import { discoverMoveStepUpTier, type MoveStepUpTier } from '@/lib/moveStepUpTier';
import { usePermissions } from '@/lib/permissions';
import { ActionError, mayHaveHappened, runAction } from '@/lib/runAction';
import { sortByDisplayName } from '@/lib/sortByDisplayName';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { moveToOrgFriendly, moveToOrgRequestBody, type MoveToOrgResource } from './moveToOrg';
import SiteAccessFields, { type SiteAccessLevel } from './SiteAccessFields';
import type { RoleOption } from './UserInviteForm';
import type { User } from './UserList';

export interface MoveUserToOrgDialogProps {
  /** A member of the partner team. */
  user: Pick<User, 'id' | 'name' | 'email' | 'status'>;
  /** The target, where the page implies it. Without it the dialog asks. */
  org?: { id: string; name: string };
  onClose: () => void;
  onMoved: () => void;
  /** The move was refused, or nobody knows whether it happened: the caller's list may be out of date. */
  onListStale: () => void;
}

interface OrgRow { id: string; name: string; status: string }
interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  orgName: string | null;
  createdBy: string;
  /** The move revokes the person's own keys (`human`); those of a service principal stay. */
  principalType: 'human' | 'service';
}
interface Refusal { message: string; code?: string; body?: unknown }

/** The organizations that can take a member now; the server refuses the others. */
const TARGET_STATUSES = new Set(['active', 'trial']);
const FIELD_CLASS =
  'h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';

function NewTabLink({ href, testId, children }: { href: string; testId?: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" data-testid={testId} className="font-medium underline underline-offset-4">
      {children}
    </a>
  );
}

function LoadError({ message, retryLabel, onRetry, testId }: { message: string; retryLabel: string; onRetry: () => void; testId: string }) {
  return (
    <p role="alert" data-testid={testId} className="text-sm text-destructive">
      {message}{' '}
      <button type="button" data-testid={`${testId}-retry`} onClick={onRetry} className="underline hover:text-foreground">
        {retryLabel}
      </button>
    </p>
  );
}

/**
 * "Move to organization…" (#12683, spec D8): takes a person off the partner
 * team and makes them a member of one organization
 * (`POST /users/:id/move-to-org`).
 *
 * What the move ends is on screen before anything is sent. Step-up is
 * SERVER-DRIVEN, as in MoveDeviceOrgDialog: the first request carries no grant,
 * and only a `403 STEP_UP_REQUIRED` reveals the factor step. The grant is bound
 * to the person, organization, role and sites; each request mints its own, from
 * the object it sends, and a changed choice goes back to the first step.
 *
 * Mounted while it is open.
 */
export default function MoveUserToOrgDialog({ user, org, onClose, onMoved, onListStale }: MoveUserToOrgDialogProps) {
  const { t } = useTranslation(['settings', 'organizations', 'security', 'common']);
  const { can } = usePermissions();
  const id = useId();
  const name = user.name || user.email;

  const [chosenOrgId, setChosenOrgId] = useState('');
  const [roleId, setRoleId] = useState('');
  const [siteAccess, setSiteAccess] = useState<SiteAccessLevel>('all');
  const [siteIds, setSiteIds] = useState<string[]>([]);
  /** The factor to confirm with. Null until the server asks for one. */
  const [tier, setTier] = useState<MoveStepUpTier | null>(null);
  const [code, setCode] = useState('');
  const sms = useStepUpSms();
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  // A page that goes away while a factor is being confirmed must not send the move after it.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  // The server refuses anyone else, so there is nothing to fill in.
  const movable = user.status === 'active';

  // Not the switcher's organization: the person and their keys belong to the whole partner.
  const orgs = useRead(movable ? '/orgs/organizations' : null, (url, signal) =>
    fetchAllOrganizations<OrgRow>(
      (page, limit) => withRequestLimit(signal, async (limited) =>
        readBody(await fetchWithAuth(`${url}?page=${page}&limit=${limit}`, { signal: limited, skipOrgIdInjection: true }))),
      { strictShape: true },
    ),
  { eachRequest: true });
  const targets = (orgs.data ?? []).filter((o) => TARGET_STATUSES.has(o.status));
  const target = org ?? targets.find((o) => o.id === chosenOrgId);
  const orgName = target?.name ?? '';
  const readFor = (path: string) => (target ? `${path}${target.id}` : null);

  const roles = useRead(readFor('/roles?orgId='), async (url, signal) => {
    const body = await readBody<{ data?: RoleOption[] }>(await fetchWithAuth(url, { signal, orgIdOverride: target?.id }));
    return (body.data ?? []).filter((role) => role.scope === 'organization');
  });
  const canReadSites = can('sites', 'read');
  const sites = useRead(canReadSites ? readFor('/orgs/sites?organizationId=') : null, async (url, signal) =>
    sortByDisplayName(await fetchAllPages<{ id: string; name: string }>(
      (page, limit) => withRequestLimit(signal, async (limited) =>
        readBody(await fetchWithAuth(`${url}&page=${page}&limit=${limit}`, { signal: limited, orgIdOverride: target?.id }))),
      { aliasKeys: ['sites'], strictShape: true },
    ) ?? []),
  { eachRequest: true });
  const sso = useRead(readFor('/sso/providers?orgId='), async (url, signal) => {
    const body = await readBody<{ data?: { status: string; enforceSSO: boolean }[] }>(
      await fetchWithAuth(url, { signal, orgIdOverride: target?.id }),
    );
    return { enforced: (body.data ?? []).some((provider) => provider.status === 'active' && provider.enforceSSO) };
  });
  const keys = useRead(target && can('organizations', 'read') ? '/api-keys?status=active' : null, async (url, signal) => {
    const all = await fetchAllPages<ApiKeyRow>(
      (page, limit) => withRequestLimit(signal, async (limited) =>
        readBody(await fetchWithAuth(`${url}&page=${page}&limit=${limit}`, { signal: limited, skipOrgIdInjection: true }))),
      { strictShape: true, onTruncated: () => { throw new Error('the list of API keys is not complete'); } },
    );
    return (all ?? []).filter((key) => key.createdBy === user.id);
  }, { eachRequest: true });

  const kept = (keys.data ?? []).filter((key) => key.principalType === 'service');
  const revoked = (keys.data ?? []).filter((key) => key.principalType !== 'service');
  const keyGroups = [
    { testId: 'move-user-keys-revoked', heading: t('moveUserToOrg.keys.revoked', { total: revoked.length }), rows: revoked },
    { testId: 'move-user-keys-kept', heading: t('moveUserToOrg.keys.kept', { total: kept.length }), rows: kept },
  ].filter((group) => group.rows.length > 0);

  const role = roles.data?.find((r) => r.id === roleId);
  const missing = [
    ...(target ? [] : [t('moveUserToOrg.fields.org')]),
    ...(role ? [] : [t('usersPage.fields.role')]),
    ...(siteAccess === 'selected' && siteIds.length === 0 ? [t('userInviteForm.siteAccess.sites')] : []),
    ...(tier === 'totp' && code.length !== 6 ? [t('security:secondFactorStepUp.code')] : []),
    ...(tier === 'sms' && (!sms.sent || code.length !== 6) ? [t('security:secondFactorStepUp.smsCode')] : []),
  ];
  const canSubmit = missing.length === 0 && !submitting && tier !== 'password';

  const friendly = useMemo(() => moveToOrgFriendly(t as never), [t]);

  /** Back to the first step: a confirmation is for the choices it was given for. */
  const resetStepUp = () => {
    setTier(null);
    setCode('');
    sms.reset();
  };
  const changeChoice = (apply: () => void) => {
    apply();
    resetStepUp();
    setRefusal(null);
  };

  // Take the reader to the step when it appears, and back to it for another try.
  const stepUpRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tier && !submitting) (codeRef.current ?? stepUpRef.current)?.focus();
  }, [tier, submitting, sms.sent]);

  const move = async () => {
    if (!target || !role) return;
    const resource: MoveToOrgResource = {
      userId: user.id,
      orgId: target.id,
      roleId: role.id,
      siteIds: siteAccess === 'selected' ? siteIds : null,
    };
    let stepUpGrant: string | undefined;
    if (tier) {
      try {
        stepUpGrant = await mintStepUpGrant({
          operation: 'user_move_org',
          resource,
          reauth: tier === 'passkey' ? { method: 'passkey' } : { method: tier === 'sms' ? 'sms' : 'totp', code },
        });
      } catch (err) {
        const unavailable = err instanceof StepUpMintError && err.code === 'unavailable';
        setCode('');
        setRefusal({ message: unavailable ? t('security:secondFactorStepUp.unavailable') : t('security:secondFactorStepUp.failed') });
        return;
      }
      if (!live.current) return;
    }

    const fallback = t('moveUserToOrg.error');
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/users/${user.id}/move-to-org`, {
            method: 'POST',
            body: JSON.stringify(moveToOrgRequestBody(resource, stepUpGrant)),
            orgIdOverride: null,
          }),
        errorFallback: fallback,
        successMessage: t('moveUserToOrg.success', { name, orgName }),
        friendly,
        onUnauthorized: handleSessionExpired,
        // Every failure is said in the dialog, next to what it is about.
        suppressErrorToast: () => true,
      });
    } catch (err) {
      if (!live.current || (err instanceof ActionError && err.status === 401)) return;
      if (err instanceof ActionError && err.code === 'STEP_UP_REQUIRED') {
        setCode('');
        if (stepUpGrant) {
          // Spent, expired, or the session changed in another tab. A text-message code is used up with it.
          sms.reset();
          setRefusal({ message: t('security:secondFactorStepUp.failed') });
          return;
        }
        try {
          const found = await discoverMoveStepUpTier();
          if (live.current) setTier(found);
        } catch {
          if (live.current) setRefusal({ message: t('security:secondFactorStepUp.unavailable') });
        }
        return;
      }
      resetStepUp();
      if (mayHaveHappened(err)) {
        setRefusal({ message: t('moveUserToOrg.outcomeUnknown') });
      } else {
        const { message, code: refusedCode, body } = err as ActionError;
        setRefusal({ message, code: refusedCode, body });
        if (refusedCode === 'VALIDATION_FAILED') {
          setRoleId('');
          // Not back to every site: that would give more than was chosen.
          setSiteIds([]);
          roles.reload();
          sites.reload();
        }
      }
      onListStale();
      return;
    }
    if (live.current) onMoved();
  };

  const submit = () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setRefusal(null);
    void move().finally(() => { if (live.current) setSubmitting(false); });
  };

  const close = () => {
    if (!submitting) onClose();
  };

  const refusalDetails = (): ReactNode => {
    const body = (refusal?.body ?? {}) as { orgIds?: string[]; servicePrincipals?: { id: string; name: string }[] };
    switch (refusal?.code) {
      case 'USER_MOVE_HAS_ORG_MEMBERSHIP':
        return (
          <ul data-testid="move-user-refused-orgs" className="list-disc pl-5">
            {(body.orgIds ?? []).map((orgId) => (
              <li key={orgId}>
                <NewTabLink href={`/organizations/${orgId}#users`}>
                  {orgs.data?.find((o) => o.id === orgId)?.name ?? orgId}
                </NewTabLink>
              </li>
            ))}
          </ul>
        );
      case 'USER_MOVE_OWNS_SERVICE_PRINCIPALS':
        return (
          <>
            <ul data-testid="move-user-refused-principals" className="list-disc pl-5">
              {(body.servicePrincipals ?? []).map((principal) => <li key={principal.id}>{principal.name}</li>)}
            </ul>
            <NewTabLink href="/settings/partner-service-principals" testId="move-user-open-principals">
              {t('moveUserToOrg.links.servicePrincipals')}
            </NewTabLink>
          </>
        );
      case 'USER_MOVE_NO_SIGN_IN':
        return <NewTabLink href="/settings/sso" testId="move-user-open-sso">{t('moveUserToOrg.links.sso')}</NewTabLink>;
      default:
        return null;
    }
  };

  const signIn = !sso.data
    ? t('moveUserToOrg.consequences.signInUnknown', { orgName })
    : sso.data.enforced
      ? t('moveUserToOrg.consequences.signInSso', { orgName })
      : t('moveUserToOrg.consequences.signIn');

  return (
    <Dialog
      open
      onClose={close}
      title={t('moveUserToOrg.title')}
      labelledBy={`${id}-title`}
      maxWidth="xl"
      alignTop
      dismissOnBackdrop={false}
      className="my-auto p-6"
    >
      <form
        data-testid="move-user-dialog"
        aria-busy={submitting}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="space-y-5"
      >
        <div className="space-y-1">
          <h2 id={`${id}-title`} className="text-lg font-semibold">{t('moveUserToOrg.title')}</h2>
          <p className="break-words text-sm text-muted-foreground">
            {org
              ? t('moveUserToOrg.descriptionTo', { person: `${name} (${user.email})`, orgName })
              : t('moveUserToOrg.description', { person: `${name} (${user.email})` })}
          </p>
        </div>

        {!movable ? (
          <p role="alert" data-testid="move-user-not-active" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            {t('moveUserToOrg.refusals.notActive')}
          </p>
        ) : (
          // One object is confirmed and sent, so nothing in it changes while a request runs.
          <fieldset disabled={submitting} className="min-w-0 space-y-5">
            {!org && (
              <div className="space-y-2">
                <label htmlFor={`${id}-org`} className="text-sm font-medium">{t('moveUserToOrg.fields.org')}</label>
                {orgs.error ? (
                  <LoadError
                    testId="move-user-orgs-error"
                    message={t('moveUserToOrg.orgsError')}
                    retryLabel={t('common:actions.retry')}
                    onRetry={orgs.reload}
                  />
                ) : (
                  <select
                    id={`${id}-org`}
                    data-testid="move-user-org"
                    value={chosenOrgId}
                    onChange={(e) => {
                      const next = e.target.value;
                      // Roles and sites are the organization's own.
                      changeChoice(() => {
                        setChosenOrgId(next);
                        setRoleId('');
                        setSiteAccess('all');
                        setSiteIds([]);
                      });
                    }}
                    className={FIELD_CLASS}
                  >
                    <option value="" disabled>
                      {!orgs.data
                        ? t('common:states.loading')
                        : targets.length === 0 ? t('moveUserToOrg.noOrgs') : t('moveUserToOrg.placeholders.org')}
                    </option>
                    {targets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                )}
              </div>
            )}

            {target && (
              <>
                <div className="space-y-2">
                  <label htmlFor={`${id}-role`} className="text-sm font-medium">{t('usersPage.fields.role')}</label>
                  {roles.error ? (
                    <LoadError
                      testId="move-user-roles-error"
                      message={t('moveUserToOrg.rolesError')}
                      retryLabel={t('common:actions.retry')}
                      onRetry={roles.reload}
                    />
                  ) : (
                    <select
                      id={`${id}-role`}
                      data-testid="move-user-role"
                      value={role ? roleId : ''}
                      onChange={(e) => {
                        const next = e.target.value;
                        changeChoice(() => setRoleId(next));
                      }}
                      className={FIELD_CLASS}
                    >
                      <option value="" disabled>
                        {roles.data ? t('userInviteForm.placeholders.role') : t('common:states.loading')}
                      </option>
                      {(roles.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  )}
                </div>

                {canReadSites && (
                  <SiteAccessFields
                    idPrefix="move-user"
                    siteAccess={siteAccess}
                    siteIds={siteIds}
                    sites={sites.data}
                    failed={sites.error !== null}
                    onRetry={sites.reload}
                    onChange={(access, ids) => changeChoice(() => {
                      setSiteAccess(access);
                      setSiteIds(ids);
                    })}
                  />
                )}

                <section
                  aria-labelledby={`${id}-consequences`}
                  data-testid="move-user-consequences"
                  className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-4 text-sm"
                >
                  <h3 id={`${id}-consequences`} className="font-medium">{t('moveUserToOrg.consequences.heading', { name })}</h3>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>{t('moveUserToOrg.consequences.access', { orgName })}</li>
                    <li>{t('moveUserToOrg.consequences.sessions')}</li>
                    <li data-testid="move-user-sign-in">{signIn}</li>
                    <li>{t('moveUserToOrg.consequences.apiKeys')}</li>
                    <li>{t('moveUserToOrg.consequences.servicePrincipalKeys')}</li>
                    <li>{t('moveUserToOrg.consequences.tickets')}</li>
                    <li>{t('moveUserToOrg.consequences.noUndo')}</li>
                  </ul>
                  {keys.error && (
                    <LoadError
                      testId="move-user-keys-error"
                      message={t('moveUserToOrg.keys.error')}
                      retryLabel={t('common:actions.retry')}
                      onRetry={keys.reload}
                    />
                  )}
                  {keyGroups.map((group) => (
                    <div key={group.testId} data-testid={group.testId} className="space-y-1 border-t border-warning/40 pt-2">
                      <p className="font-medium">{group.heading}</p>
                      <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-5">
                        {group.rows.map((key) => (
                          <li key={key.id} className="break-words">
                            {key.name} <code className="font-mono text-xs">{key.keyPrefix}</code>
                            {key.orgName ? ` · ${key.orgName}` : ''}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </section>
              </>
            )}

            {tier && (
              <div
                ref={stepUpRef}
                tabIndex={-1}
                role="group"
                aria-labelledby={`${id}-stepup`}
                data-testid="move-user-stepup"
                className="space-y-2 rounded-md border p-4 focus:outline-hidden"
              >
                <p id={`${id}-stepup`} className="text-sm font-medium">{t('security:secondFactorStepUp.heading')}</p>
                {tier === 'password' ? (
                  <p data-testid="move-user-no-factor" className="text-sm">
                    {t('moveUserToOrg.noFactor')}{' '}
                    <NewTabLink href="/settings/profile">{t('security:secondFactorStepUp.enrollLink')}</NewTabLink>
                  </p>
                ) : tier === 'passkey' ? (
                  <p data-testid="move-user-stepup-passkey" className="text-sm text-muted-foreground">
                    {t('security:secondFactorStepUp.passkey')}
                  </p>
                ) : (
                  <>
                    {tier === 'sms' && <StepUpSmsSend sms={sms} testId="move-user-stepup-send-sms" />}
                    {(tier === 'totp' || sms.sent) && (
                      <>
                        <label htmlFor={`${id}-code`} className="text-sm">
                          {tier === 'sms' ? t('security:secondFactorStepUp.smsCode') : t('security:secondFactorStepUp.code')}
                        </label>
                        <input
                          ref={codeRef}
                          id={`${id}-code`}
                          data-testid="move-user-stepup-code"
                          type="text"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={6}
                          value={code}
                          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                          className={FIELD_CLASS}
                        />
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </fieldset>
        )}

        {refusal && (
          <div
            role="alert"
            data-testid="move-user-error"
            className="space-y-2 break-words rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <p>{refusal.message}</p>
            {refusalDetails()}
          </div>
        )}

        {movable && !submitting && <MissingFieldsHint id={`${id}-missing`} fields={missing} testId="move-user-missing" />}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            data-testid="move-user-cancel"
            aria-disabled={submitting || undefined}
            onClick={close}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {movable ? t('common:actions.cancel') : t('common:actions.close')}
          </button>
          {movable && (
            <button
              type="submit"
              data-testid="move-user-submit"
              // Not `disabled`: it would drop the focus of whoever just pressed it.
              aria-disabled={!canSubmit || undefined}
              aria-describedby={missing.length > 0 && !submitting ? `${id}-missing` : undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-warning px-4 text-sm font-medium text-warning-foreground transition hover:bg-warning/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {submitting ? t('moveUserToOrg.moving') : tier ? t('moveUserToOrg.confirm') : t('moveUserToOrg.submit')}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

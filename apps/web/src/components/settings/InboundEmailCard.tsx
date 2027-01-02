import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { handleActionError, runAction } from '../../lib/runAction';
import { fetchInboundConfig, forgetInboundSwitch, inboundSaveRefusal, saveInboundConfig, useInboundSwitch, type InboundConfig, type UnknownSenderMode } from './inboundEmailConfig';
import InboundOffNote from './InboundOffNote';
import { useConnectedMailboxKind } from './useConnectedMailboxKind';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { CustomerDomainsCard } from './CustomerDomainsCard';
import { Trans, useTranslation } from 'react-i18next';
import '@/lib/i18n';
import MaturityBadge from '../shared/MaturityBadge';
import { useUnsavedForm } from './unsavedForms';

// The self-hosted setup section added in #3586.
const INBOUND_DOCS_URL = 'https://docs.breezermm.com/deploy/environment/#inbound-email-to-ticket-mailgun';

interface OrgOption {
  id: string;
  name: string;
}

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

export default function InboundEmailCard() {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const saveError = t('inboundEmail.saveError');
  const friendlyCode = inboundSaveRefusal(t);
  const [loadedCfg, setCfg] = useState<InboundConfig | null>(null);
  // The switch can be turned on beside a connected mailbox too, and a save here
  // sends the whole object: it must not turn it off again.
  const { enabled, saving: savingSwitch } = useInboundSwitch();
  const cfg = useMemo(
    () => loadedCfg && { ...loadedCfg, enabled: enabled ?? loadedCfg.enabled },
    [loadedCfg, enabled],
  );
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [savingHere, setSaving] = useState(false);
  const saving = savingHere || savingSwitch;
  const [localPartDraft, setLocalPartDraft] = useState('');
  const [askAddress, setAskAddress] = useState(false);
  // A draft until Save: an arrow key changes a group of choices at each step.
  const [senderDraft, setSenderDraft] = useState<UnknownSenderMode | null>(null);

  const savedLocalPart = cfg?.inboundLocalPart ?? cfg?.address?.split('@')[0] ?? '';
  useUnsavedForm(cfg !== null && localPartDraft.trim().toLowerCase() !== savedLocalPart);
  // Without a triage organization there is nowhere to route to: that draft does not count.
  const senderMode = (mayChange && !(senderDraft === 'triage' && !cfg?.defaultTriageOrgId) && senderDraft) || cfg?.unknownSenderMode;
  const senderChanged = cfg !== null && senderMode !== cfg.unknownSenderMode;
  useUnsavedForm(senderChanged);

  // `disabled` while a save runs would throw the focus to the top of the page.
  const waits = { disabled: !mayChange, 'aria-disabled': saving || undefined };
  const waiting = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';
  const chooseSender = (mode: UnknownSenderMode) => { if (!saving) setSenderDraft(mode); };

  const mailboxKind = useConnectedMailboxKind(
    cfg !== null && cfg.enabled && !cfg.domainConfigured && (cfg.connectedMailboxCount ?? 0) > 0,
  );

  const loadConfig = useCallback(async () => {
    forgetInboundSwitch();
    let nextCfg: InboundConfig;
    try {
      nextCfg = await fetchInboundConfig();
    } catch {
      setError(true);
      return;
    }
    setCfg(nextCfg);
    setLocalPartDraft(nextCfg.inboundLocalPart ?? (nextCfg.address?.split('@')[0] ?? ''));
  }, []);

  const loadOrgs = useCallback(async () => {
    try {
      const list = await fetchAllOrganizationsFrom<OrgOption>('/orgs/organizations');
      setOrgs(list);
    } catch {
      // Degrade silently — mirrors the previous non-ok behavior.
    }
  }, []);

  const loadAll = useCallback(
    async () => {
      setLoading(true);
      setError(false);
      try {
        await Promise.all([loadConfig(), loadOrgs()]);
      } catch {
        setError(true);
      }
      setLoading(false);
    },
    [loadConfig, loadOrgs],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const saveConfig = useCallback(
    async (
      patch: Partial<
        Pick<
          InboundConfig,
          | 'enabled'
          | 'defaultTriageOrgId'
          | 'autoresponderEnabled'
          | 'unknownSenderMode'
          | 'dropUnverifiedSenders'
          | 'staffForwardRouting'
          | 'autoresponseSubject'
          | 'autoresponseBody'
        >
      >,
    ) => {
      if (!cfg || saving) return;
      const next = { ...cfg, ...patch };
      // The complete inbound object (incl. the carried-through
      // defaultAssigneeUserId, edited on the Routing tab) is serialized by the
      // shared helper — PATCH replaces `inbound` wholesale.
      setSaving(true);
      try {
        await saveInboundConfig(next, {
          errorFallback: saveError,
          successMessage: t('inboundEmail.saved'),
          friendly: friendlyCode,
          onUnauthorized: UNAUTHORIZED,
        });
        setCfg(next);
        if (patch.unknownSenderMode) setSenderDraft(null);
        // Nowhere to route to any more: another organization chosen later must not bring the draft back.
        if (patch.defaultTriageOrgId === null) setSenderDraft((mode) => (mode === 'triage' ? null : mode));
      } catch (err) {
        handleActionError(err, saveError);
      } finally {
        setSaving(false);
      }
    },
    [cfg, saving, saveError, t],
  );

  const saveLocalPart = useCallback(async () => {
    if (!cfg) return;
    const value = localPartDraft.trim().toLowerCase();
    setAskAddress(false);
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/orgs/partners/me', {
            method: 'PATCH',
            body: JSON.stringify({ inboundLocalPart: value }),
          }),
        errorFallback: saveError,
        successMessage: t('inboundEmail.addressUpdated'),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
      });
      const domainPart = cfg.address.split('@')[1] ?? '';
      setCfg((now) => now && { ...now, inboundLocalPart: value, address: now.addressOverride ?? `${value}@${domainPart}` });
    } catch (err) {
      handleActionError(err, saveError);
    } finally {
      setSaving(false);
    }
  }, [cfg, localPartDraft, saveError, t]);

  const askSaveLocalPart = useCallback(() => {
    if (!cfg || saving) return;
    if (localPartDraft.trim().toLowerCase() !== savedLocalPart) setAskAddress(true);
  }, [cfg, saving, localPartDraft, savedLocalPart]);

  // The server keeps the original address (the slug) and one chosen address.
  // A second choice replaces the first, so mail to that one is lost.
  const addressQuestion = () => {
    if (!cfg) return '';
    const at = `@${cfg.address.split('@')[1] ?? ''}`;
    const addresses = {
      current: `${cfg.inboundLocalPart ?? cfg.slug}${at}`,
      permanent: `${cfg.slug}${at}`,
      next: `${localPartDraft.trim().toLowerCase()}${at}`,
    };
    return cfg.inboundLocalPart && cfg.inboundLocalPart !== cfg.slug
      ? t('inboundEmail.changeAddressStops', addresses)
      : t('inboundEmail.changeAddressConfirm', addresses);
  };

  const copyAddress = useCallback(async () => {
    if (!cfg?.address) return;
    try {
      // No clipboard at all on a page served without HTTPS: that throws too.
      await navigator.clipboard.writeText(cfg.address);
      showToast({ type: 'success', message: t('inboundEmail.addressCopied') });
    } catch {
      showToast({ type: 'error', message: t('inboundEmail.addressNotCopied') });
    }
  }, [cfg, t]);

  if (loading)
    return (
      <p className="mt-6 text-center text-sm text-muted-foreground" data-testid="inbound-email-loading">
        {t('common:states.loading')}
      </p>
    );
  if (error || !cfg)
    return (
      <p className="mt-6 text-center text-sm text-muted-foreground" data-testid="inbound-email-error">
        {t('inboundEmail.loadFailed')}{' '}
        <button
          type="button"
          onClick={() => void loadAll()}
          className="underline hover:text-foreground"
          data-testid="inbound-email-retry"
        >
          {t('common:actions.retry')}
        </button>
      </p>
    );

  return (
    <div className="max-w-3xl space-y-6" data-testid="inbound-email-card">
      <section className="rounded-lg border p-4" data-testid="inbound-toggles-section">
        <h2 className="mb-1 text-sm font-semibold">
          {t('inboundEmail.title')}
          <MaturityBadge feature="email_to_ticket" className="ml-2 align-middle" />
        </h2>
        <p className="mb-3 text-xs text-muted-foreground">
          {t('inboundEmail.description')}
        </p>
        <ReadOnlyNote allowed={mayChange} className="mb-3" />

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className={waiting}
            checked={cfg.enabled}
            {...waits}
            onChange={(e) => void saveConfig({ enabled: e.target.checked })}
            data-testid="inbound-enabled-toggle"
          />
          {t('inboundEmail.enable')}
        </label>

        <div className="mt-3">
          <label className="text-xs font-medium" htmlFor="inbound-triage-org">
            {t('inboundEmail.triageOrganization')}
          </label>
          <select
            id="inbound-triage-org"
            value={cfg.defaultTriageOrgId ?? ''}
            {...waits}
            onChange={(e) => void saveConfig({ defaultTriageOrgId: e.target.value || null })}
            className={`mt-0.5 block w-full rounded-md border bg-background px-2.5 py-1.5 text-sm ${waiting}`}
            data-testid="inbound-triage-org"
          >
            <option value="">{t('common:labels.none')}</option>
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </div>

        <fieldset className="mt-4" data-testid="inbound-unknown-sender-mode">
          <legend className="text-xs font-medium">{t('inboundEmail.unknownSenders')}</legend>
          <p className="mb-1.5 text-xs text-muted-foreground">
            {t('inboundEmail.unknownDescription')}
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="unknown-sender-mode"
              className={`mt-0.5 ${waiting}`}
              checked={senderMode === 'quarantine'}
              {...waits}
              onChange={() => chooseSender('quarantine')}
              data-testid="inbound-unknown-quarantine"
            />
            <span>
              {t('inboundEmail.quarantine')} <span className="text-muted-foreground">({t('inboundEmail.default')})</span>
              <span className="block text-xs text-muted-foreground">
                {t('inboundEmail.quarantineDescription')}
              </span>
            </span>
          </label>
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="unknown-sender-mode"
              className={`mt-0.5 ${waiting}`}
              checked={senderMode === 'triage'}
              {...waits}
              disabled={!mayChange || !cfg.defaultTriageOrgId}
              onChange={() => chooseSender('triage')}
              data-testid="inbound-unknown-triage"
            />
            <span>
              {t('inboundEmail.routeToTriage')}
              <span className="block text-xs text-muted-foreground">
                {t('inboundEmail.triageDescription')}
                {!cfg.defaultTriageOrgId && ` ${t('inboundEmail.selectTriageFirst')}`}
              </span>
            </span>
          </label>
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="unknown-sender-mode"
              className={`mt-0.5 ${waiting}`}
              checked={senderMode === 'drop'}
              {...waits}
              onChange={() => chooseSender('drop')}
              data-testid="inbound-unknown-drop"
            />
            <span>
              {t('inboundEmail.dropSilently')}
              <span className="block text-xs text-muted-foreground">
                {t('inboundEmail.dropDescription')}
              </span>
            </span>
          </label>
          {mayChange && (
            // `disabled` would drop the focus while it saves and once nothing is left to save.
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => { if (senderChanged && !saving) void saveConfig({ unknownSenderMode: senderMode }); }}
                aria-disabled={!senderChanged || saving || undefined}
                aria-label={`${t('common:actions.save')}: ${t('inboundEmail.unknownSenders')}`}
                className="rounded-md border px-2.5 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="inbound-unknown-save"
              >
                {t('common:actions.save')}
              </button>
              <button
                type="button"
                onClick={() => { if (senderChanged && !saving) setSenderDraft(null); }}
                aria-disabled={!senderChanged || saving || undefined}
                aria-label={`${t('discardChanges.confirm')}: ${t('inboundEmail.unknownSenders')}`}
                className="rounded-md border px-2.5 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="inbound-unknown-discard"
              >
                {t('discardChanges.confirm')}
              </button>
            </div>
          )}
        </fieldset>

        <label className="mt-4 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className={`mt-0.5 ${waiting}`}
            checked={cfg.dropUnverifiedSenders}
            {...waits}
            onChange={(e) => void saveConfig({ dropUnverifiedSenders: e.target.checked })}
            data-testid="inbound-drop-unverified-toggle"
          />
          <span>
            {t('inboundEmail.dropUnverified')}
            <span className="block text-xs text-muted-foreground">
              <Trans i18nKey="inboundEmail.dropUnverifiedDescription" t={t} components={{ all: <em /> }} />
            </span>
          </span>
        </label>

        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className={`mt-0.5 ${waiting}`}
            checked={cfg.staffForwardRouting === true}
            {...waits}
            onChange={(e) => void saveConfig({ staffForwardRouting: e.target.checked })}
            data-testid="inbound-staff-forward-toggle"
          />
          <span>
            {t('inboundEmail.staffForwardRouting')}
            <span className="block text-xs text-muted-foreground">
              {t('inboundEmail.staffForwardRoutingDescription')}
            </span>
          </span>
        </label>

        <label className="mt-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className={waiting}
            checked={cfg.autoresponderEnabled}
            {...waits}
            onChange={(e) => void saveConfig({ autoresponderEnabled: e.target.checked })}
            data-testid="inbound-autoresponder-toggle"
          />
          {t('inboundEmail.enableAutoresponse')}
        </label>

        <p className="mt-3 text-xs text-muted-foreground">
          {t('inboundEmail.editEmailTemplates')}{' '}
          <button
            type="button"
            className="underline hover:text-foreground"
            data-testid="inbound-edit-email-templates"
            onClick={() => void navigateTo('/settings/partner#email-templates')}
          >
            {t('inboundEmail.editEmailTemplatesLink')}
          </button>
        </p>
      </section>

      <section className="rounded-lg border p-4" data-testid="inbound-address-section">
        <h2 className="mb-1 text-sm font-semibold">{t('inboundEmail.address')}</h2>
        {cfg.domainConfigured ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            <input
              value={localPartDraft}
              onChange={(e) => setLocalPartDraft(e.target.value)}
              disabled={!mayChange}
              className="w-40 rounded-md border px-2.5 py-1.5 text-sm"
              data-testid="inbound-localpart"
              aria-label={t('inboundEmail.localPart')}
            />
            <span className="text-sm text-muted-foreground">@{cfg.address.split('@')[1] ?? ''}</span>
            <button
              type="button"
              onClick={askSaveLocalPart}
              disabled={!mayChange}
              aria-disabled={saving || localPartDraft.trim().toLowerCase() === savedLocalPart || undefined}
              className="rounded-md border px-2.5 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="inbound-localpart-save"
            >
              {t('common:actions.save')}
            </button>
            <button
              type="button"
              onClick={() => void copyAddress()}
              className="rounded-md border px-2.5 py-1.5 text-sm"
              data-testid="inbound-address-copy"
            >
              {t('common:actions.copy')}
            </button>
          </div>
        ) : (cfg.connectedMailboxCount ?? 0) > 0 ? (
          // Only the NATIVE address is missing — mail is still arriving via the
          // connected mailbox(es) listed in the cards below, which need no
          // inbound domain. Rendering the amber "not configured" error here told
          // mailbox-only operators their working setup was broken (#3598).
          // While the switch is off nothing arrives; the note below says so.
          cfg.enabled ? (
            <p className="mt-0.5 text-xs text-muted-foreground" data-testid="inbound-address-via-mailbox">
              {t(/* i18n-dynamic */ `inboundEmail.addressViaMailbox.${mailboxKind}`)}
            </p>
          ) : null
        ) : (
          <p className="mt-0.5 text-xs text-amber-600" data-testid="inbound-address-unconfigured">
            {cfg.isHosted === false ? (
              <Trans
                i18nKey="inboundEmail.domainNotConfiguredSelfHosted"
                t={t}
                components={{
                  var: <code className="rounded bg-muted px-1 py-0.5 font-mono" />,
                  docs: (
                    <a
                      href={INBOUND_DOCS_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline"
                      data-testid="inbound-address-unconfigured-docs"
                    />
                  ),
                }}
              />
            ) : (
              t('inboundEmail.domainNotConfigured')
            )}
          </p>
        )}
        {cfg.domainConfigured ? (
          <InboundOffNote where="address" className="mt-2" />
        ) : (cfg.connectedMailboxCount ?? 0) > 0 ? (
          <InboundOffNote where="mailboxes" className="mt-0.5" />
        ) : null}
      </section>

      <ConfirmDialog
        open={askAddress}
        onClose={() => setAskAddress(false)}
        onConfirm={() => void saveLocalPart()}
        title={t('inboundEmail.changeAddressTitle')}
        message={addressQuestion()}
        confirmLabel={t('inboundEmail.changeAddress')}
        variant="warning"
        confirmTestId="inbound-address-confirm"
        dialogTestId="inbound-address-dialog"
      />

      <CustomerDomainsCard />
    </div>
  );
}

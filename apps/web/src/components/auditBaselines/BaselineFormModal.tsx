import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { X, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ActionError, runAction } from '@/lib/runAction';
import { useNewRecordOrg } from '../../hooks/useNewRecordOrg';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchWithAuth } from '../../stores/auth';
import { NewRecordOrgField } from '../shared/NewRecordOrgField';
import { switchedOffBy } from './baselineShared';

export type Baseline = {
  id: string;
  orgId: string;
  name: string;
  osType: 'windows' | 'macos' | 'linux';
  profile: 'cis_l1' | 'cis_l2' | 'custom';
  settings: Record<string, unknown>;
  isActive: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

type Props = {
  baseline?: Baseline | null;
  /** The baselines the page has read, to say which active one this one replaces. */
  baselines?: Baseline[];
  onClose: () => void;
  /** `id` of the saved baseline, as the API answered. */
  onSaved: (id: string | undefined) => void;
};

const OS_OPTIONS = [
  { value: 'windows', labelKey: 'windows' },
  { value: 'macos', labelKey: 'macos' },
  { value: 'linux', labelKey: 'linux' },
] as const;

const PROFILE_OPTIONS = [
  { value: 'cis_l1', labelKey: 'cisL1' },
  { value: 'cis_l2', labelKey: 'cisL2' },
  { value: 'custom', labelKey: 'custom' },
] as const;

export default function BaselineFormModal({ baseline, baselines = [], onClose, onSaved }: Props) {
  const { t } = useTranslation('security');
  const newOrg = useNewRecordOrg(false);
  const orgSelect = useRef<HTMLSelectElement>(null);
  const [orgAsked, setOrgAsked] = useState(false);
  // On edit the baseline's OWN org, not the header selection: POST /audit-baselines
  // looks the row up by (id, orgId), so another one is a 404.
  const orgId = baseline ? baseline.orgId : newOrg.orgId;
  // The organization the form has by itself: the page can still be finding it.
  const ownOrgId = useRef(newOrg.orgId);
  if (!newOrg.chosen) ownOrgId.current = newOrg.orgId;
  const [name, setName] = useState(baseline?.name ?? '');
  const [osType, setOsType] = useState<Baseline['osType']>(baseline?.osType ?? 'windows');
  const [profile, setProfile] = useState<Baseline['profile']>(baseline?.profile ?? 'cis_l1');
  const [isActive, setIsActive] = useState(baseline?.isActive ?? true);
  // What was typed, or null while nothing was. The stored settings belong to the
  // stored system and profile (a custom profile may start from them).
  const [typedSettings, setSettingsJson] = useState<string | null>(null);
  const storedFit = baseline?.settings && osType === baseline.osType && (profile === baseline.profile || profile === 'custom');
  const storedText = storedFit ? JSON.stringify(baseline.settings, null, 2) : '';
  const settingsJson = typedSettings ?? storedText;
  // The system chosen while typed settings for another one are in the form.
  const [askedOs, setAskedOs] = useState<Baseline['osType'] | null>(null);
  // Settings are for one system: another one starts from its stored settings or its template.
  const changeOs = (next: Baseline['osType']) => {
    setOsType(next);
    setSettingsJson(null);
    setAskedOs(null);
  };
  const osName = (os: Baseline['osType']) => t(/* i18n-dynamic */ `auditBaselinesBaselineFormModal.os.${os}`);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: name !== (baseline?.name ?? '')
      || (!baseline && newOrg.orgId !== ownOrgId.current)
      || osType !== (baseline?.osType ?? 'windows')
      || profile !== (baseline?.profile ?? 'cis_l1')
      || isActive !== (baseline?.isActive ?? true)
      || (typedSettings !== null && typedSettings !== storedText),
    busy: submitting,
    onClose,
  });
  const switchedOff = isActive ? switchedOffBy(baselines, { id: baseline?.id, orgId, osType }) : '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(undefined);
    if (!orgId) {
      setOrgAsked(true);
      orgSelect.current?.focus();
      return;
    }

    // Left out, the API keeps the stored settings, or takes the template of a new
    // system or profile. An emptied field is an empty object: the template again.
    let settings: Record<string, unknown> | undefined;
    if (typedSettings !== null || (storedFit && profile !== baseline.profile)) {
      try {
        settings = JSON.parse(settingsJson.trim() || '{}');
      } catch {
        setError(t('auditBaselinesBaselineFormModal.messages.invalidJson'));
        return;
      }
    }

    setSubmitting(true);
    try {
      const body: Record<string, unknown> = { orgId };
      if (baseline?.id) body.id = baseline.id;
      // Only what was changed: someone else may have saved the rest since this page read it.
      for (const [key, value] of Object.entries({ name, osType, profile, isActive })) {
        if (!baseline || baseline[key as keyof Baseline] !== value) body[key] = value;
      }
      if (settings) body.settings = settings;

      const saved = await runAction<{ id?: string } | null>({
        request: () => fetchWithAuth('/audit-baselines', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('auditBaselinesBaselineFormModal.messages.saveFailed'),
        successMessage: t('auditBaselinesBaselineFormModal.messages.saved', { name }),
      });

      onSaved(saved?.id);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof Error ? err.message : t('auditBaselinesBaselineFormModal.messages.genericError'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
    <Dialog
      open={true}
      onClose={requestClose}
      title={baseline ? t('auditBaselinesBaselineFormModal.title.edit') : t('auditBaselinesBaselineFormModal.title.new')}
      className="max-h-[90vh] overflow-y-auto p-6"
    >
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-lg font-semibold">
            {baseline
              ? t('auditBaselinesBaselineFormModal.title.edit')
              : t('auditBaselinesBaselineFormModal.title.new')}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            disabled={submitting}
            className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted disabled:opacity-60"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {!baseline && newOrg.asks && (
            <NewRecordOrgField
              org={newOrg}
              id="audit-baseline-org"
              unsetMessage={orgAsked ? t('auditBaselinesBaselineFormModal.messages.chooseOrg') : null}
              selectRef={orgSelect}
            />
          )}
          <div>
            <label className="text-sm font-medium" htmlFor="bl-name">
              {t('auditBaselinesBaselineFormModal.fields.name')}
            </label>
            <input
              id="bl-name"
              type="text"
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 block w-full rounded-md border bg-background px-3 py-2 text-sm outline-hidden focus:ring-2 focus:ring-primary"
              placeholder={t('auditBaselinesBaselineFormModal.placeholders.name')}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-sm font-medium" htmlFor="bl-os">
                {t('auditBaselinesBaselineFormModal.fields.osType')}
              </label>
              <select
                id="bl-os"
                value={osType}
                onChange={(e) => {
                  const next = e.target.value as Baseline['osType'];
                  if (typedSettings?.trim() && typedSettings !== storedText) setAskedOs(next);
                  else changeOs(next);
                }}
                className="mt-1 block w-full rounded-md border bg-background px-3 py-2 text-sm outline-hidden focus:ring-2 focus:ring-primary"
              >
                {OS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(/* i18n-dynamic */ `auditBaselinesBaselineFormModal.os.${opt.labelKey}`)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="text-sm font-medium" htmlFor="bl-profile">
                {t('auditBaselinesBaselineFormModal.fields.profile')}
              </label>
              <select
                id="bl-profile"
                value={profile}
                onChange={(e) => setProfile(e.target.value as Baseline['profile'])}
                className="mt-1 block w-full rounded-md border bg-background px-3 py-2 text-sm outline-hidden focus:ring-2 focus:ring-primary"
              >
                {PROFILE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(/* i18n-dynamic */ `auditBaselinesBaselineFormModal.profiles.${opt.labelKey}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="bl-active"
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 rounded border"
            />
            <label className="text-sm font-medium" htmlFor="bl-active">
              {t('auditBaselinesBaselineFormModal.fields.active')}
            </label>
            <span className="text-xs text-muted-foreground">
              {t('auditBaselinesBaselineFormModal.activeHelp')}
            </span>
          </div>
          {switchedOff && (
            <p role="status" className="text-sm text-warning-ink" data-testid="audit-baseline-switches-off">
              {t('auditBaselinesBaselineList.activate.message', { others: switchedOff })}
            </p>
          )}

          <div>
            <div className="flex items-center justify-between">
              <label className="text-sm font-medium" htmlFor="bl-settings">
                {t('auditBaselinesBaselineFormModal.fields.settingsJson')}
              </label>
              {profile !== 'custom' && (
                <span className="text-xs text-muted-foreground">
                  {t('auditBaselinesBaselineFormModal.templateDefaultsHelp')}
                </span>
              )}
            </div>
            <textarea
              id="bl-settings"
              rows={8}
              required={profile === 'custom'}
              value={settingsJson}
              onChange={(e) => setSettingsJson(e.target.value)}
              className="mt-1 block w-full rounded-md border bg-background px-3 py-2 font-mono text-sm outline-hidden focus:ring-2 focus:ring-primary"
              placeholder={profile === 'custom'
                ? t('auditBaselinesBaselineFormModal.placeholders.customSettings')
                : t('auditBaselinesBaselineFormModal.placeholders.templateSettings')}
            />
          </div>

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={requestClose}
              disabled={submitting}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:opacity-60"
            >
              {t('auditBaselinesBaselineFormModal.actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim()}
              className={cn(
                'inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90',
                'disabled:cursor-not-allowed disabled:opacity-60'
              )}
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {baseline
                ? t('auditBaselinesBaselineFormModal.actions.update')
                : t('auditBaselinesBaselineFormModal.actions.create')}
            </button>
          </div>
        </form>
    </Dialog>
    {discardDialog}
    {askedOs && (
      <ConfirmDialog
        open
        variant="warning"
        onClose={() => setAskedOs(null)}
        onConfirm={() => changeOs(askedOs)}
        title={t('auditBaselinesBaselineFormModal.changeOs.title', { next: osName(askedOs) })}
        message={t('auditBaselinesBaselineFormModal.changeOs.message', { current: osName(osType), next: osName(askedOs) })}
        confirmLabel={t('auditBaselinesBaselineFormModal.changeOs.confirm', { next: osName(askedOs) })}
        cancelLabel={t('auditBaselinesBaselineFormModal.changeOs.keep', { current: osName(osType) })}
        confirmTestId="audit-baseline-os-confirm"
        dialogTestId="audit-baseline-os-confirm-dialog"
      />
    )}
    </>
  );
}

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Loader2 } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope, type OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { runAction, ActionError } from '@/lib/runAction';
import { storedSchedule } from './cisSchedule';
import type { Baseline } from './types';
import { readCisBaselines } from './useCisList';
import { Drawer } from '../shared/Drawer';
import HelpTooltip from '../shared/HelpTooltip';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { useUnsavedForm } from '../settings/unsavedForms';

interface CisBaselineFormProps {
  baseline: Baseline | null;
  onClose: () => void;
  onSaved: () => void;
}

export default function CisBaselineForm({ baseline, onClose, onSaved }: CisBaselineFormProps) {
  const { t } = useTranslation(['security', 'common']);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // Ownership axis (#2135, mirrors sensitiveData PoliciesTab #2131 and software
  // PolicyForm #2126): a partner-scope creator may own the baseline partner-wide
  // ("all orgs", org_id NULL). Gate on the shared hook — it is the single source
  // of both the capability check and the default — never a bespoke JWT read.
  const { isPartnerScope: hasPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // The server's own answer whether this user may write for every organization.
  const isPartnerScope = useAuthStore((s) => s.user?.canManagePartnerWide ?? true) && hasPartnerScope;
  // Create-only: the server refuses to move a baseline between ownership axes,
  // because re-tenanting one would re-tenant every historical result under it.
  const showOwnerScope = !baseline && isPartnerScope;
  const [ownerScope, setOwnerScope] = useState<OwnerScope>(isPartnerScope ? defaultOwnerScope : 'organization');
  // Org-owned creates still need a concrete org: the API reads it from the body
  // and only auto-resolves it for a partner that manages exactly one. Partner-
  // wide needs none. Same rule as the tab's create gate — a single-org partner
  // in fleet view is NOT blocked, because the server would have accepted them.
  const orgCount = useOrgStore((s) => s.organizations.length);
  const orgChoiceMissing =
    showOwnerScope && ownerScope === 'organization' && !currentOrgId && orgCount > 1;
  const stored = baseline && storedSchedule(baseline);
  const [name, setName] = useState(baseline?.name ?? '');
  const [osType, setOsType] = useState(baseline?.osType ?? 'windows');
  const [level, setLevel] = useState(baseline?.level ?? 'l1');
  const [benchmarkVersion, setBenchmarkVersion] = useState(baseline?.benchmarkVersion ?? '');
  const [scheduleEnabled, setScheduleEnabled] = useState(stored?.enabled ?? false);
  const [intervalHours, setIntervalHours] = useState(stored?.intervalHours ?? 24);
  const [isActive, setIsActive] = useState(baseline?.isActive ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const values = JSON.stringify([ownerScope, name, osType, level, benchmarkVersion, scheduleEnabled, intervalHours, isActive]);
  const [openedWith] = useState(values);
  const dirty = values !== openedWith;
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose });

  const exclusions = baseline?.customExclusions ?? [];
  const sameSchedule = stored !== null && scheduleEnabled === stored.enabled && intervalHours === stored.intervalHours;

  /**
   * The time of the next scan to send back, for a schedule that was not changed: a
   * save replaces the whole schedule, and without its time the next scan would move
   * a full interval away. A time that has passed is a scan that is due, or one that
   * ran while the form was open; sent back then, it would run a second time. So it
   * is read again.
   */
  const nextScanAt = async (): Promise<string | null> => {
    if (!baseline || !stored?.nextScanAt || !sameSchedule) return null;
    if (!stored.enabled || Date.parse(stored.nextScanAt) > Date.now()) return stored.nextScanAt;
    const now = (await readCisBaselines(baseline.orgId)).find((one) => one.id === baseline.id);
    return now ? storedSchedule(now).nextScanAt : null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(undefined);

    try {
      const body: Record<string, unknown> = {
        name,
        osType,
        level,
        benchmarkVersion,
        isActive,
      };
      // The server clears the excluded checks when a save leaves them out.
      if (baseline?.customExclusions) body.customExclusions = baseline.customExclusions;
      // The org has to travel in the BODY. `fetchWithAuth` auto-appends the
      // selected org to the URL, but POST /cis/baselines reads its org only
      // from the validated JSON body and requires an explicit one whenever the
      // token isn't org-scoped — so a multi-org partner used to get a hard 400
      // here while the query string quietly carried the right answer.
      if (baseline?.id) {
        body.id = baseline.id;
        // On edit, send the baseline's OWN org rather than the header
        // selection: the route authorises an org-owned row against its own
        // org, so a mismatch is a 404 — or a 403 if the caller can't reach
        // that org at all. A partner-wide row has no org, and falling back to
        // the header selection would claim an ownership it does not have.
        // `ownerScope` is deliberately absent: ownership is immutable and the
        // update path ignores it.
        if (baseline.orgId) body.orgId = baseline.orgId;
      } else if (showOwnerScope && ownerScope === 'partner') {
        // Partner-wide: send the intent only. The server derives the partner
        // from the caller's own token and ignores any org in the body, so
        // sending one would just misrepresent what we asked for.
        body.ownerScope = 'partner';
      } else {
        if (showOwnerScope) body.ownerScope = 'organization';
        if (currentOrgId) body.orgId = currentOrgId;
      }

      await runAction({
        request: async () => {
          const next = await nextScanAt();
          // Another schedule gets its time from the server.
          const scanSchedule = {
            enabled: scheduleEnabled,
            intervalHours: scheduleEnabled ? intervalHours : stored?.intervalHours,
            ...(next ? { nextScanAt: next } : {}),
          };
          return fetchWithAuth('/cis/baselines', {
            method: 'POST',
            body: JSON.stringify({ ...body, scanSchedule }),
          });
        },
        errorFallback: t('cisHardeningCisBaselineForm.messages.saveFailed'),
        successMessage: t('cisHardeningCisBaselineForm.messages.saveSuccess', { name }),
      });

      onSaved();
      onClose();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      // runAction already toasted the failure; keep the inline copy too — the
      // modal stays open on failure and the banner is where the user is looking.
      setError(err instanceof Error ? err.message : t('cisHardeningCisBaselineForm.messages.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Drawer
        open
        onClose={requestClose}
        closeDisabled={saving}
        width="max-w-lg"
        dataTestId="cis-baseline-form"
        title={baseline
          ? t('cisHardeningCisBaselineForm.title.edit')
          : t('cisHardeningCisBaselineForm.title.new')}
      >
        <form onSubmit={handleSubmit} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* What is typed while it saves would be lost with the form. */}
          <fieldset disabled={saving} className="min-w-0 space-y-5">
          {/* Ownership scope — partner-scope creators only, create-only (#2135) */}
          {showOwnerScope && (
            <fieldset className="space-y-2 rounded-md border p-4" data-testid="cis-baseline-owner">
              <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                {t('cisHardeningCisBaselineForm.ownership.scope')}
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="bl-owner-scope"
                  checked={ownerScope === 'partner'}
                  onChange={() => setOwnerScope('partner')}
                  data-testid="cis-baseline-owner-partner"
                />
                {t('cisHardeningCisBaselineForm.ownership.allOrganizations')}{' '}
                <span className="text-muted-foreground">
                  {t('cisHardeningCisBaselineForm.ownership.partnerWideBaselineParenthetical')}
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="bl-owner-scope"
                  checked={ownerScope === 'organization'}
                  onChange={() => setOwnerScope('organization')}
                  data-testid="cis-baseline-owner-org"
                />
                {t('cisHardeningCisBaselineForm.ownership.thisOrganizationOnly')}
              </label>
            </fieldset>
          )}

          <div>
            <label htmlFor="bl-name" className="block text-sm font-medium mb-1.5">{t('cisHardeningCisBaselineForm.fields.name')}</label>
            <input
              id="bl-name"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label htmlFor="bl-os" className="block text-sm font-medium mb-1.5">{t('cisHardeningCisBaselineForm.fields.osType')}</label>
            <select
              id="bl-os"
              value={osType}
              onChange={(e) => setOsType(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            >
              <option value="windows">{t('cisHardeningCisBaselineForm.os.windows')}</option>
              <option value="macos">{t('cisHardeningCisBaselineForm.os.macos')}</option>
              <option value="linux">{t('cisHardeningCisBaselineForm.os.linux')}</option>
            </select>
          </div>

          <div>
            <label htmlFor="bl-level" className="block text-sm font-medium mb-1.5">
              {t('cisHardeningCisBaselineForm.fields.level')}
              <HelpTooltip text={t('cisHardeningCisBaselineForm.tooltips.level')} />
            </label>
            <select
              id="bl-level"
              value={level}
              onChange={(e) => setLevel(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            >
              <option value="l1">{t('cisHardeningCisBaselineForm.levels.l1')}</option>
              <option value="l2">{t('cisHardeningCisBaselineForm.levels.l2')}</option>
              <option value="custom">{t('cisHardeningCisBaselineForm.levels.custom')}</option>
            </select>
          </div>

          <div>
            <label htmlFor="bl-version" className="block text-sm font-medium mb-1.5">{t('cisHardeningCisBaselineForm.fields.benchmarkVersion')}</label>
            <input
              id="bl-version"
              type="text"
              required
              value={benchmarkVersion}
              onChange={(e) => setBenchmarkVersion(e.target.value)}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              placeholder={t('cisHardeningCisBaselineForm.placeholders.benchmarkVersion')}
            />
          </div>

          <div className="flex items-center gap-3">
            <input
              id="bl-schedule"
              type="checkbox"
              checked={scheduleEnabled}
              onChange={(e) => setScheduleEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-border"
            />
            <label htmlFor="bl-schedule" className="text-sm font-medium">{t('cisHardeningCisBaselineForm.fields.enableScheduledScans')}</label>
            {scheduleEnabled && (
              <input
                type="number"
                min={1}
                max={168}
                required
                aria-label={t('cisHardeningCisBaselineForm.fields.intervalHours')}
                value={intervalHours}
                onChange={(e) => setIntervalHours(Number(e.target.value))}
                className="w-20 rounded-md border bg-background px-2 py-1 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              />
            )}
            {scheduleEnabled && <span className="text-sm text-muted-foreground">{t('cisHardeningCisBaselineForm.hours')}</span>}
          </div>

          <div className="flex items-center gap-3">
            <input
              id="bl-active"
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 rounded border-border"
            />
            <label htmlFor="bl-active" className="text-sm font-medium">{t('cisHardeningCisBaselineForm.fields.active')}</label>
          </div>

          {exclusions.length > 0 && (
            <div data-testid="cis-baseline-exclusions">
              <p className="text-sm font-medium">{t('cisHardeningCisBaselineForm.exclusions.title', { count: exclusions.length })}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('cisHardeningCisBaselineForm.exclusions.hint')}</p>
              <p className="mt-1 max-h-32 overflow-y-auto wrap-break-word font-mono text-xs">{exclusions.join(', ')}</p>
            </div>
          )}

          </fieldset>

          {error && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={requestClose}
              disabled={saving}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('cisHardeningCisBaselineForm.actions.cancel')}
            </button>
            <button
              type="submit"
              disabled={saving || orgChoiceMissing}
              title={orgChoiceMissing ? t('common:layout.orgRequired.title') : undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {t('cisHardeningCisBaselineForm.actions.saving')}
                </>
              ) : (
                t('cisHardeningCisBaselineForm.actions.save')
              )}
            </button>
          </div>
        </form>
      </Drawer>
      {discardDialog}
    </>
  );
}

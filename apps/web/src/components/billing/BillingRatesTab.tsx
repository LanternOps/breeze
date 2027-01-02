import type { SaveProfileInput } from '@breeze/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { ActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { currencyLabel, currencyOptions } from '../../lib/currencies';
import { showToast } from '../shared/Toast';
import { Drawer } from '../shared/Drawer';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { useUnsavedForm } from '../settings/unsavedForms';
import { ErrorState } from '../shared/states/ErrorState';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import WorkTypesCard, { type WorkTypesCardHandle } from '../settings/WorkTypesCard';
import type { WorkTypeOption } from '../shared/WorkTypeSelect';
import BillingProfileStateDialog from './BillingProfileStateDialog';
import { BillingProfileUsage, useBillingProfileUsage } from './billingProfileUsage';
import AiUsagePricingFields from './AiUsagePricingFields';
import { aiUsageRequestFields, normalizeAiUsage, validateAiUsage, type AiModelChoice, type AiRateDraft } from './aiUsagePricing';
import { useAiUsageSummary } from './useAiUsageSummary';

type Coverage = 'billable' | 'included' | 'non_billable';
interface Rule { workTypeId: string; coverage: Coverage; hourlyRate: string | null; minimumMinutes: number | null; notes?: string | null }
interface Profile {
  id: string; name: string; notes: string | null; currencyCode: string; isDefault: boolean; isActive: boolean;
  baseCoverage: Coverage; baseHourlyRate: string | null; baseMinimumMinutes: number | null;
  roundingIncrementMinutes: number | null; rules: Rule[];
  aiCoverage: Coverage; aiMarkupPercent: string | null; aiRates: AiRateDraft[];
}
const inputClass = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const buttonClass = 'rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-disabled:opacity-50';
const unauthorized = () => void navigateTo(loginPathWithNext(), { replace: true });
const metadata = (p: Profile) => ({ name: p.name.trim(), notes: p.notes, currencyCode: p.currencyCode, roundingIncrementMinutes: p.roundingIncrementMinutes, baseCoverage: p.baseCoverage, baseHourlyRate: p.baseHourlyRate, baseMinimumMinutes: p.baseMinimumMinutes, ...aiUsageRequestFields(p) });

// Taking a rule out and putting it back moves it to the end, which is no change.
const formKey = ({ rules, ...profile }: Profile) => JSON.stringify([profile, rules
  .map((rule) => [rule.workTypeId, rule.coverage, rule.hourlyRate, rule.minimumMinutes, rule.notes ?? null])
  .sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);

/** Who uses a profile, read when its menu is opened. */
function ProfileMenuUsage({ profile }: { profile: Profile }) {
  const { t } = useTranslation('billing');
  const state = useBillingProfileUsage(profile.id);
  return <div className="max-w-xs space-y-1 font-normal text-muted-foreground" data-testid={`billing-profile-usage-${profile.id}`}>
    <BillingProfileUsage state={state} label={t('rates.actions')} failedText={t('rates.usageFailed')}
      lead={(count) => t('rates.usedBy', { count })} errorTestId={`billing-profile-usage-error-${profile.id}`} />
    {profile.isDefault && <p className="text-xs">{t('rates.usageDefault', { currency: profile.currencyCode })}</p>}
  </div>;
}

/** The profile drawer saves its metadata, base pricing and rules atomically. */
export default function BillingRatesTab({ currencyCode = 'USD' }: { currencyCode?: string }) {
  const { t, i18n } = useTranslation('billing');
  // Every write route needs billing_profiles:write AND partner-wide access
  // (partnerWideWrite -> canManagePartnerWidePolicies). Read the API's answer from
  // /users/me rather than re-deriving it; absent (stale session) is treated as
  // capable - the server still enforces and the 403 toast is the backstop (#7597).
  const { can } = usePermissions();
  const hasWriteGrant = can('billing_profiles', 'write');
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const canWrite = hasWriteGrant && canManagePartnerWide;
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [workTypes, setWorkTypes] = useState<WorkTypeOption[]>([]);
  /** No work types were ever read, so the table has no columns for them. */
  const [workTypesFailed, setWorkTypesFailed] = useState(false);
  /** The profiles were read at least once: a later read takes no rows away, also when it fails. */
  const [everRead, setEverRead] = useState(false);
  /** Reads that failed since the last answer; each is said anew. */
  const [failed, setFailed] = useState(0);
  const [busy, setBusy] = useState(false);
  // After a read that failed the rows can be older than what was just saved: a form
  // filled from one would save the old values again. The notice above has the Retry.
  const held = busy || failed > 0;
  const [draft, setDraft] = useState<Profile | null>(null);
  // The drawer's form as it was opened.
  const [opened, setOpened] = useState<string | null>(null);
  const dirty = draft !== null && formKey(draft) !== opened;
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy, onClose: () => setDraft(null) });
  const [original, setOriginal] = useState<Profile | null>(null);
  const [cloneId, setCloneId] = useState<string | null>(null);
  // The profile whose archive or restore is asked about.
  const [switching, setSwitching] = useState<Profile | null>(null);
  const [menuOpen, setMenuOpen] = useState<Record<string, boolean>>({});
  const workTypeManager = useRef<WorkTypesCardHandle>(null);
  const activeTypes = workTypes.filter(type => type.isActive);
  const aiSummary = useAiUsageSummary();
  const [choices, setChoices] = useState<AiModelChoice[]>([]);
  const [choicesFailed, setChoicesFailed] = useState(false);
  const aiValid = !draft || cloneId !== null || validateAiUsage(draft).valid;
  const aiDrawerOpen = draft !== null && cloneId === null;
  useEffect(() => {
    if (!aiDrawerOpen) return;
    let cancelled = false;
    setChoicesFailed(false);
    void (async () => {
      try {
        const response = await fetchWithAuth('/billing-profiles/ai-model-choices');
        if (response.status === 401) return unauthorized();
        if (!response.ok) throw new Error('Model choices unavailable');
        const data = await response.json();
        if (!Array.isArray(data.choices)) throw new Error('Invalid model choices response');
        if (!cancelled) setChoices(data.choices);
      } catch { if (!cancelled) { setChoices([]); setChoicesFailed(true); } }
    })();
    return () => { cancelled = true; };
  }, [aiDrawerOpen]);
  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    try {
      const response = await fetchWithAuth('/billing-profiles');
      if (read !== readRef.current) return;
      if (response.status === 401) return unauthorized();
      if (!response.ok) throw new Error('Billing profiles unavailable');
      const data = await response.json();
      if (!Array.isArray(data.profiles)) throw new Error('Invalid billing profiles response');
      if (read !== readRef.current) return;
      setProfiles(data.profiles.map((p: Profile) => ({ ...p, ...normalizeAiUsage(p) })));
      setFailed(0); setEverRead(true);
    } catch { if (read === readRef.current) setFailed(count => count + 1); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const acceptWorkTypes = useCallback((types: WorkTypeOption[]) => { setWorkTypes(types); setWorkTypesFailed(false); }, []);
  const openForm = (source: Profile | null, form: Profile) => {
    setOriginal(source); setDraft(form); setOpened(formKey(form));
  };
  const edit = (p: Profile, clone = false) => {
    if (held) return;
    openForm(p, { ...p, name: clone ? '' : p.name, rules: p.rules.map(rule => ({ ...rule })), aiRates: p.aiRates.map(rate => ({ ...rate })) });
    setCloneId(clone ? p.id : null);
  };
  const create = () => {
    if (busy) return;
    setCloneId(null);
    openForm(null, { id: '', name: '', notes: null, currencyCode, isDefault: false, isActive: true, baseCoverage: 'billable', baseHourlyRate: null, baseMinimumMinutes: null, roundingIncrementMinutes: null, rules: [], aiCoverage: 'non_billable', aiMarkupPercent: null, aiRates: [] });
  };
  const request = (url: string, method: string, body?: unknown, successMessage = t('rates.saved')) => runAction<{ profile: Profile }>({
    request: () => fetchWithAuth(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    errorFallback: t('rates.saveError'), successMessage, onUnauthorized: unauthorized,
  });
  const catchAction = (err: unknown) => {
    if (err instanceof ActionError && err.status === 401) return;
    if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('rates.saveError') });
  };
  const saveButton = useRef<HTMLButtonElement>(null);
  async function save() {
    if (!canWrite || !draft || busy || !aiValid) return;
    // Sent with Enter from a field: the fields go off while it saves and would drop the focus.
    saveButton.current?.focus();
    setBusy(true);
    try {
      if (cloneId) {
        await request(`/billing-profiles/${cloneId}/clone`, 'POST', { name: draft.name.trim() });
      } else {
        const body: SaveProfileInput = { ...metadata(draft), rows: draft.rules.map(({ workTypeId, coverage, hourlyRate, minimumMinutes, notes }) => ({ workTypeId, coverage, hourlyRate, minimumMinutes, ...(notes === undefined ? {} : { notes }) })) };
        await request(draft.id ? `/billing-profiles/${draft.id}/save` : '/billing-profiles', draft.id ? 'PUT' : 'POST', body);
      }
      setDraft(null); await load();
    } catch (err) {
      catchAction(err);
    } finally { setBusy(false); }
  }
  async function rowAction(p: Profile, action: 'default' | 'archive' | 'restore') {
    if (!canWrite || held || (action === 'default' && p.isDefault)) return;
    setBusy(true);
    try {
      const url = `/billing-profiles/${p.id}`;
      if (action === 'archive') await request(url, 'DELETE', undefined, t('rates.archived', { name: p.name }));
      else if (action === 'restore') await request(url, 'PATCH', { isActive: true }, t('rates.restored', { name: p.name }));
      else await request(url, 'PATCH', { isDefault: true }, t('rates.defaultSet', { name: p.name, currency: p.currencyCode }));
      await load();
    } catch (err) { catchAction(err); } finally { setBusy(false); }
  }
  function outcome(coverage: Coverage, rate: string | null, minimum: number | null, currency: string) {
    if (coverage === 'included') return t('rates.included');
    if (coverage === 'non_billable') return t('rates.nonBillable');
    const price = rate === null ? t('rates.noRate') : t('rates.billableAt', { rate: new Intl.NumberFormat(i18n.language, { style: 'currency', currency }).format(Number(rate)) });
    return minimum ? `${price} · ${t('rates.minimumSummary', { minutes: minimum })}` : price;
  }
  function updateRule(id: string, update: Partial<Rule> | null) {
    if (!draft) return;
    if (id === 'base') {
      if (!update) return;
      setDraft({ ...draft, baseCoverage: update.coverage ?? draft.baseCoverage,
        baseHourlyRate: 'hourlyRate' in update ? update.hourlyRate! : draft.baseHourlyRate,
        baseMinimumMinutes: 'minimumMinutes' in update ? update.minimumMinutes! : draft.baseMinimumMinutes });
      return;
    }
    const old = draft.rules.find(rule => rule.workTypeId === id);
    const rules = draft.rules.filter(rule => rule.workTypeId !== id);
    if (update) rules.push({ workTypeId: id, coverage: draft.baseCoverage, hourlyRate: draft.baseHourlyRate, minimumMinutes: draft.baseMinimumMinutes, ...old, ...update });
    setDraft({ ...draft, rules });
  }
  function ruleEditor(id: string, name: string) {
    if (!draft) return null;
    const rule = id === 'base' ? { coverage: draft.baseCoverage, hourlyRate: draft.baseHourlyRate, minimumMinutes: draft.baseMinimumMinutes } : draft.rules.find(row => row.workTypeId === id);
    return <fieldset key={id} className="space-y-3 border-t pt-4">
      <legend className="pt-4 text-sm font-semibold">{name}</legend>
      <label className="block text-sm">{t('rates.coverage')}
        <select className={inputClass} data-testid={`billing-coverage-${id}`} value={rule?.coverage ?? 'inherit'} onChange={event => {
          const value = event.target.value;
          updateRule(id, value === 'inherit' ? null : { coverage: value as Coverage, ...(value !== 'billable' ? { hourlyRate: null, minimumMinutes: null } : {}) });
        }}>
          {id !== 'base' && <option value="inherit">{t('rates.inherits')}</option>}
          <option value="billable">{t('rates.billable')}</option><option value="included">{t('rates.included')}</option><option value="non_billable">{t('rates.nonBillable')}</option>
        </select>
      </label>
      {rule?.coverage === 'billable' && <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">{t('rates.hourlyRate')}<input data-testid={`billing-rate-${id}`} className={inputClass} type="number" min="0" max="99999999.99" step="0.01" value={rule.hourlyRate ?? ''} onChange={event => updateRule(id, { hourlyRate: event.target.value || null })} /></label>
        <label className="text-sm">{t('rates.minimum')}<input data-testid={`billing-minimum-${id}`} className={inputClass} type="number" min="0" max="2147483647" step="1" value={rule.minimumMinutes ?? ''} onChange={event => updateRule(id, { minimumMinutes: event.target.value === '' ? null : Number(event.target.value) })} /></label>
      </div>}
    </fieldset>;
  }
  const list = useRef<HTMLDivElement>(null);
  useListFocus(list, t('rates.title'));
  return <section className="rounded-lg border bg-card p-6" data-testid="billing-rates-tab">
    <div ref={list}>
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-lg font-semibold">{t('rates.title')}</h2><p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('rates.description')}</p></div>
      <button className={buttonClass} data-testid="billing-profile-create" disabled={!canWrite} aria-disabled={busy} onClick={create}>{t('rates.create')}</button></div>
    {!canWrite && <p className="mt-4 rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid="billing-rates-readonly">{hasWriteGrant ? t('rates.readOnlyNoPartnerWideNotice') : t('rates.readOnlyNotice')}</p>}
    {failed > 0 && <div className="mt-4">
      <ReadFailed variant="warning" message={<span key={failed}>{everRead ? t('common:stateParts.error.refreshFailed') : t('rates.loadError')}</span>} onRetry={load} testId="billing-rates-load-error" retryTestId="billing-rates-retry" />
    </div>}
    {!everRead ? failed === 0 && <p role="status" className="mt-4 text-sm">{t('common:states.loading')}</p> : profiles.filter(p => p.isActive).length === 0 ? <p className="mt-4 text-sm text-muted-foreground">{t('rates.empty')}</p> : <div className="mt-5 overflow-x-auto">
      {workTypesFailed && <div className="mb-3"><ErrorState size="sm" testId="billing-rates-work-types-missing" title={t('rates.workTypesMissing')} onRetry={() => void workTypeManager.current?.reload()} /></div>}
      <table className="w-full text-left text-sm"><thead className="border-b text-muted-foreground"><tr>
        <th scope="col" className="p-3">{t('rates.profile')}</th><th scope="col" className="p-3">{t('rates.allOtherWork')}</th>
        {activeTypes.map(type => <th key={type.id} scope="col" className="p-3">{!canWrite ? type.name : <details><summary className="cursor-pointer rounded py-2 focus-visible:ring-2 focus-visible:ring-ring" data-testid={`billing-work-type-menu-${type.id}`}>{type.name}</summary><div className="flex flex-col gap-2 py-2">
          <button type="button" className={buttonClass} data-testid={`billing-work-type-rename-${type.id}`} onClick={() => workTypeManager.current?.rename(type.id)}>{t('settings:workTypes.rename')}</button>
          <button type="button" className={buttonClass} data-testid={`billing-work-type-archive-${type.id}`} onClick={() => workTypeManager.current?.archive(type.id)}>{t('settings:workTypes.archive')}</button>
          <button type="button" className={buttonClass} data-testid={`billing-work-type-add-${type.id}`} onClick={() => workTypeManager.current?.add()}>{t('settings:workTypes.create')}</button>
        </div></details>}</th>)}
        <th scope="col" className="p-3" data-testid="billing-ai-column-header">{t('rates.ai.column')}</th>
        {canWrite && <th scope="col" className="p-3">{t('rates.actions')}</th>}
      </tr></thead><tbody className="divide-y">{profiles.filter(p => p.isActive).map(p => <tr key={p.id} data-testid={`billing-profile-row-${p.id}`} data-focus-row={p.id}>
        <th scope="row" className="p-3"><button className="text-left font-medium hover:underline" data-testid={`billing-profile-edit-${p.id}`} data-focus-first="" aria-disabled={held} onClick={() => edit(p)}>{p.name}</button>{p.isDefault && <span className="ml-2 rounded bg-muted px-2 py-1 text-xs font-normal">{t('rates.default')}</span>}<p className="mt-1 text-xs font-normal text-muted-foreground">{p.currencyCode}{p.roundingIncrementMinutes ? ` · ${t('rates.roundingSummary', { minutes: p.roundingIncrementMinutes })}` : ''}</p></th>
        <td className="p-3"><button className={buttonClass} data-testid={`billing-cell-${p.id}-base`} aria-disabled={held} onClick={() => edit(p)}>{outcome(p.baseCoverage, p.baseHourlyRate, p.baseMinimumMinutes, p.currencyCode)}</button></td>
        {activeTypes.map(type => { const rule = p.rules.find(row => row.workTypeId === type.id); return <td key={type.id} className="p-3"><button className={buttonClass} data-testid={`billing-cell-${p.id}-${type.id}`} aria-disabled={held} onClick={() => edit(p)}>{rule ? outcome(rule.coverage, rule.hourlyRate, rule.minimumMinutes, p.currencyCode) : <>{outcome(p.baseCoverage, p.baseHourlyRate, p.baseMinimumMinutes, p.currencyCode)}<span className="mt-1 block text-xs font-normal text-muted-foreground">{t('rates.inherits')}</span></>}</button></td>; })}
        <td className="p-3"><button className={buttonClass} data-testid={`billing-ai-cell-${p.id}`} aria-disabled={held} onClick={() => edit(p)}>{aiSummary(p)}</button></td>
        {canWrite && <td className="p-3"><details onToggle={event => { const { open } = event.currentTarget; setMenuOpen(current => ({ ...current, [p.id]: open })); }}><summary className="cursor-pointer rounded px-2 py-2 focus-visible:ring-2 focus-visible:ring-ring" data-testid={`billing-profile-menu-${p.id}`}>{t('rates.actions')}</summary><div className="flex min-w-40 flex-col gap-2 py-2">
          <button className={buttonClass} data-testid={`billing-profile-clone-${p.id}`} aria-disabled={held} onClick={() => edit(p, true)}>{t('rates.clone')}</button>
          <button className={buttonClass} data-testid={`billing-profile-default-${p.id}`} aria-disabled={held || p.isDefault} onClick={() => void rowAction(p, 'default')}>{t('rates.setDefault')}</button>
          <button className={buttonClass} data-testid={`billing-profile-archive-${p.id}`} disabled={p.isDefault} aria-disabled={held} aria-describedby={p.isDefault ? `billing-profile-no-archive-${p.id}` : undefined} onClick={() => { if (!held) setSwitching(p); }}>{t('rates.archive')}</button>
          {p.isDefault && <p id={`billing-profile-no-archive-${p.id}`} className="max-w-xs text-xs font-normal text-muted-foreground">{t('rates.defaultNoArchive', { currency: p.currencyCode })}</p>}
          {menuOpen[p.id] && <ProfileMenuUsage profile={p} />}
        </div></details></td>}
      </tr>)}</tbody></table>
    </div>}
    {profiles.some(p => !p.isActive) && <details className="mt-4 text-sm" data-testid="billing-profiles-archived">
      <summary className="cursor-pointer rounded py-2 font-medium focus-visible:ring-2 focus-visible:ring-ring">{t('rates.archivedTitle')}</summary>
      <ul className="divide-y">{profiles.filter(p => !p.isActive).map(p => <li key={p.id} data-focus-row={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
        <span className="min-w-0 break-words">{p.name} <span className="text-xs text-muted-foreground">{p.currencyCode}</span></span>
        {canWrite && <button type="button" className={buttonClass} data-testid={`billing-profile-restore-${p.id}`} aria-label={t('rates.restoreNamed', { name: p.name })} aria-disabled={held} onClick={() => { if (!held) setSwitching(p); }}>{t('rates.restore')}</button>}
      </li>)}</ul>
    </details>}
    </div>
    {switching && <BillingProfileStateDialog profile={switching} onClose={() => setSwitching(null)}
      onConfirm={() => { setSwitching(null); void rowAction(switching, switching.isActive ? 'archive' : 'restore'); }} />}
    <WorkTypesCard ref={workTypeManager} onLoad={acceptWorkTypes} onLoadFailed={setWorkTypesFailed} readOnly={!canWrite} />
    <Drawer open={draft !== null} onClose={requestClose} title={cloneId ? t('rates.clone') : draft?.id ? t('rates.edit') : t('rates.create')} closeDisabled={busy} dataTestId="billing-profile-drawer" width="max-w-xl">
      {draft && <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="flex-1 overflow-y-auto px-5 py-4" data-testid="billing-profile-drawer-body">
        <fieldset disabled={busy || !canWrite} className="space-y-4">
          <label className="block text-sm">{t('rates.name')}<input required maxLength={120} data-testid="billing-profile-name" className={inputClass} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
          {!cloneId && <><div className="grid grid-cols-2 gap-3">
            <label className="text-sm">{t('rates.currency')}<select className={inputClass} data-testid="billing-profile-currency" disabled={!!original && !!draft.id && (original.isDefault || original.baseHourlyRate !== null || original.rules.some(row => row.hourlyRate !== null))} value={draft.currencyCode} onChange={event => setDraft({ ...draft, currencyCode: event.target.value })}>{currencyOptions(draft.currencyCode).map(code => <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>)}</select></label>
            <label className="text-sm">{t('rates.rounding')}<input data-testid="billing-profile-rounding" className={inputClass} type="number" min="1" max="480" step="1" value={draft.roundingIncrementMinutes ?? ''} onChange={event => setDraft({ ...draft, roundingIncrementMinutes: event.target.value === '' ? null : Number(event.target.value) })} /></label>
          </div><p className="text-xs text-muted-foreground">{t('rates.currencyHelp')}</p>
          <label className="block text-sm">{t('rates.notes')}<textarea className={inputClass} data-testid="billing-profile-notes" maxLength={4000} value={draft.notes ?? ''} onChange={event => setDraft({ ...draft, notes: event.target.value || null })} /></label>
          {ruleEditor('base', t('rates.allOtherWork'))}{activeTypes.map(type => ruleEditor(type.id, type.name))}
          <AiUsagePricingFields value={draft} currencyCode={draft.currencyCode} choices={choices} choicesUnavailable={choicesFailed} disabled={busy || !canWrite}
            onChange={ai => setDraft({ ...draft, ...ai })} /></>}
        </fieldset>
        </div>
        <div className="flex justify-end gap-2 border-t px-5 py-4" data-testid="billing-profile-drawer-footer"><button type="button" className={buttonClass} data-testid="billing-profile-cancel" disabled={busy} onClick={requestClose}>{t('common:actions.cancel')}</button>{canWrite && <button ref={saveButton} type="submit" className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50 aria-disabled:opacity-50" data-testid="billing-profile-save" aria-disabled={busy} disabled={!draft.name.trim() || !aiValid}>{busy ? t('common:states.saving') : t('common:actions.save')}</button>}</div>
      </form>}
    </Drawer>
    {discardDialog}
  </section>;
}

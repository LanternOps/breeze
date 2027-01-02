import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { OrgCombobox, type OrgComboboxOption } from '../billing/shared/OrgCombobox';
import { FilterToggle } from '../shared/FilterToggle';
import { showToast } from '../shared/Toast';
import { PARTNER_WIDE, readImport, type ImportSourceDetail, type Preflight } from './ticketImportApi';
import { lastPreflightFailed, runPreflight } from './PreflightStep';
import { useUnsavedForm } from '../settings/unsavedForms';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { ImportReadFailed, Notice, Panel, buttonPrimary, buttonSecondary, importFriendly, inputClass, labelClass } from './importUi';
import { usePartnerOrgs } from './usePartnerOrgs';

/**
 * Step 3, Mappings (#8313 W6; spec 2026-10-19 §5.11 step 3, §5.13, §6.3,
 * §6.4): each source org to a Breeze org or "skip", one optional fallback
 * org, groups to categories (default none), priorities, states and the
 * module options, among them "Create missing requester contacts" (off by
 * default) with its optional "only for tickets updated since".
 *
 * Saved with PUT /sources/:id/mappings, which replaces the maps and the
 * options; owner-only, and refused while a run is active. The options form is
 * Zammad's (the only module); its option names are the module's schema
 * (services/ticketImport/modules/zammad/options.ts).
 */
type Props = {
  source: ImportSourceDetail;
  preflight: Preflight | null;
  onPreflight: (result: Preflight) => void;
  onSaved: () => void;
  onContinue: () => void;
};

export const TARGET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type TargetPriority = (typeof TARGET_PRIORITIES)[number];
export const TARGET_STATUSES = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] as const;
type TargetStatus = (typeof TARGET_STATUSES)[number];

/** The module's default for a priority with no entry (§6.3): by its seeded name, anything else normal. */
export function defaultPriority(name: string): TargetPriority {
  const n = name.toLowerCase();
  if (/\blow\b/.test(n)) return 'low';
  if (/\bhigh\b/.test(n)) return 'high';
  return 'normal';
}

type Form = {
  orgs: Record<string, string>; // source org key -> org id, '' = skip
  /** Saved maps of source orgs the catalog no longer lists, by key, with their saved name: kept unless removed. */
  goneOrgs: Record<string, string>;
  fallbackOrgId: string;
  categories: Record<string, string>; // source group key -> category id, '' = none
  priorities: Record<string, TargetPriority>;
  states: Record<string, TargetStatus | ''>; // '' = by state type
  systemArticles: 'skip' | 'internal_note';
  timeAccountingNote: boolean;
  timeUnitLabel: string;
  createRequesterContacts: boolean;
  createRequesterContactsUpdatedSince: string;
};

function initialForm(source: ImportSourceDetail, preflight: Preflight, orgs: Array<{ id: string; name: string }>): Form {
  const opts = source.options as Record<string, unknown>;
  const savedOrgs = source.mappings.orgs;
  const byName = new Map(orgs.map((o) => [o.name.trim().toLowerCase(), o.id]));
  const orgMap: Record<string, string> = {};
  for (const entry of preflight.catalog.orgs) {
    const saved = savedOrgs.find((m) => m.sourceOrgKey === entry.key);
    // With nothing saved yet, an org whose name matches exactly is suggested.
    orgMap[entry.key] = saved ? saved.orgId : savedOrgs.length === 0 ? (byName.get(entry.name.trim().toLowerCase()) ?? '') : '';
  }
  // A saved map of an org the source no longer lists (deleted, or hidden from
  // the token) is kept: its tickets may still be in the ledger.
  const goneOrgs: Record<string, string> = {};
  const listed = new Set(preflight.catalog.orgs.map((o) => o.key));
  for (const saved of savedOrgs) {
    if (saved.sourceOrgKey === null || listed.has(saved.sourceOrgKey)) continue;
    orgMap[saved.sourceOrgKey] = saved.orgId;
    goneOrgs[saved.sourceOrgKey] = saved.sourceOrgName ?? saved.sourceOrgKey;
  }
  const categories: Record<string, string> = {};
  for (const group of preflight.catalog.groups) {
    categories[group.key] = source.mappings.categories.find((m) => m.sourceGroupKey === group.key)?.categoryId ?? '';
  }
  const savedPriorities = (opts.priorityMap ?? {}) as Record<string, TargetPriority>;
  const priorities: Record<string, TargetPriority> = {};
  for (const p of preflight.catalog.priorities) priorities[p.key] = savedPriorities[p.key] ?? defaultPriority(p.name);
  const savedStates = (opts.stateMap ?? {}) as Record<string, { status: TargetStatus }>;
  const states: Record<string, TargetStatus | ''> = {};
  for (const s of preflight.catalog.states) states[s.key] = savedStates[s.key]?.status ?? '';
  return {
    orgs: orgMap,
    goneOrgs,
    fallbackOrgId: savedOrgs.find((m) => m.sourceOrgKey === null)?.orgId ?? '',
    categories,
    priorities,
    states,
    systemArticles: opts.systemArticles === 'internal_note' ? 'internal_note' : 'skip',
    timeAccountingNote: opts.timeAccountingNote !== false,
    timeUnitLabel: typeof opts.timeUnitLabel === 'string' ? opts.timeUnitLabel : 'minutes',
    createRequesterContacts: opts.createRequesterContacts === true,
    createRequesterContactsUpdatedSince: typeof opts.createRequesterContactsUpdatedSince === 'string' ? opts.createRequesterContactsUpdatedSince : '',
  };
}

/** What is stored of the mappings, to see whether it changed. */
const storedMappings = ({ mappings, options }: ImportSourceDetail): string => JSON.stringify([mappings, options]);

/** `next`, a newly read form, with the choices of `current` wherever both have the row. */
function withChoices(next: Form, current: Form): Form {
  const rows = <V,>(read: Record<string, V>, chosen: Record<string, V>) =>
    Object.fromEntries(Object.entries(read).map(([key, value]) => [key, Object.hasOwn(chosen, key) ? chosen[key]! : value]));
  return {
    ...current,
    goneOrgs: next.goneOrgs,
    orgs: rows(next.orgs, current.orgs),
    categories: rows(next.categories, current.categories),
    priorities: rows(next.priorities, current.priorities),
    states: rows(next.states, current.states),
  };
}

/** The PUT body: every map row and the whole options object (the route replaces both). */
export function mappingsBody(source: ImportSourceDetail, preflight: Preflight, form: Form) {
  const orgName = new Map(preflight.catalog.orgs.map((o) => [o.key, o.name]));
  const groupName = new Map(preflight.catalog.groups.map((g) => [g.key, g.name]));
  const stateName = new Map(preflight.catalog.states.map((s) => [s.key, s.name]));
  const orgs: Array<{ sourceOrgKey: string | null; sourceOrgName: string | null; orgId: string }> = Object.entries(form.orgs)
    .filter(([, orgId]) => orgId !== '')
    .map(([key, orgId]) => ({ sourceOrgKey: key, sourceOrgName: (orgName.get(key) ?? form.goneOrgs[key] ?? '').slice(0, 255) || null, orgId }));
  if (form.fallbackOrgId) orgs.push({ sourceOrgKey: null, sourceOrgName: null, orgId: form.fallbackOrgId });
  const categories = Object.entries(form.categories)
    .filter(([, categoryId]) => categoryId !== '')
    .map(([key, categoryId]) => ({ sourceGroupKey: key, sourceGroupName: (groupName.get(key) ?? '').slice(0, 255) || null, categoryId }));
  const stateMap: Record<string, { status: TargetStatus; name?: string }> = {};
  for (const [key, status] of Object.entries(form.states)) {
    if (!status) continue;
    // eslint-disable-next-line no-control-regex
    const name = (stateName.get(key) ?? '').replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 255);
    stateMap[key] = name ? { status, name } : { status };
  }
  const options: Record<string, unknown> = {
    ...source.options,
    priorityMap: form.priorities,
    stateMap,
    systemArticles: form.systemArticles,
    timeAccountingNote: form.timeAccountingNote,
    timeUnitLabel: form.timeUnitLabel.trim() || 'minutes',
    createRequesterContacts: form.createRequesterContacts,
  };
  if (form.createRequesterContacts && form.createRequesterContactsUpdatedSince) {
    options.createRequesterContactsUpdatedSince = form.createRequesterContactsUpdatedSince;
  } else {
    delete options.createRequesterContactsUpdatedSince;
  }
  return { orgs, categories, options };
}

/** The list of a row opens below it, inside the box that scrolls: the row goes to the top of the box, so that the list has room. */
const showWholeList = (event: FocusEvent<HTMLDivElement>) => {
  const row = event.currentTarget, box = row.parentElement;
  if (event.target instanceof HTMLInputElement && box) box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top;
};

export default function MappingsStep({ source, preflight, onPreflight, onSaved, onContinue }: Props) {
  const { t } = useTranslation('ticketImport');
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const isOwner = userId !== null && source.ownerUserId === userId;
  const locked = source.activeRunId !== null;
  const { orgs, nameOf: orgNameOf } = usePartnerOrgs();
  /** Null until they were read: without them no group can be mapped. */
  const [categories, setCategories] = useState<Array<{ id: string; name: string }> | null>(null);
  const [categoriesError, setCategoriesError] = useState<LoadError | null>(null);
  const categoriesSeq = useRef(0);
  const [form, setForm] = useState<Form | null>(null);
  /** The form as it was read or last saved: any difference is not saved yet. */
  const [saved, setSaved] = useState<Form | null>(null);
  const dirty = form !== null && JSON.stringify(form) !== JSON.stringify(saved);
  useUnsavedForm(dirty);
  /** The search as typed, and the source organizations it found when it was typed: choosing one does not move its row. */
  const [orgSearch, setOrgSearch] = useState('');
  const [onlyUnmapped, setOnlyUnmapped] = useState(false);
  // The rows of the search and the switch as they were asked for: one whose organization is being chosen stays.
  const [foundOrgs, setFoundOrgs] = useState<ReadonlySet<string> | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadCategories = useCallback(async () => {
    const seq = ++categoriesSeq.current;
    try {
      const { data } = await readImport<Array<{ id: string; name: string; isActive?: boolean }>>('/ticket-categories');
      if (seq !== categoriesSeq.current) return;
      setCategories(data.filter((c) => c.isActive !== false));
      setCategoriesError(null);
    } catch (err) {
      if (seq === categoriesSeq.current) setCategoriesError(loadErrorFromThrown(err));
    }
  }, []);
  useEffect(() => { void loadCategories(); }, [loadCategories]);
  const seededFor = useRef<{ sourceId: string; preflight: Preflight } | null>(null);
  /** The stored mappings that the form was made from, or that it saved itself. */
  const base = useRef('');
  const stored = storedMappings(source);
  /** Somebody else changed them since, under choices that are not saved. */
  const [replaced, setReplaced] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  /** Which organizations are listed: for a new search, the switch or other stored mappings, not for a choice, so a row stays while it is chosen. */
  const narrowOrgs = (text: string, unmapped: boolean, { catalog }: Preflight, { orgs: mappedTo }: Form) => {
    setOrgSearch(text);
    setOnlyUnmapped(unmapped);
    const wanted = text.trim().toLowerCase();
    const nameOf = new Map(orgs.map((o) => [o.id, o.name]));
    const matches = (name: string | undefined) => name?.toLowerCase().includes(wanted) ?? false;
    setFoundOrgs(wanted === '' && !unmapped ? null : new Set(catalog.orgs
      .filter((entry) => !(unmapped && mappedTo[entry.key]))
      .filter((entry) => wanted === '' || matches(entry.name) || matches(nameOf.get(mappedTo[entry.key] ?? '')))
      .map((entry) => entry.key)));
  };

  useEffect(() => {
    if (!preflight) return;
    // Choices that are not saved outlive a source, organizations or a catalog that are read again.
    const keep = dirty && seededFor.current?.sourceId === source.id;
    if (!keep) base.current = stored;
    setReplaced(base.current !== stored);
    if (keep && seededFor.current?.preflight === preflight) return;
    seededFor.current = { sourceId: source.id, preflight };
    const next = initialForm(source, preflight, orgs);
    const shown = keep && form ? withChoices(next, form) : next;
    setForm(shown);
    setSaved(next);
    narrowOrgs(orgSearch, onlyUnmapped, preflight, shown);
    // Re-seed only when the source or its catalog changes, not on every org-store refresh.
  }, [source.id, source.updatedAt, stored, preflight, orgs.length]);

  const loadCatalog = async () => {
    setLoadingCatalog(true);
    const result = await runPreflight(source.id, t);
    setLoadingCatalog(false);
    if (result) onPreflight(result);
  };
  // The catalog is not stored, so a reload arrives without it: read it once by itself. After a failure only the button does.
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (preflight || !source.hasCredentials || askedFor.current === source.id) return;
    askedFor.current = source.id;
    if (lastPreflightFailed(source.id)) return;
    void loadCatalog();
  }, [preflight, source.id, source.hasCredentials]);

  const mappedCount = useMemo(() => (form ? Object.entries(form.orgs).filter(([key, orgId]) => orgId && !(key in form.goneOrgs)).length : 0), [form]);
  const editable = isOwner && !locked;

  if (!preflight || !form) {
    return (
      <Panel title={t('mappings.title')} testId="ticket-import-mappings">
        <Notice testId="ticket-import-mappings-needs-preflight">
          {source.hasCredentials ? t('mappings.needsPreflight') : t('preflight.revoked')}
        </Notice>
        <button type="button" className={`${buttonPrimary} mt-3`} onClick={() => void loadCatalog()}
          disabled={loadingCatalog || !source.hasCredentials} data-testid="ticket-import-mappings-load">
          {loadingCatalog ? t('preflight.running') : t('preflight.run')}
        </button>
      </Panel>
    );
  }

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => (f ? { ...f, [key]: value } : f));
  const setIn = (key: 'orgs' | 'categories' | 'priorities' | 'states', sub: string, value: string) =>
    setForm((f) => (f ? { ...f, [key]: { ...f[key], [sub]: value } } : f));

  // Saved before the categories are known, every group would import without one
  // unnoticed. A refusal does not pass: the notice says what is saved then.
  const awaitingCategories = preflight.catalog.groups.length > 0 && categories === null && categoriesError?.kind !== 'forbidden';

  const loadStored = () => {
    const next = initialForm(source, preflight, orgs);
    base.current = stored;
    setReplaced(false);
    setForm(next);
    setSaved(next);
    narrowOrgs(orgSearch, onlyUnmapped, preflight, next);
    // The button that was pressed is gone.
    saveButton.current?.focus();
  };

  const save = async (andContinue: boolean) => {
    if (!editable || awaitingCategories) return;
    setSaving(true);
    try {
      const { data } = await runAction<{ data: ImportSourceDetail }>({
        request: () => fetchWithAuth(`/ticket-imports/sources/${source.id}/mappings`, {
          ...PARTNER_WIDE,
          method: 'PUT',
          body: JSON.stringify(mappingsBody(source, preflight, form)),
        }),
        errorFallback: t('mappings.saveFailed'),
        friendly: importFriendly(t),
        successMessage: t('mappings.saved'),
      });
      setSaved(form);
      base.current = storedMappings(data);
      setReplaced(false);
      onSaved();
      // Not when the person has gone elsewhere meanwhile.
      if (andContinue && mounted.current) onContinue();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('mappings.saveFailed') });
    } finally {
      setSaving(false);
    }
  };

  const shownOrgs = foundOrgs ? preflight.catalog.orgs.filter((entry) => foundOrgs.has(entry.key)) : preflight.catalog.orgs;

  /** One source organization: its name, whole, and the organization it goes to. `none` is the choice of no organization. */
  const orgRow = (key: string, name: string, none: string) => {
    const value = form.orgs[key] ?? '';
    const options: OrgComboboxOption[] = [{ id: '', name: none }, ...orgs];
    // A saved one that may not be chosen (any more): an inactive one still has its name.
    if (!options.some((o) => o.id === value)) options.push({ id: value, name: orgNameOf(value) === value ? t('mappings.unknownOrg') : orgNameOf(value) });
    return (
      <div key={key} onFocus={showWholeList} className="grid grid-cols-1 items-center gap-2 text-sm sm:grid-cols-2">
        <span className="min-w-0 wrap-anywhere">{name}</span>
        <OrgCombobox options={options} value={value} onSelect={(id) => setIn('orgs', key, id)}
          label={`${name}: ${options.find((o) => o.id === value)!.name}`} testId={`ticket-import-mappings-org-${key}`} />
      </div>
    );
  };

  const orgOptions = (
    <>
      {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </>
  );

  return (
    <Panel title={t('mappings.title')} testId="ticket-import-mappings">
      <p className="mb-4 text-sm text-muted-foreground">{t('mappings.intro')}</p>
      {!isOwner && <div className="mb-4"><Notice testId="ticket-import-mappings-not-owner">{t('mappings.notOwner')}</Notice></div>}
      {locked && <div className="mb-4"><Notice tone="warning" testId="ticket-import-mappings-locked">{t('mappings.locked')}</Notice></div>}

      <div className="space-y-6">
        <section data-testid="ticket-import-mappings-orgs">
          <h3 className="mb-1 text-sm font-semibold">{t('mappings.orgsTitle')}</h3>
          <p className="mb-2 text-xs text-muted-foreground">{t('mappings.orgsHelp', { mapped: mappedCount, total: preflight.catalog.orgs.length })}</p>
          {/* Outside the fieldset: a person who may not change the mappings can still look one up. */}
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <input type="search" className={`${inputClass} sm:w-80`} value={orgSearch} onChange={(e) => narrowOrgs(e.target.value, onlyUnmapped, preflight, form)}
              placeholder={t('mappings.searchOrgs')} aria-label={t('mappings.searchOrgs')} data-testid="ticket-import-mappings-org-search" />
            <FilterToggle label={t('mappings.onlyUnmapped')} checked={onlyUnmapped} onChange={(next) => narrowOrgs(orgSearch, next, preflight, form)}
              data-testid="ticket-import-mappings-only-unmapped" />
          </div>
          {/* min-w-0: a fieldset is else as wide as its longest name, past the edge of a phone. */}
          <fieldset disabled={!editable || saving} className="min-w-0">
          {shownOrgs.length === 0 && foundOrgs !== null && (
            <p role="status" className="text-sm text-muted-foreground">{orgSearch.trim() === '' ? t('mappings.allMapped') : t('mappings.noOrgMatch')}</p>
          )}
          {/* An open list needs room inside the box that scrolls, also when that holds one row, and is no wider than it. */}
          <div className="max-h-96 space-y-1 overflow-y-auto p-0.5 pr-1 has-[[aria-expanded=true]]:min-h-96 [&_[data-testid$=-popover]]:max-w-full" data-testid="ticket-import-mappings-org-rows">
            {shownOrgs.map((entry) => orgRow(entry.key, `${entry.name}${entry.active === false ? ` (${t('mappings.inactive')})` : ''}`, t('mappings.skip')))}
          </div>
          {Object.keys(form.goneOrgs).length > 0 && (
            <div className="mt-3 space-y-1" data-testid="ticket-import-mappings-gone-orgs">
              <p className="text-xs text-muted-foreground">{t('mappings.goneOrgsHelp')}</p>
              {Object.entries(form.goneOrgs).map(([key, name]) => orgRow(key, `${name} (${t('mappings.goneOrg')})`, t('mappings.removeMap')))}
            </div>
          )}
          <label className={`${labelClass} mt-3`}>
            {t('mappings.fallback')}
            <select className={`${inputClass} mt-1`} value={form.fallbackOrgId} onChange={(e) => set('fallbackOrgId', e.target.value)}
              data-testid="ticket-import-mappings-fallback">
              <option value="">{t('mappings.noFallback')}</option>
              {orgOptions}
            </select>
            <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('mappings.fallbackHelp')}</span>
          </label>
          </fieldset>
        </section>

        {/* Outside a disabled fieldset, which would disable Retry too. */}
        <StateRegion label={t('mappings.groupsTitle')}>
        <section data-testid="ticket-import-mappings-groups">
          <h3 className="mb-1 text-sm font-semibold">{t('mappings.groupsTitle')}</h3>
          <p className="mb-2 text-xs text-muted-foreground">{t('mappings.groupsHelp')}</p>
          {categoriesError && (
            <ImportReadFailed error={categoriesError} onRetry={loadCategories} testId="ticket-import-mappings-categories-failed"
              message={categoriesError.kind === 'forbidden' ? t('mappings.categoriesDenied') : t('mappings.categoriesFailed')} />
          )}
          {!categoriesError && categories === null && (
            <LoadingState layout="block" rows={preflight.catalog.groups.length} testId="ticket-import-mappings-categories-loading" />
          )}
          <fieldset disabled={!editable || saving}>
          {categories && preflight.catalog.groups.map((group) => (
            <label key={group.key} className="mb-1 grid items-center gap-2 text-sm sm:grid-cols-2">
              <span className="truncate">{group.name}{group.active === false ? ` (${t('mappings.inactive')})` : ''}</span>
              <select className={inputClass} value={form.categories[group.key] ?? ''} onChange={(e) => setIn('categories', group.key, e.target.value)}
                data-testid={`ticket-import-mappings-group-${group.key}`}>
                <option value="">{t('mappings.noCategory')}</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
          ))}
          </fieldset>
        </section>
        </StateRegion>

      <fieldset disabled={!editable || saving} className="space-y-6">
        <section data-testid="ticket-import-mappings-priorities">
          <h3 className="mb-2 text-sm font-semibold">{t('mappings.prioritiesTitle')}</h3>
          {preflight.catalog.priorities.map((p) => (
            <label key={p.key} className="mb-1 grid items-center gap-2 text-sm sm:grid-cols-2">
              <span>{p.name}</span>
              <select className={inputClass} value={form.priorities[p.key] ?? 'normal'} onChange={(e) => setIn('priorities', p.key, e.target.value)}
                data-testid={`ticket-import-mappings-priority-${p.key}`}>
                {TARGET_PRIORITIES.map((value) => <option key={value} value={value}>{t(/* i18n-dynamic */ `mappings.priority.${value}`)}</option>)}
              </select>
            </label>
          ))}
        </section>

        <section data-testid="ticket-import-mappings-states">
          <h3 className="mb-1 text-sm font-semibold">{t('mappings.statesTitle')}</h3>
          <p className="mb-2 text-xs text-muted-foreground">{t('mappings.statesHelp')}</p>
          {preflight.catalog.states.map((s) => (
            <label key={s.key} className="mb-1 grid items-center gap-2 text-sm sm:grid-cols-2">
              <span>{s.name}</span>
              <select className={inputClass} value={form.states[s.key] ?? ''} onChange={(e) => setIn('states', s.key, e.target.value)}
                data-testid={`ticket-import-mappings-state-${s.key}`}>
                <option value="">{t('mappings.stateByType')}</option>
                {TARGET_STATUSES.map((value) => <option key={value} value={value}>{t(/* i18n-dynamic */ `mappings.status.${value}`)}</option>)}
              </select>
            </label>
          ))}
        </section>

        <section className="space-y-3" data-testid="ticket-import-mappings-options">
          <h3 className="text-sm font-semibold">{t('mappings.optionsTitle')}</h3>
          <div className="rounded-md border p-3">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={form.createRequesterContacts}
                onChange={(e) => set('createRequesterContacts', e.target.checked)} data-testid="ticket-import-mappings-create-contacts" />
              <span>
                <span className="font-medium">{t('mappings.createContacts')}</span>
                <span className="block text-xs text-muted-foreground">{t('mappings.createContactsHelp')}</span>
              </span>
            </label>
            {form.createRequesterContacts && (
              <label className={`${labelClass} mt-3 sm:w-64`}>
                {t('mappings.updatedSince')}
                <input type="date" className={`${inputClass} mt-1`} value={form.createRequesterContactsUpdatedSince}
                  onChange={(e) => set('createRequesterContactsUpdatedSince', e.target.value)} data-testid="ticket-import-mappings-updated-since" />
                <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('mappings.updatedSinceHelp')}</span>
              </label>
            )}
          </div>
          <label className={`${labelClass} sm:w-80`}>
            {t('mappings.systemArticles')}
            <select className={`${inputClass} mt-1`} value={form.systemArticles}
              onChange={(e) => set('systemArticles', e.target.value === 'internal_note' ? 'internal_note' : 'skip')}
              data-testid="ticket-import-mappings-system-articles">
              <option value="skip">{t('mappings.systemArticlesSkip')}</option>
              <option value="internal_note">{t('mappings.systemArticlesNote')}</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.timeAccountingNote} onChange={(e) => set('timeAccountingNote', e.target.checked)}
              data-testid="ticket-import-mappings-time-note" />
            {t('mappings.timeAccountingNote')}
          </label>
          {form.timeAccountingNote && (
            <label className={`${labelClass} sm:w-64`}>
              {t('mappings.timeUnitLabel')}
              <input className={`${inputClass} mt-1`} maxLength={32} value={form.timeUnitLabel}
                onChange={(e) => set('timeUnitLabel', e.target.value)} data-testid="ticket-import-mappings-time-unit" />
            </label>
          )}
        </section>
      </fieldset>
      </div>

      {replaced && (
        <div className="mt-6">
          <Notice tone="warning" testId="ticket-import-mappings-replaced">
            <p>{t('mappings.replacedText')}</p>
            <button type="button" className={`${buttonSecondary} mt-2`} disabled={saving} onClick={loadStored}
              data-testid="ticket-import-mappings-load-stored">{t('mappings.loadStored')}</button>
          </Notice>
        </div>
      )}
      <div className="mt-6 flex flex-wrap gap-2">
        <button ref={saveButton} type="button" className={buttonPrimary} disabled={!editable || saving || awaitingCategories} onClick={() => void save(true)}
          title={editable && awaitingCategories ? t('mappings.saveNeedsCategories') : undefined}
          data-testid="ticket-import-mappings-save">
          {saving ? t('mappings.saving') : t('mappings.saveAndContinue')}
        </button>
        {!editable && (
          <button type="button" className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" onClick={onContinue}
            data-testid="ticket-import-mappings-continue">{t('common.continue')}</button>
        )}
      </div>
    </Panel>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { Building2, ChevronLeft, Lock, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn, friendlyFetchError } from '@/lib/utils';
import { extractApiError } from '@/lib/apiError';
import { fetchWithAuth } from '../../../stores/auth';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { GroupExecutionNotice } from '../../filters/GroupExecutionNotice';
import { configTargetLevelLabel } from '../configPolicyLabels';
import type { ConfigPolicyTargetLevel } from '../appliesToSummary';
import CreateGroupTarget from './CreateGroupTarget';

// One drill-down picker for every target level (#12467, plan W02c P2; spec
// "Applies-to editor"). Every list is searched on the server, never filtered
// from a truncated first page.
//
// - An org-managed policy only ever queries its own organization (#6339): the
//   organization level is that org, locked, and every narrower query pins it.
// - An MSP-managed policy picks an organization first, then a site, group or
//   device inside it. MSP-owned groups, which span organizations (#10521), are
//   offered only here; that is the rule the API and the database enforce.

export type PickerOwner = { kind: 'msp' } | { kind: 'org'; orgId: string; orgName: string | null };
export type PickedTarget = { level: ConfigPolicyTargetLevel; targetId: string; name: string };
type PickerLevel = Exclude<ConfigPolicyTargetLevel, 'partner'>;

type TargetPickerProps = {
  owner: PickerOwner;
  onPick: (target: PickedTarget) => void;
  /**
   * The policy being assigned: a picked device group then says which of its
   * features do not apply through it. Absent while the policy is unsaved.
   */
  policyId?: string | null;
  /** Whether a target is already in the draft; such an option is shown but cannot be picked again. */
  isListed?: (level: ConfigPolicyTargetLevel, targetId: string) => boolean;
  /** Offer the Organization level (an MSP policy set to All organizations has no use for it). */
  offerOrganization?: boolean;
  /** Offer this level alone, for a policy that takes one kind of target: without the row of levels and the rule between levels. */
  onlyLevel?: PickerLevel;
  /** No pick is accepted (e.g. while an Apply runs). */
  disabled?: boolean;
  /**
   * The org switcher's organization (W03d C3): listed first among the
   * organizations an MSP policy can choose from. A suggestion only: nothing
   * is picked until the user picks it.
   */
  suggestedOrg?: { id: string; name: string } | null;
};

/** `orgs` with the suggested organization first; added when an unsearched page lacks it. */
export function withSuggestedFirst(
  orgs: readonly Option[],
  suggested: { id: string; name: string } | null,
  searching: boolean,
): Option[] {
  if (!suggested) return [...orgs];
  const found = orgs.find((o) => o.id === suggested.id);
  const rest = orgs.filter((o) => o.id !== suggested.id);
  if (found) return [found, ...rest];
  return searching ? [...orgs] : [{ id: suggested.id, name: suggested.name }, ...rest];
}

type Option = { id: string; name: string; extra?: string };

const LEVELS: readonly PickerLevel[] = ['organization', 'site', 'device_group', 'device'];
const SEARCH_DEBOUNCE_MS = 300;
const PAGE = 50;

const rows = (body: unknown): Record<string, unknown>[] => {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  return Array.isArray(data) ? data.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : [];
};

function toOption(row: Record<string, unknown>, withSite: boolean): Option | null {
  if (typeof row.id !== 'string') return null;
  const label = [row.displayName, row.hostname, row.name].find((v) => typeof v === 'string' && v.trim());
  return {
    id: row.id,
    name: (label as string | undefined) ?? row.id,
    ...(withSite && typeof row.siteName === 'string' ? { extra: row.siteName } : {}),
  };
}

async function load(url: string, init: { skipOrgIdInjection?: boolean } | undefined, withSite: boolean, fallback: string) {
  const response = init ? await fetchWithAuth(url, init) : await fetchWithAuth(url);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(extractApiError(body, fallback));
  const options = rows(body).map((r) => toOption(r, withSite)).filter((o): o is Option => o !== null);
  // Without a total, a full page is taken to be one of more.
  const total = (body as { pagination?: { total?: unknown } } | null)?.pagination?.total;
  const more = url.includes('limit=') && (typeof total === 'number' ? total > options.length : options.length >= PAGE);
  return { options, more };
}
const NONE = { options: [] as Option[], more: false };

export default function TargetPicker({
  owner,
  onPick,
  policyId,
  isListed,
  offerOrganization = true,
  onlyLevel,
  disabled = false,
  suggestedOrg = null,
}: TargetPickerProps) {
  const { t } = useTranslation('policies');
  const levels = useMemo(
    () => (onlyLevel ? [onlyLevel] : offerOrganization ? LEVELS : LEVELS.filter((l) => l !== 'organization')),
    [offerOrganization, onlyLevel],
  );
  const [level, setLevel] = useState<PickerLevel>(levels[0]!);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  // The MSP drill-down's chosen organization; an org-managed policy is pinned to its own.
  const [mspOrg, setMspOrg] = useState<Option | null>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [mspGroups, setMspGroups] = useState<Option[]>([]);
  const [loading, setLoading] = useState(false);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('configurationPolicies.targetPicker.loadFailed'));
  // The server has more than the page that is listed.
  const [more, setMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const reqRef = useRef(0);
  // Device groups picked here; their notice stays while they are in the draft.
  const [pickedGroups, setPickedGroups] = useState<Option[]>([]);
  const shownGroups = pickedGroups.filter((g) => !isListed || isListed('device_group', g.id));
  const verdicts = useGroupExecutionVerdicts(shownGroups.map((g) => g.id), { enabled: !!policyId, policyId });

  const org = owner.kind === 'org' ? { id: owner.orgId, name: owner.orgName ?? owner.orgId } : mspOrg;
  // What the list shows: organizations to choose from (MSP, no org yet) or targets.
  const choosingOrg = owner.kind === 'msp' && (level === 'organization' || !mspOrg);

  useEffect(() => {
    if (!levels.includes(level)) setLevel(levels[0]!);
  }, [levels, level]);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const req = ++reqRef.current;
    const fallback = t('configurationPolicies.targetPicker.loadFailed');
    const search = debounced ? `&search=${encodeURIComponent(debounced).replace(/%20/g, '+')}` : '';
    let pending: Promise<[{ options: Option[]; more: boolean }, { options: Option[] }]>;
    if (owner.kind === 'org' && level === 'organization') {
      pending = Promise.resolve([{ options: [{ id: owner.orgId, name: owner.orgName ?? owner.orgId }], more: false }, NONE]);
    } else if (choosingOrg) {
      // Never the switcher's org: the MSP picks among all of its organizations.
      const orgs = load(`/orgs/organizations?limit=${PAGE}${search}`, { skipOrgIdInjection: true }, false, fallback);
      const groups = level === 'device_group'
        ? load(`/device-groups?ownerScope=partner${search}`, { skipOrgIdInjection: true }, false, fallback)
        : Promise.resolve(NONE);
      pending = Promise.all([orgs, groups]);
    } else {
      const orgId = org!.id;
      const url =
        level === 'site' ? `/orgs/sites?orgId=${orgId}&limit=${PAGE}${search}`
        : level === 'device_group' ? `/device-groups?orgId=${orgId}${search}`
        : `/devices?orgId=${orgId}&limit=${PAGE}${search}`;
      const groups = owner.kind === 'msp' && level === 'device_group'
        ? load(`/device-groups?ownerScope=partner${search}`, { skipOrgIdInjection: true }, false, fallback)
        : Promise.resolve(NONE);
      pending = Promise.all([load(url, undefined, level === 'device', fallback), groups]);
    }
    setLoading(true);
    setError(undefined);
    pending
      .then(([main, msp]) => {
        if (req !== reqRef.current) return;
        setOptions(main.options);
        setMore(main.more);
        setMspGroups(msp.options);
      })
      .catch((err: unknown) => {
        if (req !== reqRef.current) return;
        setOptions([]);
        setMore(false);
        setMspGroups([]);
        setError(err);
      })
      .finally(() => {
        if (req === reqRef.current) setLoading(false);
      });
    // `org` is derived from owner and mspOrg, both listed.
  }, [owner.kind, owner.kind === 'org' ? owner.orgId : null, mspOrg?.id, level, debounced, choosingOrg, attempt, t]);

  // The switcher's organization first, when the list is organizations to choose from.
  const shownOptions = choosingOrg ? withSuggestedFirst(options, suggestedOrg, debounced !== '') : options;

  const clearResults = () => {
    setOptions([]);
    setMore(false);
    setMspGroups([]);
    setQuery('');
    setDebounced('');
  };

  const selectLevel = (next: PickerLevel) => {
    if (next === level) return;
    setLevel(next);
    clearResults();
  };

  const chooseOrg = (next: Option | null) => {
    setMspOrg(next);
    clearResults();
  };

  const pick = (pickLevel: ConfigPolicyTargetLevel, option: Option) => {
    if (pickLevel === 'device_group') {
      setPickedGroups((current) => (current.some((g) => g.id === option.id) ? current : [...current, option]));
    }
    onPick({ level: pickLevel, targetId: option.id, name: option.name });
  };

  const optionButton = (pickLevel: ConfigPolicyTargetLevel, option: Option, testid: string, onClick: () => void, drill = false) => {
    // Choosing an organization to drill into is not picking it as a target.
    const listed = !drill && !!isListed?.(pickLevel, option.id);
    return (
      <li key={`${testid}`}>
        <button
          type="button"
          data-testid={testid}
          disabled={listed || disabled}
          onClick={onClick}
          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{option.name}</span>
            {option.extra && <span className="block truncate text-xs text-muted-foreground">{option.extra}</span>}
          </span>
          {listed && <span className="shrink-0 text-xs text-muted-foreground">{t('configurationPolicies.targetPicker.alreadyListed')}</span>}
        </button>
      </li>
    );
  };

  const lockedOrg = owner.kind === 'org' && level === 'organization';

  return (
    <div data-testid="target-picker" className="space-y-3">
      {shownGroups.map((g) => (
        <GroupExecutionNotice key={g.id} context="policy" groupName={g.name} verdict={verdicts.verdictFor(g.id)} />
      ))}
      {!onlyLevel && <div role="group" aria-label={t('configurationPolicies.targetPicker.levelGroupLabel')} className="flex flex-wrap gap-1">
        {levels.map((l) => (
          <button
            key={l}
            type="button"
            data-testid={`target-picker-level-${l}`}
            aria-pressed={level === l}
            onClick={() => selectLevel(l)}
            className={cn(
              'h-8 rounded-md border px-3 text-sm font-medium transition',
              level === l ? 'border-primary bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-muted',
            )}
          >
            {configTargetLevelLabel(l)}
          </button>
        ))}
      </div>}

      {level === 'device_group' && !onlyLevel && (
        <p data-testid="target-picker-group-precedence" className="text-xs text-muted-foreground">
          {t('configurationPolicies.targetPicker.groupPrecedence')}
        </p>
      )}

      {owner.kind === 'msp' && level !== 'organization' && mspOrg && (
        <div className="flex items-center gap-2 text-sm">
          <Building2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <span data-testid="target-picker-chosen-org" className="font-medium">{mspOrg.name}</span>
          <button
            type="button"
            data-testid="target-picker-change-org"
            onClick={() => chooseOrg(null)}
            className="inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
          >
            <ChevronLeft className="h-3 w-3" aria-hidden="true" />
            {t('configurationPolicies.targetPicker.changeOrganization')}
          </button>
        </div>
      )}

      {lockedOrg ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
          {t('configurationPolicies.targetPicker.lockedOrganizationHint')}
        </p>
      ) : (
        <>
          {choosingOrg && level !== 'organization' && (
            <p className="text-xs text-muted-foreground">{t('configurationPolicies.targetPicker.chooseOrganizationFirst')}</p>
          )}
          <div className="flex items-center rounded-md border px-3 py-2 focus-within:ring-2 focus-within:ring-ring">
            <Search className="mr-2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <input
              data-testid="target-picker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('configurationPolicies.targetPicker.searchPlaceholder')}
              aria-label={t('configurationPolicies.targetPicker.searchPlaceholder')}
              className="w-full min-w-0 appearance-none border-0 bg-transparent p-0 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-0"
            />
          </div>
        </>
      )}

      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          <p>{error}</p>
          <button
            type="button"
            data-testid="target-picker-retry"
            onClick={() => setAttempt((n) => n + 1)}
            className="rounded-md border px-2 py-1 text-foreground hover:bg-muted"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      ) : loading && options.length === 0 && mspGroups.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">{t('configurationPolicies.targetPicker.loading')}</p>
      ) : (
        <div className="space-y-3">
          {mspGroups.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('configurationPolicies.targetPicker.mspGroupsHeading')}
              </h4>
              <ul className="mt-1 max-h-48 divide-y overflow-y-auto rounded-md border">
                {mspGroups.map((g) => optionButton('device_group', g, `target-picker-option-${g.id}`, () => pick('device_group', g)))}
              </ul>
            </div>
          )}
          {shownOptions.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('configurationPolicies.targetPicker.noResults')}</p>
          ) : (
            <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
              {shownOptions.map((o) =>
                choosingOrg && level !== 'organization'
                  ? optionButton('organization', o, `target-picker-org-${o.id}`, () => chooseOrg(o), true)
                  : optionButton(level, o, `target-picker-option-${o.id}`, () => pick(level, o)),
              )}
            </ul>
          )}
          {more && options.length > 0 && (
            <p data-testid="target-picker-more" className="text-xs text-muted-foreground">
              {t('configurationPolicies.targetPicker.moreExist', { shown: options.length })}
            </p>
          )}
        </div>
      )}

      {level === 'device_group' && (
        <CreateGroupTarget
          owner={owner}
          chosenOrg={mspOrg && { id: mspOrg.id, name: mspOrg.name }}
          onCreated={(group) => pick('device_group', group)}
          disabled={disabled}
        />
      )}
    </div>
  );
}

import '@/lib/i18n';
import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { valueOfField } from '../patches/oneValueFilter';
import AccessDenied from '../shared/AccessDenied';
import { CHIP_TONE } from '../shared/chipTones';
import { FilterBar } from '../shared/filter';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState } from '../shared/states';
import { anyOne, flatFilterSupports, oldKeyOf, oneOf, withHeldValue } from './discoveryListFilter';
import { missingProfileName } from './profileNames';

export type DiscoveryProfileStatus = 'active' | 'paused' | 'draft' | 'error';

export type DiscoveryProfile = {
  id: string;
  name: string;
  subnets: string[];
  methods: string[];
  schedule: string;
  status: DiscoveryProfileStatus;
  lastRun?: string;
  nextRun?: string;
};

type DiscoveryProfileListProps = {
  profiles: DiscoveryProfile[];
  /** Profiles of other sites are left out: an empty list does not mean there are none. */
  otherSites?: boolean;
  loading?: boolean;
  error?: string;
  /** The role may not read the profiles: said in place of the list, without a retry. */
  denied?: boolean;
  onRetry?: () => void;
  onEdit?: (profile: DiscoveryProfile) => void;
  onDelete?: (profile: DiscoveryProfile) => void;
  onRun?: (profile: DiscoveryProfile) => void | Promise<void>;
  runningProfileId?: string | null;
  onViewJobs?: (profileId: string) => void;
};

const STATUSES = ['active', 'paused', 'draft', 'error'] as const satisfies readonly DiscoveryProfileStatus[];
const STATUS_TONE: Record<DiscoveryProfileStatus, string> = {
  active: CHIP_TONE.success,
  paused: CHIP_TONE.warning,
  draft: CHIP_TONE.info,
  error: CHIP_TONE.danger,
};
const statusLabels = (t: TFunction): Record<DiscoveryProfileStatus, string> => ({
  active: t('discovery:discoveryProfileList.status.active'),
  paused: t('discovery:discoveryProfileList.status.paused'),
  draft: t('discovery:discoveryProfileList.status.draft'),
  error: t('discovery:discoveryProfileList.status.error'),
});

const HASH_PREFIX = 'profiles';
const RULES = { profile: anyOne, status: oneOf(STATUSES) };
/** A job or a network device opens this list on its own profile (`#profiles&profiles.profile=<id>`). */
const LEGACY_KEYS = { 'profiles.profile': oldKeyOf('profile', RULES.profile) };
const DEFAULT_COLUMNS = ['profile', 'subnets', 'methods', 'schedule', 'status'];
/** Which one profile is asked for comes from a link; in the bar itself the search finds it. */
const HIDDEN_FIELDS = ['profile'];

function matchesProfile(profile: DiscoveryProfile, { filter, search }: ListQueryState): boolean {
  const id = valueOfField(filter, 'profile');
  const status = valueOfField(filter, 'status');
  if ((id !== null && profile.id !== id) || (status !== null && profile.status !== status)) return false;
  const needle = search.trim().toLowerCase();
  return needle === '' || [profile.name, ...profile.subnets].some((text) => text.toLowerCase().includes(needle));
}

const CHIP = 'whitespace-nowrap rounded-full border border-muted px-2 py-0.5 text-xs';

function columnsOf(t: TFunction): ListColumn<DiscoveryProfile>[] {
  const labels = statusLabels(t);
  return [
    {
      id: 'profile', sortKey: 'profile', label: t('discovery:discoveryProfileList.columns.profile'), locked: true, card: 'title',
      exportValue: (profile) => profile.name,
      cell: (profile) => (
        <>
          <div className="break-words font-medium">{profile.name}</div>
          <div className="text-xs font-normal text-muted-foreground">
            {profile.lastRun ? t('discovery:discoveryProfileList.lastRun', { time: profile.lastRun }) : t('discovery:discoveryProfileList.notRunYet')}
          </div>
        </>
      ),
    },
    {
      id: 'subnets', label: t('discovery:discoveryProfileList.columns.subnets'),
      exportValue: (profile) => profile.subnets.join(', '),
      cell: (profile) => (
        <div className="flex flex-wrap gap-1">
          {profile.subnets.map((subnet) => <span key={subnet} className={`${CHIP} bg-muted/60 font-mono`}>{subnet}</span>)}
        </div>
      ),
    },
    {
      id: 'methods', label: t('discovery:discoveryProfileList.columns.methods'),
      exportValue: (profile) => profile.methods.join(', '),
      cell: (profile) => (
        <div className="flex flex-wrap gap-1">
          {profile.methods.map((method) => <span key={method} className={`${CHIP} bg-background text-muted-foreground`}>{method.toUpperCase()}</span>)}
        </div>
      ),
    },
    {
      id: 'schedule', sortKey: 'schedule', label: t('discovery:discoveryProfileList.columns.schedule'),
      exportValue: (profile) => profile.schedule,
      cell: (profile) => (
        <>
          <div>{profile.schedule}</div>
          {profile.nextRun && <div className="text-xs text-muted-foreground">{t('discovery:discoveryProfileList.nextRun', { time: profile.nextRun })}</div>}
        </>
      ),
    },
    {
      id: 'status', sortKey: 'status', label: t('common:labels.status'),
      exportValue: (profile) => labels[profile.status],
      cell: (profile) => (
        <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_TONE[profile.status]}`}>
          {labels[profile.status]}
        </span>
      ),
    },
  ];
}

export default function DiscoveryProfileList({
  profiles,
  otherSites = false,
  loading = false,
  error,
  denied = false,
  onRetry,
  onEdit,
  onDelete,
  onRun,
  runningProfileId,
  onViewJobs
}: DiscoveryProfileListProps) {
  const { t } = useTranslation(['discovery', 'common']);
  const supports = useMemo(() => flatFilterSupports(RULES, t('discovery:discoveryProfileList.filterNotHere')), [t]);
  const filterState = useListFilterHash({ hashPrefix: HASH_PREFIX, legacyKeys: LEGACY_KEYS, supports });
  const askedProfile = filterState.held ? null : valueOfField(filterState.filter, 'profile');
  const askedName = profiles.find(({ id }) => id === askedProfile)?.name;
  const columns = useMemo(() => columnsOf(t), [t]);

  const fields = useMemo<FilterFieldDefinition[]>(() => {
    const own = { category: 'discoveryProfile', categoryLabel: t('discovery:discoveryProfileList.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
    return [
      { ...own, key: 'status', label: t('common:labels.status'), enumValues: [...STATUSES], enumLabels: statusLabels(t) },
      {
        ...own, key: 'profile', label: t('discovery:discoveryProfileList.columns.profile'),
        enumValues: withHeldValue(profiles.map(({ id }) => id), askedProfile),
        enumLabels: {
          ...(askedProfile === null ? {} : { [askedProfile]: missingProfileName(loading ? 'loading' : 'known', t) }),
          ...Object.fromEntries(profiles.map(({ id, name }) => [id, name])),
        },
      },
    ];
  }, [t, profiles, askedProfile, loading]);

  // An action is offered when the page hands it down: the page knows who may do what.
  const actions: ObjectAction<DiscoveryProfile, never>[] = [];
  const offer = (
    action: Omit<ObjectAction<DiscoveryProfile, never>, 'surfaces' | 'run' | 'appliesTo'> & Partial<Pick<ObjectAction<DiscoveryProfile, never>, 'appliesTo'>>,
    act: ((profile: DiscoveryProfile) => unknown) | undefined,
  ) => {
    if (!act) return;
    actions.push({
      appliesTo: () => true,
      ...action,
      surfaces: ['row'],
      run: async (targets) => {
        const profile = targets.mode === 'ids' ? profiles.find(({ id }) => id === targets.ids[0]) : undefined;
        if (profile) await act(profile);
      },
    });
  };
  const isRunning = (profile: DiscoveryProfile) => profile.id === runningProfileId;
  offer({
    id: 'run',
    label: t('discovery:discoveryProfileList.actions.runNow'),
    rowLabel: (profile) => (isRunning(profile) ? t('discovery:discoveryProfileList.actions.running') : t('discovery:discoveryProfileList.actions.runNow')),
    accessibleName: (profile) => (isRunning(profile)
      ? t('discovery:discoveryProfileList.actions.runningProfile', { name: profile.name })
      : t('discovery:discoveryProfileList.actions.runProfile', { name: profile.name })),
    primary: true,
    appliesTo: (profile) => (isRunning(profile) ? { reason: t('discovery:discoveryProfileList.actions.runningProfile', { name: profile.name }) } : true),
  }, onRun);
  offer({ id: 'jobs', label: t('discovery:discoveryProfileList.actions.viewJobs') }, onViewJobs && (({ id }) => onViewJobs(id)));
  offer({ id: 'edit', label: t('discovery:discoveryProfileList.actions.editProfile') }, onEdit);
  offer({ id: 'delete', label: t('discovery:discoveryProfileList.actions.deleteProfile'), confirm: 'destructive' }, onDelete);

  if (denied) return <AccessDenied testId="discovery-profiles-denied" />;

  const nothingRead = Boolean(error) && profiles.length === 0;
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div>
          <h2 className="text-lg font-semibold">{t('discovery:discoveryProfileList.title')}</h2>
          {!nothingRead && !(loading && profiles.length === 0) && (
            <p className="text-sm text-muted-foreground">
              {t('discovery:discoveryProfileList.configuredCount', { count: profiles.length })}
            </p>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          {t('discovery:discoveryProfileList.scheduleHint')}
        </div>
      </div>

      {error && !nothingRead && (
        <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      <div className="mt-4">
        <ObjectList<DiscoveryProfile, never>
          listId="discovery-profiles"
          hashPrefix={HASH_PREFIX}
          label={t('discovery:discoveryProfileList.title')}
          object={t('discovery:discoveryProfileList.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={{
            kind: 'static', rows: profiles, whole: true, supports, matches: matchesProfile, loading,
            error: nothingRead && !loading ? { kind: 'network', message: error ?? '' } : null, onRetry,
          }}
          filterState={filterState}
          getRowId={(profile) => profile.id}
          getRowLabel={(profile) => profile.name}
          rowSelection={false}
          actions={actions}
          toolbar={(api) => (
            <FilterBar
              state={api}
              fields={fields}
              hiddenFields={HIDDEN_FIELDS}
              supports={supports}
              advanced={false}
              search={{ scope: t('discovery:discoveryProfileList.search'), wait: false }}
              testId="discovery-profiles-filter"
            />
          )}
          states={{
            empty: (
              <EmptyState
                title={otherSites ? t('discovery:discoveryProfileList.emptySite') : t('discovery:discoveryProfileList.empty')}
                testId="discovery-profiles-empty"
              />
            ),
            // The one that a link asked for is gone, or of another site: not "nothing matches".
            noMatch: askedProfile !== null && askedName === undefined
              ? <EmptyState title={t('discovery:discoveryProfileList.profileNotListed')} testId="discovery-profiles-not-listed" />
              : undefined,
          }}
          testId="discovery-profiles"
        />
      </div>
    </div>
  );
}

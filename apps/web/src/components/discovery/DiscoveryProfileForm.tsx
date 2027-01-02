import { useEffect, useId, useRef, useState, type FormEvent, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { MAX_DISCOVERY_SUBNET_HOSTS, findOversizedDiscoverySubnet } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import TimezoneSelect from '../shared/TimezoneSelect';
import { useDefaultTimezone } from '../../hooks/useDefaultTimezone';
import StoredSecretField, { type StoredSecret } from './StoredSecretField';

export type DiscoverySchedule = {
  /** `stored`: a schedule this form has no fields for; it stays as it is. */
  cadence: 'manual' | 'hourly' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'stored';
  intervalHours?: number;
  intervalMinutes?: number;
  time: string;
  dayOfWeek?: string;
  dayOfMonth?: string;
  /** Empty until one is chosen or stored: the site's zone, then the default one, applies. */
  timezone: string;
};

export type SnmpSettings = {
  /** v2c or v3; a profile made through the API can hold another. */
  version: string;
  /** One per line. */
  community: StoredSecret;
  port: number;
  timeout: number;
  retries: number;
  username: string;
  authProtocol: string;
  authPassphrase: StoredSecret;
  privacyProtocol: string;
  privacyPassphrase: StoredSecret;
};

/** What the edited profile holds that the form can only name. */
export type StoredProfileFacts = {
  /** How many SNMP communities are stored. */
  communities: number;
  /** Stored secrets that have no field in this form. */
  otherSecrets: boolean;
  /** A list of SNMP logins, which the form has no fields for. */
  severalLogins: boolean;
  /** One SNMP login (version, port and so on) is stored. */
  hasLogin: boolean;
  /** That login holds a community of its own. */
  loginHasCommunity: boolean;
  /** The form has no field for deep scan, which has no limit for the size of a subnet. */
  deepScan: boolean;
  /** The stored schedule in words, for `cadence: 'stored'`. */
  schedule: string;
  /** Settings without a field, by name. */
  kept: string[];
};

export type ProfileAlertSettings = {
  enabled: boolean;
  alertOnNew: boolean;
  alertOnDisappeared: boolean;
  alertOnChanged: boolean;
  changeRetentionDays: number;
};

export const defaultAlertSettings: ProfileAlertSettings = {
  enabled: false,
  alertOnNew: true,
  alertOnDisappeared: true,
  alertOnChanged: true,
  changeRetentionDays: 90
};

export type DiscoveryProfileFormValues = {
  name: string;
  siteId: string;
  subnets: string[];
  methods: string[];
  schedule: DiscoverySchedule;
  snmp: SnmpSettings;
  alertSettings: ProfileAlertSettings;
  /** Edit mode only: move the assets this profile discovered along with the
   *  site change. Always false unless the site was changed AND the user opted in. */
  moveDiscoveredAssets?: boolean;
  /** #7969: devices.id of the pinned scan agent; '' or absent = automatic. */
  pinnedDeviceId?: string;
};

/** A device in the profile's site that can be pinned as the scan agent. */
export type ScanAgentOption = {
  id: string;
  name: string;
  online: boolean;
};

type SiteOption = {
  id: string;
  name: string;
  timezone?: string;
};

type DiscoveryProfileFormProps = {
  initialValues?: DiscoveryProfileFormValues;
  stored?: StoredProfileFacts;
  sites?: SiteOption[];
  onSubmit?: (values: DiscoveryProfileFormValues) => void;
  onCancel?: () => void;
  submitLabel?: string;
  disabled?: boolean;
  error?: string;
  /** Edit mode: resolves how many discovered assets a site change would move
   *  (GET /discovery/profiles/:id/movable-assets). Called lazily, once, the
   *  first time the selected site differs from the original. */
  loadMovableAssetCount?: () => Promise<number>;
  /** #7969: loads the devices in a site that may be pinned as the scan agent.
   *  The scan-agent picker is shown only when this is supplied. */
  loadSiteAgents?: (siteId: string) => Promise<ScanAgentOption[]>;
  /** Whether the form holds something that closing it would lose. */
  onDirtyChange?: (dirty: boolean) => void;
};

const methodOptions = [
  { id: 'ping', labelKey: 'discoveryProfileForm.methods.ping' },
  { id: 'arp', labelKey: 'discoveryProfileForm.methods.arp' },
  { id: 'snmp', labelKey: 'discoveryProfileForm.methods.snmp' },
  { id: 'port_scan', labelKey: 'discoveryProfileForm.methods.portScan' }
];

const dayOptions = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hourlyIntervalOptions = [1, 2, 3, 4, 6, 8, 12, 24];

/** The choices with the stored one among them, so a select never shows another value than the one it holds. */
const withStored = (options: string[], value: string) => (options.includes(value) ? options : [...options, value]);

const CIDR_REGEX = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,3}$/;
const IP_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/;

const splitSubnets = (text: string): string[] => text.split(/\n|,/).map(value => value.trim()).filter(Boolean);

/** Without deep scan the API refuses a subnet over the agent's limit, and with it any size. */
function validateSubnets(lines: string[], deepScan: boolean, t: TFunction): string[] {
  const errors: string[] = [];
  for (const line of lines) {
    if (CIDR_REGEX.test(line)) {
      const [ip, prefix] = line.split('/');
      const octets = ip.split('.').map(Number);
      const prefixNum = Number(prefix);
      if (octets.some(o => o > 255)) {
        errors.push(t('discoveryProfileForm.validation.octet', { value: line }));
      } else if (prefixNum > 32) {
        errors.push(t('discoveryProfileForm.validation.prefix', { value: line }));
      } else if (!deepScan && findOversizedDiscoverySubnet([line])) {
        // Same limit the API enforces and the agent applies (see
        // @breeze/shared discoverySubnetLimit).
        errors.push(t('discoveryProfileForm.validation.subnetTooLarge', {
          value: line,
          limit: formatNumber(MAX_DISCOVERY_SUBNET_HOSTS),
        }));
      }
    } else if (IP_REGEX.test(line)) {
      const octets = line.split('.').map(Number);
      if (octets.some(o => o > 255)) {
        errors.push(t('discoveryProfileForm.validation.octet', { value: line }));
      }
      // bare IP is accepted (treated as /32)
    } else {
      errors.push(t('discoveryProfileForm.validation.invalidCidr', { value: line }));
    }
  }
  return errors;
}

const defaultValues: DiscoveryProfileFormValues = {
  name: '',
  siteId: '',
  subnets: [],
  methods: ['ping', 'snmp'],
  schedule: {
    cadence: 'daily',
    intervalHours: 1,
    intervalMinutes: 60,
    time: '02:00',
    dayOfWeek: 'Monday',
    dayOfMonth: '1',
    timezone: ''
  },
  snmp: {
    version: 'v2c',
    community: 'public',
    port: 161,
    timeout: 2000,
    retries: 1,
    username: '',
    authProtocol: 'sha',
    authPassphrase: '',
    privacyProtocol: 'aes',
    privacyPassphrase: ''
  },
  alertSettings: { ...defaultAlertSettings }
};

const secretFields = ['community', 'authPassphrase', 'privacyPassphrase'] as const;
type SecretField = (typeof secretFields)[number];

/**
 * A v1 or v2c login without a community: the agent then collects nothing. Without any login it tries `public`, so
 * only a save that makes or changes the login, its communities or the SNMP method is held.
 */
function lacksCommunity(next: DiscoveryProfileFormValues, before?: DiscoveryProfileFormValues, stored?: StoredProfileFacts): boolean {
  const { community, version } = next.snmp;
  if (!next.methods.includes('snmp') || version === 'v3' || stored?.severalLogins || stored?.loginHasCommunity) return false;
  if (community === null || (community !== false && community.trim() !== '')) return false;
  if (!before) return true;
  const loginChanged = (['version', 'port', 'timeout', 'retries'] as const).some(field => next.snmp[field] !== before.snmp[field]);
  if (!loginChanged && !stored?.hasLogin) return false;
  return loginChanged || community !== before.snmp.community || !before.methods.includes('snmp');
}

export default function DiscoveryProfileForm({
  initialValues,
  stored,
  sites = [],
  onSubmit,
  onCancel,
  submitLabel,
  disabled = false,
  error,
  loadMovableAssetCount,
  loadSiteAgents,
  onDirtyChange
}: DiscoveryProfileFormProps) {
  const { t } = useTranslation('discovery');
  const uid = useId();
  const [formValues, setFormValues] = useState<DiscoveryProfileFormValues>(initialValues ?? defaultValues);
  const [subnetsText, setSubnetsText] = useState((initialValues?.subnets ?? []).join('\n'));
  const [subnetErrors, setSubnetErrors] = useState<string[]>([]);
  const [nameError, setNameError] = useState(false);
  const [timeError, setTimeError] = useState(false);
  const [dayError, setDayError] = useState(false);
  // From v1 or v2c to v3, the stored communities go unless the person keeps them.
  const [keepsCommunities, setKeepsCommunities] = useState(false);
  const [secretErrors, setSecretErrors] = useState<Partial<Record<SecretField, string>>>({});
  const nameInput = useRef<HTMLInputElement>(null);
  const timeInput = useRef<HTMLInputElement>(null);
  // Site-move offer (edit mode). `movableAssetCount` is undefined until the
  // loader has been asked, null when it failed (checkbox still shown, no count).
  const [moveAssets, setMoveAssets] = useState(false);
  const [movableAssetCount, setMovableAssetCount] = useState<number | null | undefined>(undefined);
  // The count is requested once per edit session, not once per site toggle.
  const movableAssetCountRequested = useRef(false);
  // Scan-agent picker (#7969): the agents of the currently selected site.
  const [siteAgents, setSiteAgents] = useState<ScanAgentOption[]>([]);
  const [siteAgentsError, setSiteAgentsError] = useState(false);
  const isSnmpEnabled = formValues.methods.includes('snmp');
  const resolvedSubmitLabel = submitLabel ?? t('discoveryProfileForm.actions.saveProfile');
  const defaultTimezone = useDefaultTimezone(!formValues.schedule.timezone);
  // A site that was never given a zone is stored as 'UTC', so that one says nothing.
  const siteTimezone = sites.find(site => site.id === formValues.siteId)?.timezone;
  const timezone = formValues.schedule.timezone
    || (siteTimezone && siteTimezone !== 'UTC' ? siteTimezone : defaultTimezone);
  const originalSiteId = initialValues?.siteId;
  const siteChanged = originalSiteId !== undefined
    && formValues.siteId !== ''
    && formValues.siteId !== originalSiteId;
  // The API sends stored SNMP secrets to no address the profile did not scan before:
  // it refuses the save until they are entered again or removed.
  const knownSubnets = (initialValues?.subnets ?? []).map(subnet => subnet.trim());
  const scansNewAddresses = siteChanged
    || splitSubnets(subnetsText).some(subnet => !knownSubnets.includes(subnet));
  const isV3 = formValues.snmp.version === 'v3';
  // The section follows what was stored when the form was opened: it must not close while a secret is typed again.
  const hadStoredSecret = stored !== undefined
    && (stored.otherSecrets || secretFields.some(field => initialValues?.snmp[field] === null));
  const showsSnmp = isSnmpEnabled || (scansNewAddresses && hadStoredSecret);
  const showsSecret = (field: SecretField) => showsSnmp && (field === 'community'
    ? !isV3 || (stored?.communities ?? 0) > 0
    : isV3 && !stored?.severalLogins);
  const becomesV3 = isV3 && initialValues !== undefined && initialValues.snmp.version !== 'v3';
  const removesCommunities = becomesV3 && !keepsCommunities && formValues.snmp.community === null && showsSecret('community');
  const snmp: SnmpSettings = removesCommunities ? { ...formValues.snmp, community: false } : formValues.snmp;
  /** Opened with Replace, with nothing typed: neither a new secret nor a removal. */
  const isOpenedEmpty = (field: SecretField) => {
    const value = snmp[field];
    return initialValues?.snmp[field] === null && typeof value === 'string' && value.trim() === '';
  };
  const needsSecretsAgain = scansNewAddresses && hadStoredSecret && (stored.otherSecrets
    || secretFields.some(field => showsSecret(field) && (snmp[field] === null || isOpenedEmpty(field))));

  useEffect(() => {
    if (!siteChanged || !loadMovableAssetCount || movableAssetCountRequested.current) return;
    movableAssetCountRequested.current = true;
    loadMovableAssetCount()
      .then(count => setMovableAssetCount(count))
      .catch(() => setMovableAssetCount(null)); // offer still shown, without a number
  }, [siteChanged, loadMovableAssetCount]);

  useEffect(() => {
    setSiteAgents([]);
    setSiteAgentsError(false);
    if (!loadSiteAgents || !formValues.siteId) return;
    let cancelled = false;
    loadSiteAgents(formValues.siteId)
      .then(agents => { if (!cancelled) setSiteAgents(agents); })
      .catch(err => {
        console.error('[DiscoveryProfileForm] Failed to load scan agents', err);
        if (!cancelled) setSiteAgentsError(true); // Automatic still selectable
      });
    return () => { cancelled = true; };
  }, [loadSiteAgents, formValues.siteId]);

  useEffect(() => {
    setSubnetErrors([]);
    setTimeError(false);
    setDayError(false);
    setSecretErrors({});
    setKeepsCommunities(false);
    setMoveAssets(false);
    setMovableAssetCount(undefined);
    movableAssetCountRequested.current = false;
    if (initialValues) {
      setFormValues({
        ...initialValues,
        alertSettings: initialValues.alertSettings ?? defaultAlertSettings
      });
      setSubnetsText(initialValues.subnets.join('\n'));
      return;
    }

    setFormValues(defaultValues);
    setSubnetsText('');
  }, [initialValues]);

  // The only site there is, is chosen. The list may arrive after the person began to type.
  const onlySiteId = !initialValues && sites.length === 1 ? sites[0].id : '';
  useEffect(() => {
    if (onlySiteId) setFormValues(prev => (prev.siteId ? prev : { ...prev, siteId: onlySiteId }));
  }, [onlySiteId]);

  const start = initialValues
    ? { ...initialValues, alertSettings: initialValues.alertSettings ?? defaultAlertSettings }
    : { ...defaultValues, siteId: formValues.siteId === onlySiteId ? onlySiteId : '' };
  const dirty = moveAssets
    || subnetsText !== start.subnets.join('\n')
    || JSON.stringify(formValues) !== JSON.stringify(start);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const setSnmp = (change: Partial<SnmpSettings>) => {
    setSecretErrors({});
    setFormValues(prev => ({ ...prev, snmp: { ...prev.snmp, ...change } }));
  };

  const handleToggleMethod = (method: string) => {
    setFormValues(prev => {
      const exists = prev.methods.includes(method);
      return {
        ...prev,
        methods: exists ? prev.methods.filter(item => item !== method) : [...prev.methods, method]
      };
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!formValues.name.trim()) {
      setNameError(true);
      nameInput.current?.focus();
      return;
    }

    const subnets = splitSubnets(subnetsText);

    if (subnets.length === 0) {
      setSubnetErrors([t('discoveryProfileForm.validation.subnetRequired')]);
      return;
    }

    // The stored lines passed the API's own rules, so only the new ones are checked.
    const errors = validateSubnets(subnets.filter(subnet => !knownSubnets.includes(subnet)), stored?.deepScan ?? false, t);
    if (errors.length > 0) {
      setSubnetErrors(errors);
      return;
    }

    // The field is empty also while its time is typed only in part.
    if (['daily', 'weekly', 'monthly'].includes(formValues.schedule.cadence) && !formValues.schedule.time) {
      setTimeError(true);
      timeInput.current?.focus();
      return;
    }

    // An emptied day would be saved as day 1.
    const day = Number(formValues.schedule.dayOfMonth || NaN);
    if (formValues.schedule.cadence === 'monthly' && !(Number.isInteger(day) && day >= 1 && day <= 28)) {
      setDayError(true);
      document.getElementById(`${uid}-dayOfMonth`)?.focus();
      return;
    }

    const isBlank = (field: SecretField) => typeof snmp[field] === 'string' && !snmp[field].trim();
    const held: [SecretField, string][] = secretFields.filter(isOpenedEmpty).filter(showsSecret)
      .map(field => [field, t('discoveryProfileForm.secret.empty')]);
    if (held.length === 0 && lacksCommunity(formValues, initialValues, stored)) {
      held.push(['community', t('discoveryProfileForm.validation.communityRequired')]);
    }
    if (held.length > 0) {
      setSecretErrors(Object.fromEntries(held));
      document.getElementById(`${uid}-${held[0]![0]}`)?.focus();
      return;
    }

    onSubmit?.({
      ...formValues,
      schedule: { ...formValues.schedule, timezone },
      // One that is out of sight again (SNMP switched off, another version) stays as it is stored.
      snmp: { ...snmp, ...Object.fromEntries(secretFields.filter(isBlank).map(field => [field, isOpenedEmpty(field) ? null : ''])) },
      subnets,
      moveDiscoveredAssets: siteChanged && moveAssets
    });
  };

  const handleSubnetsChange = useCallback((value: string) => {
    setSubnetsText(value);
    setSubnetErrors([]);
  }, []);

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('discoveryProfileForm.profileDetails.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('discoveryProfileForm.profileDetails.description')}</p>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <div>
            <label className="text-sm font-medium" htmlFor={`${uid}-profileName`}>{t('discoveryProfileForm.fields.profileName')}</label>
            <input
              id={`${uid}-profileName`}
              ref={nameInput}
              type="text"
              value={formValues.name}
              onChange={event => { setNameError(false); setFormValues(prev => ({ ...prev, name: event.target.value })); }}
              placeholder={t('discoveryProfileForm.placeholders.profileName')}
              aria-invalid={nameError}
              className={`mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${nameError ? 'border-destructive' : ''}`}
            />
            {nameError && <p className="mt-1 text-xs text-destructive">{t('discoveryProfileForm.validation.nameRequired')}</p>}
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor={`${uid}-site`}>{t('common:labels.site')}</label>
            <select
              id={`${uid}-site`}
              value={formValues.siteId}
              // A pin is only valid inside its site (#7969): changing the site
              // clears it so the user re-picks from the new site's agents;
              // returning to the original site restores the stored pin.
              onChange={event => {
                const siteId = event.target.value;
                setFormValues(prev => ({
                  ...prev,
                  siteId,
                  pinnedDeviceId: siteId === originalSiteId ? (initialValues?.pinnedDeviceId ?? '') : ''
                }));
              }}
              data-testid="discovery-profile-site-select"
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t('discoveryProfileForm.options.selectSite')}</option>
              {sites.map(site => (
                <option key={site.id} value={site.id}>{site.name}</option>
              ))}
            </select>
            {siteChanged && (
              <div
                data-testid="discovery-profile-site-move-notice"
                className="mt-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs"
              >
                <p className="text-foreground/70 dark:text-muted-foreground">{t('discoveryProfileForm.siteMove.notice')}</p>
                <label className="mt-2 flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={moveAssets}
                    onChange={event => setMoveAssets(event.target.checked)}
                    data-testid="discovery-profile-move-assets"
                    className="mt-0.5 h-4 w-4 rounded border"
                  />
                  <span>
                    {typeof movableAssetCount === 'number'
                      ? t('discoveryProfileForm.siteMove.moveAssets', { count: movableAssetCount })
                      : t('discoveryProfileForm.siteMove.moveAssetsUnknown')}
                  </span>
                </label>
              </div>
            )}
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor={`${uid}-scheduleCadence`}>{t('discoveryProfileForm.fields.scheduleCadence')}</label>
            <select
              id={`${uid}-scheduleCadence`}
              value={formValues.schedule.cadence}
              onChange={event => {
                const cadence = event.target.value as DiscoverySchedule['cadence'];
                setTimeError(false);
                setFormValues(prev => ({
                  ...prev,
                  schedule: {
                    ...prev.schedule,
                    cadence,
                    intervalHours: cadence === 'hourly'
                      ? (prev.schedule.intervalHours && prev.schedule.intervalHours > 0 ? prev.schedule.intervalHours : 1)
                      : prev.schedule.intervalHours,
                    intervalMinutes: cadence === 'interval'
                      ? (prev.schedule.intervalMinutes && prev.schedule.intervalMinutes > 0 ? prev.schedule.intervalMinutes : 30)
                      : prev.schedule.intervalMinutes
                  }
                }));
              }}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="manual">{t('discoveryProfileForm.cadence.manual')}</option>
              {initialValues?.schedule.cadence === 'stored' && (
                <option value="stored">{t('discoveryProfileForm.cadence.stored', { schedule: stored?.schedule })}</option>
              )}
              <option value="hourly">{t('discoveryProfileForm.cadence.hourly')}</option>
              <option value="interval">{t('discoveryProfileForm.cadence.interval')}</option>
              <option value="daily">{t('discoveryProfileForm.cadence.daily')}</option>
              <option value="weekly">{t('discoveryProfileForm.cadence.weekly')}</option>
              <option value="monthly">{t('discoveryProfileForm.cadence.monthly')}</option>
            </select>
          </div>
          {loadSiteAgents && (
            <div>
              <label className="text-sm font-medium" htmlFor="discovery-profile-scan-agent">
                {t('discoveryProfileForm.fields.scanAgent')}
              </label>
              <select
                id="discovery-profile-scan-agent"
                value={formValues.pinnedDeviceId ?? ''}
                onChange={event => setFormValues(prev => ({ ...prev, pinnedDeviceId: event.target.value }))}
                disabled={!formValues.siteId}
                data-testid="discovery-profile-scan-agent-select"
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
              >
                <option value="">{t('discoveryProfileForm.options.automaticAgent')}</option>
                {siteAgents.map(agent => (
                  <option key={agent.id} value={agent.id}>
                    {agent.online
                      ? agent.name
                      : t('discoveryProfileForm.options.agentOffline', { name: agent.name })}
                  </option>
                ))}
                {formValues.pinnedDeviceId && !siteAgents.some(agent => agent.id === formValues.pinnedDeviceId) && (
                  <option value={formValues.pinnedDeviceId}>
                    {t('discoveryProfileForm.options.pinnedAgentUnlisted')}
                  </option>
                )}
              </select>
              <p className="mt-2 text-xs text-muted-foreground">
                {formValues.pinnedDeviceId
                  ? t('discoveryProfileForm.scanAgentHelp.pinned')
                  : t('discoveryProfileForm.scanAgentHelp.automatic')}
              </p>
              {siteAgentsError && (
                <p className="mt-1 text-xs text-destructive" data-testid="discovery-profile-scan-agent-error">
                  {t('discoveryProfileForm.scanAgentHelp.loadError')}
                </p>
              )}
            </div>
          )}
          <div className="md:col-span-2">
            <label className="text-sm font-medium" htmlFor={`${uid}-subnets`}>{t('discoveryProfileForm.fields.subnets')}</label>
            <textarea
              id={`${uid}-subnets`}
              aria-describedby={subnetErrors.length > 0 ? `${uid}-subnets-errors` : undefined}
              value={subnetsText}
              onChange={event => handleSubnetsChange(event.target.value)}
              placeholder={t('discoveryProfileForm.placeholders.subnets')}
              className={`mt-2 h-24 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${subnetErrors.length > 0 ? 'border-destructive' : ''}`}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              {t('discoveryProfileForm.subnetsHelp')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('discoveryProfileForm.subnetTopologyNote')}
            </p>
            {subnetErrors.length > 0 && (
              <div id={`${uid}-subnets-errors`} className="mt-1 space-y-0.5">
                {subnetErrors.map((err, i) => (
                  <p key={i} className="text-xs text-destructive">{err}</p>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="mt-6">
          <label className="text-sm font-medium">{t('discoveryProfileForm.fields.methods')}</label>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {methodOptions.map(option => (
              <label
                key={option.id}
                className="flex items-center gap-3 rounded-md border px-3 py-2 text-sm"
              >
                <input
                  type="checkbox"
                  checked={formValues.methods.includes(option.id)}
                  onChange={() => handleToggleMethod(option.id)}
                  className="h-4 w-4 rounded border-border"
                />
                {t(/* i18n-dynamic */ option.labelKey)}
              </label>
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('discoveryProfileForm.schedule.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('discoveryProfileForm.schedule.description')}</p>

        <div className="mt-4 grid gap-4 md:grid-cols-3">
          {formValues.schedule.cadence === 'manual' ? (
            <p className="text-sm text-muted-foreground md:col-span-3">{t('discoveryProfileForm.schedule.manualHelp')}</p>
          ) : formValues.schedule.cadence === 'stored' ? (
            <p className="text-sm text-muted-foreground md:col-span-3" data-testid="discovery-profile-stored-schedule">
              {t('discoveryProfileForm.schedule.storedHelp', { schedule: stored?.schedule })}
            </p>
          ) : formValues.schedule.cadence === 'hourly' ? (
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-repeatEvery`}>{t('discoveryProfileForm.fields.repeatEvery')}</label>
              <select
                id={`${uid}-repeatEvery`}
                value={formValues.schedule.intervalHours ?? 1}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    schedule: { ...prev.schedule, intervalHours: Math.max(1, Number(event.target.value) || 1) }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                {hourlyIntervalOptions.map(hours => (
                  <option key={hours} value={hours}>
                    {t('discoveryProfileForm.options.everyHours', { count: hours })}
                  </option>
                ))}
              </select>
            </div>
          ) : formValues.schedule.cadence === 'interval' ? (
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-repeatEveryMinutes`}>{t('discoveryProfileForm.fields.repeatEveryMinutes')}</label>
              <input
                id={`${uid}-repeatEveryMinutes`}
                type="number"
                min={1}
                max={10080}
                value={formValues.schedule.intervalMinutes ?? 30}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    schedule: {
                      ...prev.schedule,
                      intervalMinutes: Math.max(1, Number(event.target.value) || 1)
                    }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          ) : (
            <>
              <div>
                <label className="text-sm font-medium" htmlFor={`${uid}-time`}>{t('discoveryProfileForm.fields.time')}</label>
                <input
                  id={`${uid}-time`}
                  ref={timeInput}
                  type="time"
                  value={formValues.schedule.time}
                  onChange={event => {
                    setTimeError(false);
                    setFormValues(prev => ({
                      ...prev,
                      schedule: { ...prev.schedule, time: event.target.value }
                    }));
                  }}
                  aria-invalid={timeError}
                  aria-describedby={timeError ? `${uid}-time-error` : undefined}
                  className={`mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${timeError ? 'border-destructive' : ''}`}
                />
                {timeError && (
                  <p id={`${uid}-time-error`} className="mt-1 text-xs text-destructive">{t('discoveryProfileForm.validation.timeRequired')}</p>
                )}
              </div>
              <div>
                <label className="text-sm font-medium" htmlFor={`${uid}-timezone`}>{t('discoveryProfileForm.fields.timezone')}</label>
                <div className="mt-2">
                  <TimezoneSelect
                    id={`${uid}-timezone`}
                    testId="discovery-profile-timezone"
                    label={t('discoveryProfileForm.fields.timezone')}
                    value={timezone}
                    onChange={timezone => setFormValues(prev => ({ ...prev, schedule: { ...prev.schedule, timezone } }))}
                  />
                </div>
              </div>
            </>
          )}
          {formValues.schedule.cadence === 'weekly' && (
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-dayOfWeek`}>{t('discoveryProfileForm.fields.dayOfWeek')}</label>
              <select
                id={`${uid}-dayOfWeek`}
                value={formValues.schedule.dayOfWeek}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    schedule: { ...prev.schedule, dayOfWeek: event.target.value }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                {dayOptions.map(day => (
                  <option key={day} value={day}>
                    {t(/* i18n-dynamic */ `discoveryProfileForm.days.${day.toLowerCase()}`)}
                  </option>
                ))}
              </select>
            </div>
          )}
          {formValues.schedule.cadence === 'monthly' && (
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-dayOfMonth`}>{t('discoveryProfileForm.fields.dayOfMonth')}</label>
              <input
                id={`${uid}-dayOfMonth`}
                type="number"
                min={1}
                max={28}
                value={formValues.schedule.dayOfMonth}
                onChange={event => {
                  const dayOfMonth = event.target.value;
                  setDayError(false);
                  setFormValues(prev => ({ ...prev, schedule: { ...prev.schedule, dayOfMonth } }));
                }}
                aria-invalid={dayError}
                aria-describedby={dayError ? `${uid}-day-error` : undefined}
                className={`mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${dayError ? 'border-destructive' : ''}`}
              />
              {dayError && <p id={`${uid}-day-error`} className="mt-1 text-xs text-destructive">{t('discoveryProfileForm.validation.dayOfMonthRequired')}</p>}
            </div>
          )}
        </div>
      </div>

      {showsSnmp && (
        <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="discovery-snmp-settings">
          <h2 className="text-lg font-semibold">{t('discoveryProfileForm.snmp.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('discoveryProfileForm.snmp.description')}</p>
          {needsSecretsAgain && (
            <p role="status" className="mt-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs" data-testid="discovery-profile-snmp-reentry">
              {stored?.otherSecrets
                ? t('discoveryProfileForm.snmp.reentryElsewhere')
                : t('discoveryProfileForm.snmp.reentry')}
            </p>
          )}

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {!stored?.severalLogins && (<>
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-snmpVersion`}>{t('discoveryProfileForm.fields.snmpVersion')}</label>
              <select
                id={`${uid}-snmpVersion`}
                value={formValues.snmp.version}
                onChange={event => setSnmp({ version: event.target.value })}
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                {withStored(['v2c', 'v3'], initialValues?.snmp.version ?? 'v2c').map(option => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-port`}>{t('discoveryProfileForm.fields.port')}</label>
              <input
                id={`${uid}-port`}
                type="number"
                value={formValues.snmp.port}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    snmp: { ...prev.snmp, port: Number(event.target.value) }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-timeout`}>{t('discoveryProfileForm.fields.timeout')}</label>
              <input
                id={`${uid}-timeout`}
                type="number"
                value={formValues.snmp.timeout}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    snmp: { ...prev.snmp, timeout: Number(event.target.value) }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor={`${uid}-retries`}>{t('discoveryProfileForm.fields.retries')}</label>
              <input
                id={`${uid}-retries`}
                type="number"
                value={formValues.snmp.retries}
                onChange={event =>
                  setFormValues(prev => ({
                    ...prev,
                    snmp: { ...prev.snmp, retries: Number(event.target.value) }
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>

            </>)}
            {showsSecret('community') && (
              <div className="md:col-span-2">
                <StoredSecretField
                  id={`${uid}-community`}
                  label={t('discoveryProfileForm.fields.community')}
                  value={snmp.community}
                  onChange={value => { setKeepsCommunities(value === null); setSnmp({ community: value }); }}
                  keepLabel={becomesV3 ? t('discoveryProfileForm.secret.keepAsWell') : undefined}
                  stored={stored?.communities
                    ? t('discoveryProfileForm.secret.communitiesStored', { count: stored.communities })
                    : undefined}
                  removable
                  multiline
                  help={t('discoveryProfileForm.secret.onePerLine')}
                  error={secretErrors.community}
                  testId="discovery-profile-community"
                />
                {isV3 && snmp.community === null && (
                  <p className="mt-1 text-xs text-warning-ink" data-testid="discovery-profile-communities-with-v3">
                    {t('discoveryProfileForm.secret.communitiesWithV3')}
                  </p>
                )}
              </div>
            )}
            {isV3 && !stored?.severalLogins && (
              <>
                <div>
                  <label className="text-sm font-medium" htmlFor={`${uid}-username`}>{t('discoveryProfileForm.fields.username')}</label>
                  <input
                    id={`${uid}-username`}
                    type="text"
                    value={formValues.snmp.username}
                    onChange={event =>
                      setFormValues(prev => ({
                        ...prev,
                        snmp: { ...prev.snmp, username: event.target.value }
                      }))
                    }
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
                <div>
                  <label className="text-sm font-medium" htmlFor={`${uid}-authProtocol`}>{t('discoveryProfileForm.fields.authProtocol')}</label>
                  <select
                    id={`${uid}-authProtocol`}
                    value={formValues.snmp.authProtocol}
                    onChange={event =>
                      setFormValues(prev => ({
                        ...prev,
                        snmp: { ...prev.snmp, authProtocol: event.target.value }
                      }))
                    }
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    {withStored(['sha', 'md5'], initialValues?.snmp.authProtocol ?? 'sha').map(option => (
                      <option key={option} value={option}>{option.toUpperCase()}</option>
                    ))}
                  </select>
                </div>
                <StoredSecretField
                  id={`${uid}-authPassphrase`}
                  label={t('discoveryProfileForm.fields.authPassphrase')}
                  value={formValues.snmp.authPassphrase}
                  onChange={value => setSnmp({ authPassphrase: value })}
                  stored={initialValues?.snmp.authPassphrase === null ? t('discoveryProfileForm.secret.stored') : undefined}
                  error={secretErrors.authPassphrase}
                  testId="discovery-profile-auth-passphrase"
                />
                <div>
                  <label className="text-sm font-medium" htmlFor={`${uid}-privacyProtocol`}>{t('discoveryProfileForm.fields.privacyProtocol')}</label>
                  <select
                    id={`${uid}-privacyProtocol`}
                    value={formValues.snmp.privacyProtocol}
                    onChange={event =>
                      setFormValues(prev => ({
                        ...prev,
                        snmp: { ...prev.snmp, privacyProtocol: event.target.value }
                      }))
                    }
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    {withStored(['aes', 'des'], initialValues?.snmp.privacyProtocol ?? 'aes').map(option => (
                      <option key={option} value={option}>{option.toUpperCase()}</option>
                    ))}
                  </select>
                </div>
                <StoredSecretField
                  id={`${uid}-privacyPassphrase`}
                  label={t('discoveryProfileForm.fields.privacyPassphrase')}
                  value={formValues.snmp.privacyPassphrase}
                  onChange={value => setSnmp({ privacyPassphrase: value })}
                  stored={initialValues?.snmp.privacyPassphrase === null ? t('discoveryProfileForm.secret.stored') : undefined}
                  removable
                  error={secretErrors.privacyPassphrase}
                  testId="discovery-profile-privacy-passphrase"
                />
              </>
            )}
          </div>
        </div>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('discoveryProfileForm.alerting.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('discoveryProfileForm.alerting.description')}</p>

        <label className="mt-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={formValues.alertSettings.enabled}
            onChange={e => setFormValues(prev => ({
              ...prev,
              alertSettings: { ...prev.alertSettings, enabled: e.target.checked }
            }))}
            className="h-4 w-4 rounded border"
          />
          {t('discoveryProfileForm.alerting.enable')}
        </label>

        {formValues.alertSettings.enabled && (
          <div className="mt-3 rounded-md border p-3 space-y-2 text-sm">
            {(['alertOnNew', 'alertOnDisappeared', 'alertOnChanged'] as const).map(key => (
              <label key={key} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={formValues.alertSettings[key]}
                  onChange={e => setFormValues(prev => ({
                    ...prev,
                    alertSettings: { ...prev.alertSettings, [key]: e.target.checked }
                  }))}
                  className="h-4 w-4 rounded border"
                />
                {t(/* i18n-dynamic */ `discoveryProfileForm.alerting.${key}`)}
              </label>
            ))}
            <div className="pt-1">
              <label className="block text-xs font-medium text-muted-foreground mb-1" htmlFor={`${uid}-retainChangeLog`}>{t('discoveryProfileForm.fields.retainChangeLog')}</label>
              <input
                id={`${uid}-retainChangeLog`}
                type="number"
                min={1}
                max={365}
                value={formValues.alertSettings.changeRetentionDays}
                onChange={e => setFormValues(prev => ({
                  ...prev,
                  alertSettings: { ...prev.alertSettings, changeRetentionDays: Number(e.target.value) || 90 }
                }))}
                className="h-9 w-32 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        )}
      </div>

      {stored && stored.kept.length > 0 && (
        <div className="rounded-lg border bg-card p-6 text-sm shadow-xs" data-testid="discovery-profile-kept-settings">
          <h2 className="text-lg font-semibold">{t('discoveryProfileForm.kept.title')}</h2>
          <p className="text-muted-foreground">{t('discoveryProfileForm.kept.help')}</p>
          <ul className="mt-3 list-disc space-y-1 pl-5">
            {stored.kept.map(setting => <li key={setting}>{setting}</li>)}
          </ul>
        </div>
      )}

      <div className="flex items-center justify-end gap-3">
        {error && (
          <p className="mr-auto rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-ink">
            {error}
          </p>
        )}
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            {t('common:actions.cancel')}
          </button>
        )}
        <button
          type="submit"
          disabled={disabled}
          className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {resolvedSubmitLabel}
        </button>
      </div>
    </form>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';

type CippConnection = {
  connected?: boolean;
  id?: string;
  base_url?: string;
  client_id?: string;
  tenant_id?: string;
  sync_interval_minutes?: number;
  import_contacts?: boolean;
  auto_confirm_contacts?: boolean;
  auto_confirm_domains?: boolean;
  entra_client_id?: string;
  entra_tenant_id?: string;
  entra_enabled?: boolean;
  is_active?: boolean;
  hasClientId?: boolean;
  hasClientSecret?: boolean;
  hasEntraClientId?: boolean;
  hasEntraClientSecret?: boolean;
  user_import_filter?: unknown;
  last_sync_at?: string | null;
  last_sync_status?: string | null;
  last_sync_error?: string | null;
};

type CippTenantMapping = {
  id: string;
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  cippDelegatedPrivilegeStatus?: string | null;
  cippExcluded?: boolean;
  orgId: string | null;
  ignored: boolean;
};

type CippTenantSuggestion = {
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  orgId: string;
  orgName: string;
  score: number;
  reason: string;
};

const USER_FILTER_PRESETS = [
  { value: 'all-users-guests', label: 'All Users & Guests' },
  { value: 'all-users-no-guests', label: 'All Users, No Guests' },
  { value: 'active-enabled-licensed', label: 'Active Users (Enabled and Licensed)' },
  { value: 'enabled', label: 'Enabled Users' },
  { value: 'licensed', label: 'Licensed Users' },
] as const;




// Mirrored from CyberDrain/CIPP frontend/src/layouts/config.jsx (nativeMenuItems).
// scope: 'global' in CIPP = partner-wide; everything else is tenant-scoped.
/**
 * Plain-text description of the Contact Import Filter, shown in the query box.
 * Mirrors matchesUserImportFilter in apps/api/src/services/cippClient.ts.
 */
function describeUserImportFilter(
  preset: string,
  flags: {
    includeGuests: boolean;
    enabledOnly: boolean;
    licensedOnly: boolean;
    privilegedOnly: boolean;
    licensedOrPrivileged: boolean;
  },
): string {
  const parts: string[] = [];
  switch (preset) {
    case 'all':
      return 'Import every user, including guests.';
    case 'all-no-guests':
      return 'Import every user except guests (userType is not Guest).';
    case 'enabled':
      return 'Import users where accountEnabled is true.';
    case 'licensed':
      return 'Import users with at least one assigned license.';
    case 'active-enabled-licensed':
      return 'Import users where accountEnabled is true and at least one assigned license.';
    case 'custom': {
      if (flags.licensedOrPrivileged) {
        parts.push('licensed or privileged');
      }
      if (flags.enabledOnly) parts.push('accountEnabled is true');
      if (flags.licensedOnly) parts.push('at least one assigned license');
      if (flags.privilegedOnly) parts.push('privileged');
      if (!flags.includeGuests) parts.push('not a guest');
      if (parts.length === 0) return 'Custom filter: no restrictions (imports every user).';
      return `Custom filter: import users where ${parts.join(' and ')}.`;
    }
    default:
      return `Import users matching preset: ${preset}.`;
  }
}

/**
 * Human-readable CIPP tenant status from ListTenants data
 * (delegatedPrivilegeStatus / Excluded), stored on the mapping row by sync.
 * Returns null when the sync has not captured status yet.
 */
function cippTenantStatusLabel(mapping: CippTenantMapping): string | null {
  if (mapping.ignored) return 'Ignored';
  if (mapping.cippExcluded) return 'Excluded';
  const status = mapping.cippDelegatedPrivilegeStatus?.trim();
  if (!status || status === 'No data') return null;
  switch (status) {
    case 'GDAP Tenant':
      return 'Partner Tenant';
    case 'granularDelegatedAdminPrivileges':
      return 'Granular GDAP';
    case 'delegatedAdminPrivileges':
      return 'GDAP';
    default:
      return status;
  }
}

export function CippIntegration({ initialView }: { initialView?: string } = {}) {
  const { t } = useTranslation();
  const { t: tIntegrations } = useTranslation('integrations');
  const [connection, setConnection] = useState<CippConnection | null>(null);
  const [mappings, setMappings] = useState<CippTenantMapping[]>([]);
  const [suggestions, setSuggestions] = useState<CippTenantSuggestion[]>([]);
  const [orgOptions, setOrgOptions] = useState<Array<{ id: string; name: string; slug: string }>>([]);
  const [busyMapping, setBusyMapping] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState(60);
  const [isActive, setIsActive] = useState(true);
  const [importContacts, setImportContacts] = useState(false);
  const [autoConfirmContacts, setAutoConfirmContacts] = useState(true);
  const [autoConfirmDomains, setAutoConfirmDomains] = useState(true);
  const [entraClientId, setEntraClientId] = useState('');
  const [entraClientSecret, setEntraClientSecret] = useState('');
  const [entraTenantId, setEntraTenantId] = useState('');
  const [entraEnabled, setEntraEnabled] = useState(false);
  const [entraExpanded, setEntraExpanded] = useState(false);
  const [entraSecurityOpen, setEntraSecurityOpen] = useState(false);
  const [userImportFilter, setUserImportFilter] = useState('active-enabled-licensed');
  const [customFilterFlags, setCustomFilterFlags] = useState({
    includeGuests: true,
    enabledOnly: false,
    licensedOnly: false,
    privilegedOnly: false,
    licensedOrPrivileged: false,
  });
  const [tenantCounts, setTenantCounts] = useState<
    Record<string, { totalUsers: number | null; importCount: number | null; deviceCount: number | null }>
  >({});
  const [importPreview, setImportPreview] = useState<{
    cippTenantId: string;
    tenantLabel: string;
    users: Array<{
      id: string | null;
      displayName: string | null;
      userPrincipalName: string | null;
      accountEnabled: boolean;
      licensed: boolean;
      privileged: boolean;
      userType: string | null;
    }>;
  } | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);


  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/api/v1/cipp/connection');
      if (res.ok) {
        const data = (await res.json()) as CippConnection;
        setConnection(data);
        if (data.connected) {
          setBaseUrl(data.base_url ?? '');
          setClientId(data.client_id ?? '');
          setTenantId(data.tenant_id ?? '');
          setSyncIntervalMinutes(data.sync_interval_minutes ?? 60);
          setImportContacts(data.import_contacts ?? false);
          setAutoConfirmContacts(data.auto_confirm_contacts ?? true);
          setAutoConfirmDomains(data.auto_confirm_domains ?? true);
          setEntraClientId(data.entra_client_id ?? '');
          setEntraTenantId(data.entra_tenant_id ?? '');
          setEntraEnabled(data.entra_enabled ?? false);
          setIsActive(data.is_active ?? true);
          const filter = data.user_import_filter as
            | { preset?: string; mode?: string; includeGuests?: boolean; enabledOnly?: boolean; licensedOnly?: boolean; privilegedOnly?: boolean; licensedOrPrivileged?: boolean }
            | undefined;
          if (filter?.preset) setUserImportFilter(filter.preset);
          if (filter?.mode === 'custom') {
            setUserImportFilter('custom');
            setCustomFilterFlags({
              includeGuests: filter.includeGuests ?? true,
              enabledOnly: filter.enabledOnly ?? false,
              licensedOnly: filter.licensedOnly ?? false,
              privilegedOnly: filter.privilegedOnly ?? false,
              licensedOrPrivileged: filter.licensedOrPrivileged ?? false,
            });
          }
        }
        const mappingsRes = await fetchWithAuth('/api/v1/cipp/tenants');
        if (mappingsRes.ok) {
          const payload = await mappingsRes.json();
          setMappings(payload.mappings ?? []);
        }
        const suggestionsRes = await fetchWithAuth('/api/v1/cipp/tenants/mappings/suggestions', { method: 'POST' });
        if (suggestionsRes.ok) {
          const payload = await suggestionsRes.json();
          setSuggestions(payload.suggestions ?? []);
          setOrgOptions(payload.orgs ?? []);
        }
      }
    } catch {
      // surfaced on save/test below
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the table's counts in step with the filter as it changes, without
  // needing a save: preview the current selection (preset or custom flags)
  // against every tenant, then re-fetch on load (saved filter).
  const fetchCounts = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (userImportFilter === 'custom') {
        qs.set('mode', 'custom');
        qs.set('includeGuests', String(customFilterFlags.includeGuests));
        qs.set('enabledOnly', String(customFilterFlags.enabledOnly));
        qs.set('licensedOnly', String(customFilterFlags.licensedOnly));
        qs.set('privilegedOnly', String(customFilterFlags.privilegedOnly));
        qs.set('licensedOrPrivileged', String(customFilterFlags.licensedOrPrivileged));
      } else {
        qs.set('preset', userImportFilter);
      }
      const res = await fetchWithAuth(`/api/v1/cipp/tenants/counts?${qs.toString()}`);
      if (res.ok) {
        const payload = (await res.json()) as {
          counts?: Array<{ cippTenantId: string; totalUsers: number | null; importCount: number | null; deviceCount: number | null }>;
        };
        const next: Record<string, { totalUsers: number | null; importCount: number | null; deviceCount: number | null }> = {};
        for (const c of payload.counts ?? []) {
          next[c.cippTenantId] = { totalUsers: c.totalUsers, importCount: c.importCount, deviceCount: c.deviceCount };
        }
        setTenantCounts(next);
      }
    } catch {
      // counts are best-effort; the table still renders
    }
  }, [userImportFilter, customFilterFlags]);

  useEffect(() => {
    void fetchCounts();
  }, [fetchCounts]);

  const openImportPreview = async (mapping: CippTenantMapping) => {
    try {
      const res = await fetchWithAuth(`/api/v1/cipp/tenants/${encodeURIComponent(mapping.cippTenantId)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userImportFilter: userImportFilter === 'custom' ? { mode: 'custom', ...customFilterFlags } : { preset: userImportFilter },
        }),
      });
      if (res.ok) {
        const payload = (await res.json()) as {
          users?: Array<{
            id: string | null;
            displayName: string | null;
            userPrincipalName: string | null;
            accountEnabled: boolean;
            licensed: boolean;
            privileged: boolean;
            userType: string | null;
          }>;
        };
        setImportPreview({
          cippTenantId: mapping.cippTenantId,
          tenantLabel: mapping.cippTenantName ?? mapping.cippTenantDomain ?? mapping.cippTenantId,
          users: payload.users ?? [],
        });
      }
    } catch {
      // surfaced via the Import column staying a count
    }
  };

  const save = async () => {
    setBusy(true);
    setStatus('');
    try {
      const body: Record<string, unknown> = {
        syncIntervalMinutes,
        importContacts,
        autoConfirmContacts,
        autoConfirmDomains,
        entraClientId,
        entraTenantId,
        entraEnabled,
        isActive,
        userImportFilter:
          userImportFilter === 'custom'
            ? { mode: 'custom', ...customFilterFlags }
            : { preset: userImportFilter },
      };
      // Only send non-empty credentials; empty strings fail min(1) on the
      // server, and the server falls back to the stored row when omitted.
      if (baseUrl.trim()) body.baseUrl = baseUrl;
      if (clientId.trim()) body.clientId = clientId;
      if (clientSecret) body.clientSecret = clientSecret;
      if (tenantId.trim()) body.tenantId = tenantId;
      if (entraClientSecret) body.entraClientSecret = entraClientSecret;
      const res = await fetchWithAuth('/api/v1/cipp/connection', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      setStatus(res.ok ? 'Connection saved.' : 'Save failed.');
      if (res.ok) {
        setClientSecret('');
        setEntraClientSecret('');
        await load();
      }
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await fetchWithAuth('/api/v1/cipp/connection/test', { method: 'POST' });
      const data = await res.json();
      setStatus(res.ok ? `Connected: ${data.tenants ?? '?'} tenants.` : `Test failed: ${data.error ?? 'unknown'}`);
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await fetchWithAuth('/api/v1/cipp/sync', { method: 'POST' });
      const data = await res.json();
      setStatus(
        res.ok
          ? `Synced: ${data.users_imported ?? '?'} users, ${data.groups ?? '?'} groups, ${data.devices ?? '?'} devices.`
          : `Sync failed: ${data.error ?? 'unknown'}`,
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  const mapTenant = async (mapping: CippTenantMapping, orgId: string | null, ignored = false) => {
    setBusyMapping(mapping.cippTenantId);
    try {
      await fetchWithAuth('/api/v1/cipp/tenants/mappings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cippTenantId: mapping.cippTenantId, orgId, ignored }),
      });
      await load();
    } finally {
      setBusyMapping(null);
    }
  };

  const suggestionFor = (mapping: CippTenantMapping) =>
    suggestions.find((x) => x.cippTenantId === mapping.cippTenantId) ?? null;


  const mappedOptions = mappings.filter((m) => m.orgId);
  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">CIPP</h3>
          {connection?.connected && (
            <span
              className={
                connection.is_active
                  ? 'rounded-full border border-green-500/30 bg-green-500/10 px-2.5 py-0.5 text-xs font-medium text-green-600'
                  : 'rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-xs text-white/60'
              }
            >
              {connection.is_active ? 'Active' : 'Inactive'}
            </span>
          )}
        </div>
        <p className="mb-4 text-sm text-white/70">
          One CIPP-API connection for this partner. Map each Breeze client to a CIPP tenant below, then sync to
          import that tenant&apos;s users into the mapped client.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            CIPP-API base URL
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://your-cipp-instance.example.com"
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            CIPP-API app client ID
            {connection?.hasClientId && (
              <CheckCircle2 className="ml-1 inline h-4 w-4 text-green-600" aria-label="Client ID configured" />
            )}
            <input
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            CIPP-API app client secret
            {connection?.hasClientSecret && (
              <CheckCircle2 className="ml-1 inline h-4 w-4 text-green-600" aria-label="Client secret configured" />
            )}
            <input
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={connection?.connected ? '•••••••• (leave blank to keep saved secret)' : ''}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Entra tenant ID
            <input
              type="text"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Sync interval (minutes)
            <input
              type="number"
              min={10}
              max={1440}
              value={syncIntervalMinutes}
              onChange={(e) => setSyncIntervalMinutes(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4"
            />
            Enabled (only enabled connections run the hourly sync)
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={importContacts}
              onChange={(e) => setImportContacts(e.target.checked)}
              className="h-4 w-4"
            />
            Import contacts from CIPP (hourly sync adds matched M365 users as contacts in the mapped client)
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={autoConfirmContacts}
              onChange={(e) => setAutoConfirmContacts(e.target.checked)}
              className="h-4 w-4"
            />
            Auto-confirm contacts added by CIPP (they arrive confirmed instead of showing the Unconfirmed badge)
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={autoConfirmDomains}
              onChange={(e) => setAutoConfirmDomains(e.target.checked)}
              className="h-4 w-4"
            />
            Auto-verify domains written by CIPP (the sync proves them through the CIPP backend)
          </label>
          <label className="text-sm sm:col-span-2">
            Contact Import Filter
            <select
              value={userImportFilter}
              onChange={(e) => setUserImportFilter(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            >
              {USER_FILTER_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
              <option value="custom">Custom</option>
            </select>
          </label>
          <div className="sm:col-span-2">
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-white/50">Contact Import Filter — query</p>
            <pre className="whitespace-pre-wrap rounded-lg border border-white/10 bg-black/30 px-3 py-2 font-mono text-xs text-white/80">
              {describeUserImportFilter(userImportFilter, customFilterFlags)}
            </pre>
            {userImportFilter === 'custom' && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ['includeGuests', 'Include guests'],
                    ['enabledOnly', 'Enabled only'],
                    ['licensedOnly', 'Licensed only'],
                    ['privilegedOnly', 'Privileged only'],
                    ['licensedOrPrivileged', 'Licensed or privileged'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={customFilterFlags[key]}
                      onChange={(e) =>
                        setCustomFilterFlags((prev) => ({ ...prev, [key]: e.target.checked }))
                      }
                      className="h-4 w-4"
                    />
                    {label}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void save()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium disabled:opacity-50">
            Save connection
          </button>
          <button type="button" disabled={busy} onClick={() => void test()} className="rounded-lg border border-white/20 px-4 py-2 text-sm">
            Test connection
          </button>
          <button type="button" disabled={busy || !connection?.connected} onClick={() => void sync()} className="rounded-lg border border-white/20 px-4 py-2 text-sm disabled:opacity-50">
            Sync now
          </button>
        </div>
        {status && <p className="mt-3 text-sm" data-cipp-status>{status}</p>}
        {connection?.connected && (
          <p className="mt-3 text-xs text-white/60">
            Last sync: {connection.last_sync_at ? new Date(connection.last_sync_at).toLocaleString() : 'never'} ({connection.last_sync_status ?? 'unknown'}){connection.last_sync_error && connection.last_sync_status !== 'ok' ? ` — ${connection.last_sync_error}` : ''}
          </p>
        )}
      </div>

      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">CIPP Entra App integration</h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setEntraSecurityOpen(true)}
              className="text-xs text-white/60 underline"
            >
              Security
            </button>
            <button
              type="button"
              onClick={() => setEntraExpanded((v) => !v)}
              className="text-xs text-white/60"
            >
              {entraExpanded ? 'Collapse' : 'Expand'}
            </button>
          </div>
        </div>
        <p className="mt-2 text-sm text-white/70">
          Store the CIPP Entra App (CIPP-SAM) credentials alongside the CIPP integration. The .env is manually edited by devs; the DB value is stored but not used yet. When devs are ready, they manually edit .env to point at CIPP-SAM.
        </p>
        {entraExpanded && (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="text-sm sm:col-span-2">
              Entra Client ID
              <input
                value={entraClientId}
                onChange={(e) => setEntraClientId(e.target.value)}
                placeholder="CIPP-SAM application (client) ID"
                className="mt-1 w-full rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-sm sm:col-span-2">
              Entra Client Secret
              <input
                type="password"
                value={entraClientSecret}
                onChange={(e) => setEntraClientSecret(e.target.value)}
                placeholder={connection?.hasEntraClientSecret ? 'Stored — enter to replace' : 'CIPP-SAM client secret'}
                autoComplete="new-password"
                className="mt-1 w-full rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-sm sm:col-span-2">
              Entra Tenant ID
              <input
                value={entraTenantId}
                onChange={(e) => setEntraTenantId(e.target.value)}
                placeholder="CIPP-SAM tenant ID"
                className="mt-1 w-full rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm"
              />
            </label>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                checked={entraEnabled}
                onChange={(e) => setEntraEnabled(e.target.checked)}
                className="h-4 w-4"
              />
              Enable CIPP Entra App integration
            </label>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Client mapper — Breeze clients to CIPP tenants</h3>
          {mappings.length > 0 && (
            <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-xs text-white/60">
              {mappings.filter((m) => !m.orgId && !m.ignored).length} unmapped · {suggestions.length} suggested
            </span>
          )}
        </div>
        <p className="mb-4 text-sm text-white/70">
          Map each CIPP tenant to a Breeze organization. Unmapped tenants are skipped during contact sync.
        </p>
        {mappings.length === 0 ? (
          <p className="text-sm text-white/60">No tenants yet. Save a connection, then run a sync to discover tenants.</p>
        ) : (
          <table className="min-w-full divide-y text-sm">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="px-3 py-2 font-medium">CIPP tenant</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Contacts</th>
                <th className="px-3 py-2 font-medium">Contacts to import</th>
                <th className="px-3 py-2 font-medium">Devices</th>
                <th className="px-3 py-2 font-medium">Breeze organization</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {[...mappings].sort((a, b) => Number(a.ignored ?? false) - Number(b.ignored ?? false)).map((mapping) => {
                const suggestion = mapping.orgId || mapping.ignored ? null : suggestionFor(mapping);
                return (
                  <tr key={mapping.id} className={mapping.ignored ? "opacity-50" : ""}>
                    <td className="px-3 py-2">
                      <div className="font-medium">{mapping.cippTenantName ?? mapping.cippTenantDomain ?? mapping.cippTenantId}</div>
                      {mapping.cippTenantDomain && <div className="text-xs text-white/50">{mapping.cippTenantDomain}</div>}
                    </td>
                    <td className="px-3 py-2 text-white/60">
                      {cippTenantStatusLabel(mapping) ??
                        (mapping.ignored ? 'Ignored' : mapping.orgId ? 'Mapped' : 'Unmapped')}
                    </td>
                    <td className="px-3 py-2 text-white/80">
                      {tenantCounts[mapping.cippTenantId]?.totalUsers ?? '—'}
                    </td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => void openImportPreview(mapping)}
                        title="See the M365 users this filter will import as contacts"
                        className="rounded-md border border-white/10 px-2.5 py-1 text-sm font-medium text-blue-400 hover:bg-white/5"
                      >
                        {tenantCounts[mapping.cippTenantId]?.importCount ?? '—'}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-white/80">
                      {tenantCounts[mapping.cippTenantId]?.deviceCount ?? '—'}
                    </td>
                    <td className="px-3 py-2">
                      {suggestion && (
                        <div className="mb-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 px-3 py-2 text-sm">
                          <span>
                            Suggested: {suggestion.orgName}
                            <span className="text-white/50"> ({suggestion.reason})</span>
                          </span>
                          <button
                            type="button"
                            disabled={busyMapping === mapping.cippTenantId}
                            onClick={() => void mapTenant(mapping, suggestion.orgId)}
                            className="rounded-md bg-blue-600 px-3 py-1 text-xs font-medium disabled:opacity-50"
                          >
                            Accept
                          </button>
                        </div>
                      )}
                      <select
                        value={mapping.ignored ? 'ignored' : mapping.orgId ?? ''}
                        disabled={busyMapping === mapping.cippTenantId}
                        onChange={(e) => {
                          if (e.target.value === 'ignored') {
                            void mapTenant(mapping, null, true);
                          } else {
                            void mapTenant(mapping, e.target.value || null, false);
                          }
                        }}
                        aria-label={`Map ${mapping.cippTenantName ?? mapping.cippTenantDomain ?? mapping.cippTenantId} to a Breeze organization`}
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm outline-hidden focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
                      >
                        <option value="">Unmapped</option>
                        <option value="ignored">Ignored</option>
                        {orgOptions
                          .filter((org) => org.id === mapping.orgId || !mappings.some((m) => m.cippTenantId !== mapping.cippTenantId && m.orgId === org.id))
                          .map((org) => (
                          <option key={org.id} value={org.id}>
                            {org.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
            <p className="sr-only">{tIntegrations('integrationsPage.cipp')}</p>
      {importPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setImportPreview(null)}>
          <div
            className="max-h-[80vh] w-full max-w-lg overflow-auto rounded-xl border border-white/10 bg-neutral-900 p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">
                Users to import — {importPreview.tenantLabel} ({importPreview.users.length})
              </h3>
              <button type="button" onClick={() => setImportPreview(null)} className="rounded-md border border-white/10 px-2 py-1 text-sm">
                Close
              </button>
            </div>
            {importPreview.users.length === 0 ? (
              <p className="text-sm text-white/60">No users match this filter.</p>
            ) : (
              <ul className="divide-y divide-white/5 text-sm">
                {importPreview.users.map((u, i) => (
                  <li key={u.id ?? `${u.userPrincipalName}-${i}`} className="flex flex-wrap items-center justify-between gap-2 px-1 py-2">
                    <span>
                      {u.displayName ?? u.userPrincipalName ?? 'Unknown user'}
                      {u.userPrincipalName && <span className="text-white/50"> ({u.userPrincipalName})</span>}
                    </span>
                    <span className="flex gap-1">
                      {u.accountEnabled && (
                        <span className="rounded-full border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-xs text-green-600">Enabled</span>
                      )}
                      {u.licensed && (
                        <span className="rounded-full border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-xs text-green-600">Licensed</span>
                      )}
                      {u.privileged && (
                        <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs text-amber-500">Privileged</span>
                      )}
                      {u.userType === 'Guest' && (
                        <span className="rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-xs text-white/60">Guest</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {entraSecurityOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="max-w-lg rounded-xl border border-white/10 bg-[var(--card)] p-6 space-y-4">
            <h3 className="text-lg font-semibold text-[var(--foreground)]">CIPP Entra App security</h3>
            <div className="space-y-3 text-sm text-[var(--muted-foreground)]">
              <p>
                <strong>How to find the CIPP Entra App:</strong> In CIPP, go to Settings → App Registrations. Find the app named "CIPP-SAM" (or your custom name). Copy the Application (client) ID and the Directory (tenant) ID.
              </p>
              <p>
                <strong>Add a unique secret:</strong> In the app registration, go to Certificates &amp; secrets → New client secret. Add a description like "BreezeRMM" and set the expiry. Copy the secret value immediately — it is shown only once.
              </p>
              <p>
                <strong>Why a unique secret:</strong> CIPP-SAM is shared by all CIPP instances. Adding a unique secret for BreezeRMM lets you rotate it independently, and you can see in Entra ID which app is using which secret.
              </p>
              <p>
                <strong>Where the secret is stored:</strong> The secret is encrypted at rest in the database (same encryption as the CIPP API key). It is never exposed in the API response — only a boolean flag indicates whether it is set.
              </p>
              <p>
                <strong>When the secret is used:</strong> The DB value is stored but not used yet. Devs manually edit .env to point at CIPP-SAM when ready. The native Graph code stays untouched; it reads from .env.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setEntraSecurityOpen(false)}
              className="w-full rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

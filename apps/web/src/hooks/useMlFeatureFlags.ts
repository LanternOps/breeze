import { useCallback, useEffect, useState } from 'react';
import { fetchForOrg } from '@/lib/orgFetch';
import { useOrgStore } from '../stores/orgStore';

export type MlFeatureFlagName =
  | 'ml.alert_correlation.enabled'
  | 'ml.rca.enabled'
  | 'ml.metric_rollups.enabled'
  | 'ml.anomalies.enabled'
  | 'ml.anomalies.v1_shadow.enabled'
  | 'ml.anomalies.create_alerts'
  | 'ml.remediation_suggestions.enabled'
  | 'ml.ticket_triage.enabled'
  | 'ml.device_reliability.enabled'
  | 'ml.user_risk_v0.enabled'
  | 'ml.user_risk_v1.enabled';

export type MlFeatureFlagResolution = {
  flag: MlFeatureFlagName;
  enabled: boolean;
  defaultEnabled: boolean;
  /** Value with no org override (partner setting or default). Older API builds omit it. */
  inheritedEnabled?: boolean;
  inheritedSource?: 'partner_settings' | 'default';
  source: string;
};

type MlFeatureFlagsResponse = {
  mlFeatureFlags?: Partial<Record<MlFeatureFlagName, MlFeatureFlagResolution>>;
  data?: Partial<Record<MlFeatureFlagName, MlFeatureFlagResolution>>;
};

/**
 * The ML feature flags of one organization: the header's, or `orgId` for a part
 * that stands on a record of its own organization. Without either there is
 * nothing to ask for and every flag counts as on. While not `enabled` nothing
 * is asked.
 */
export function useMlFeatureFlags(orgId?: string, enabled = true) {
  const [flags, setFlags] = useState<Partial<Record<MlFeatureFlagName, MlFeatureFlagResolution>>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The /config/ml-feature-flags endpoint resolves flags per organization and
  // returns 400 without an org context, so scope the request to the record's org, else the active one.
  const currentOrgId = useOrgStore((state) => state.currentOrgId);

  const forOrgId = orgId || currentOrgId;

  const load = useCallback(async () => {
    // No active org (e.g. the "All orgs" scope) → there's nothing to resolve
    // flags against. Skip the request rather than firing one that 400s, and
    // treat it as loaded with no overrides (every flag stays enabled).
    if (!forOrgId) {
      setFlags({});
      setError(null);
      setLoaded(true);
      return;
    }
    try {
      const response = await fetchForOrg(orgId, '/config/ml-feature-flags');
      if (!response.ok) {
        throw new Error(`Failed to load ML feature flags (${response.status})`);
      }
      const body = await response.json() as MlFeatureFlagsResponse;
      setFlags(body.mlFeatureFlags ?? body.data ?? {});
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ML feature flags');
    } finally {
      setLoaded(true);
    }
  }, [orgId, forOrgId]);

  useEffect(() => {
    if (enabled) void load();
  }, [load, enabled]);

  const isDisabled = useCallback((flag: MlFeatureFlagName) => loaded && flags[flag]?.enabled === false, [flags, loaded]);

  return { flags, loaded, error, isDisabled, reload: load };
}

import { useCallback, useEffect, useRef, useState } from 'react';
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

type Flags = Partial<Record<MlFeatureFlagName, MlFeatureFlagResolution>>;

/** One organization's answer. `orgId` null: no organization, nothing to ask. */
interface Answer { orgId: string | null; flags: Flags; error: string | null }

const NO_FLAGS: Flags = {};

/**
 * The reads under way, by organization, shared by the parts of a page that ask at
 * the same time. In-flight only, as `lib/api/partnersMe.ts` does it: once a read
 * settles, the next caller asks again. `fresh` never joins an older read.
 */
const inflight = new Map<string, Promise<Flags>>();

function readFlags(orgId: string | undefined, forOrgId: string, fresh: boolean): Promise<Flags> {
  const underWay = fresh ? undefined : inflight.get(forOrgId);
  if (underWay) return underWay;
  const read = (async () => {
    const response = await fetchForOrg(orgId, '/config/ml-feature-flags');
    if (!response.ok) {
      throw new Error(`Failed to load ML feature flags (${response.status})`);
    }
    const body = await response.json() as MlFeatureFlagsResponse;
    return body.mlFeatureFlags ?? body.data ?? NO_FLAGS;
  })();
  inflight.set(forOrgId, read);
  const clear = () => { if (inflight.get(forOrgId) === read) inflight.delete(forOrgId); };
  read.then(clear, clear);
  return read;
}

export interface MlFeatureFlagsOptions {
  /** While false nothing is asked. */
  enabled?: boolean;
  /** An answer of the same organization younger than this is taken again instead of asked for. */
  maxAgeMs?: number;
}

/**
 * The ML feature flags of one organization: the header's, or `orgId` for a part
 * that stands on a record of its own organization. Without either there is
 * nothing to ask for and every flag counts as on.
 *
 * The flags always belong to the organization of this render: after a change of
 * organization nothing is `loaded` until its own answer is there.
 */
export function useMlFeatureFlags(orgId?: string, { enabled = true, maxAgeMs = 0 }: MlFeatureFlagsOptions = {}) {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const latestRequest = useRef(0);
  const goodAnswers = useRef(new Map<string, { at: number; flags: Flags }>());
  // The /config/ml-feature-flags endpoint resolves flags per organization and
  // returns 400 without an org context, so scope the request to the record's org, else the active one.
  const currentOrgId = useOrgStore((state) => state.currentOrgId);

  const forOrgId = orgId || currentOrgId || null;

  const load = useCallback(async (fresh = false) => {
    const request = ++latestRequest.current;
    // No active org (e.g. the "All orgs" scope) → there's nothing to resolve
    // flags against. Skip the request rather than firing one that 400s, and
    // treat it as loaded with no overrides (every flag stays enabled).
    if (!forOrgId) {
      setAnswer({ orgId: null, flags: NO_FLAGS, error: null });
      return;
    }
    let flags = NO_FLAGS;
    let error: string | null = null;
    try {
      flags = await readFlags(orgId, forOrgId, fresh);
      goodAnswers.current.set(forOrgId, { at: Date.now(), flags });
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load ML feature flags';
    }
    if (request !== latestRequest.current) return;
    // A failed read says nothing new: what this organization answered before stays.
    setAnswer((before) => ({ orgId: forOrgId, flags: error && before?.orgId === forOrgId ? before.flags : flags, error }));
  }, [orgId, forOrgId]);

  useEffect(() => {
    if (!enabled) return;
    const known = forOrgId ? goodAnswers.current.get(forOrgId) : undefined;
    if (known && Date.now() - known.at < maxAgeMs) {
      // Also outdates a request for another organization that is still out.
      latestRequest.current++;
      setAnswer({ orgId: forOrgId, flags: known.flags, error: null });
      return;
    }
    void load();
  }, [load, enabled, forOrgId, maxAgeMs]);

  const reload = useCallback(() => load(true), [load]);

  const own = answer?.orgId === forOrgId ? answer : null;
  const flags = own?.flags ?? NO_FLAGS;
  const loaded = own !== null;
  const isDisabled = useCallback((flag: MlFeatureFlagName) => flags[flag]?.enabled === false, [flags]);

  return { flags, loaded, error: own?.error ?? null, isDisabled, reload };
}

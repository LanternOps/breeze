import type { HiddenFeatureKey } from '../featureMaturity';

/**
 * Every surface a hidden feature owns. Contract tests in the API and web enumerate outward from
 * the real surfaces (mounted routes, pages, tools, workers) and check each owned one is gated.
 */
export interface HiddenFeatureOwnership {
  readonly key: HiddenFeatureKey;
  readonly scope: 'whole' | 'sub';
  /** Contract tests assert this key's gating only once true. The owning change flips it. */
  readonly enforced: boolean;
  /**
   * Full API paths as registered in Hono (`/api/v1/...`, params as `:name`). A registration is
   * owned when its normalised path equals an entry or starts with `entry + '/'`
   * (normalise: every `/:param` segment → `/:p`). Includes public callbacks.
   */
  readonly apiRoutes: readonly string[];
  /** Web page paths (Astro routes, `[id]` written as `:id`), same prefix rule. Also drives palette recents/quick-action filtering. */
  readonly webPaths: readonly string[];
  /** Repo-relative web files that render a sub-surface; each must contain the gate. */
  readonly webComponents: readonly string[];
  /** Registered AI tool names of this feature. Drives the AI/MCP maturity filter. */
  readonly aiTools: readonly string[];
  /** Outward enumeration: every registered tool name matching this must be in `aiTools` or `aiToolExceptions`. */
  readonly aiToolPattern?: RegExp;
  readonly aiToolExceptions?: Readonly<Record<string, string>>; // name → reason
  /** WORKER_REGISTRY names + the module that must call isFeatureVisible/assertFeatureVisible with this key. */
  readonly workers: readonly { readonly name: string; readonly module: string }[];
  readonly workerPattern?: RegExp;
  /** EVENT_SUBSCRIBER_IDS entries + module, same rule as workers. */
  readonly eventSubscribers: readonly { readonly id: string; readonly module: string }[];
  /** Phrases that must not appear in rendered AI prompts while hidden. */
  readonly promptPhrases: readonly string[];
}

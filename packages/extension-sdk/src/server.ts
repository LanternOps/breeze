import type { Context, Hono } from 'hono';

export interface ExtensionJobDefinition {
  name: string;
  cron: string;
  handler: () => Promise<void>;
}

export interface ExtensionAiTool {
  definition: { name: string; description: string; input_schema: Record<string, unknown> };
  tier: 1 | 2 | 3 | 4;
  handler: (input: Record<string, unknown>, auth: unknown) => Promise<string>;
  deviceArgs?: readonly string[];
}

export interface ExtensionRegistrar {
  mountRoute(app: Hono): void;
  registerJob(job: ExtensionJobDefinition): void;
  registerAiTool(name: string, tool: ExtensionAiTool): void;
}

/**
 * Outcome codes an extension can branch on. Anything else is an unexpected error.
 *
 * `not_configured` is deliberately distinct from `ai_unavailable`: it means the
 * deployment has no AI provider at all (no platform key, no partner BYOK key) —
 * the normal self-hosted shape — so a feature should DEGRADE (skip the AI step)
 * rather than fail and retry. `ai_unavailable` means a provider was configured
 * but is not usable right now (broken/rejected BYOK key, provider outage), which
 * must stay visible instead of silently falling back to another billing source.
 */
export type ExtensionAiErrorCode =
  | 'ai_unavailable'
  | 'not_configured'
  | 'budget_exceeded'
  | 'rate_limited';

export interface ExtensionAiErrorOptions {
  /**
   * `true` when no amount of retrying can clear this failure — only a human
   * changing configuration, a plan, or a budget will. See the class doc.
   */
  permanent?: boolean;
}

/**
 * An expected AI failure, carrying BOTH a code (what went wrong) and a
 * `permanent` flag (whether retrying can ever help).
 *
 * The two are deliberately orthogonal, because the code alone does not answer
 * the retry question and treating it as if it did is what burned an ingest job
 * to `failed` on a config typo:
 *
 *  - `budget_exceeded` is transient when it comes from a daily/monthly spend
 *    cap (those roll over) and PERMANENT when it comes from the org's AI switch
 *    being off or the partner being on a plan without AI.
 *  - `ai_unavailable` is transient for a provider outage or a rejected partner
 *    key (an operator must see those stay loud) and PERMANENT when the
 *    requested model id is not one the partner has enabled for extension use —
 *    a configuration error that every retry will reproduce exactly.
 *
 * Callers that retry (job runners, ingest phases) must branch on `permanent`,
 * not on the code. `permanent` defaults to `false`: a host built before this
 * field existed, or any two-argument construction, keeps the old "retry may
 * help" meaning rather than silently draining a phase.
 */
export class ExtensionAiError extends Error {
  readonly permanent: boolean;

  constructor(
    public readonly code: ExtensionAiErrorCode,
    message: string,
    options: ExtensionAiErrorOptions = {},
  ) {
    super(message);
    this.name = 'ExtensionAiError';
    this.permanent = options.permanent ?? false;
  }
}

export interface ExtensionAiInvokeInput {
  orgId: string;
  /** Stable surface tag for audit/cost attribution, e.g. 'workspace_enrichment'. */
  surface: string;
  /** Acting principal, for rate limiting + audit. 'system' for host-triggered runs. */
  principal: { type: 'user' | 'agent' | 'system'; id: string | null };
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  maxTokens: number;
  /** Optional: a model id the partner has enabled for extension use; the host maps it to that offering. Omit to use the partner's `extension_content` default. */
  model?: string;
}

export interface ExtensionAiInvokeResult {
  text: string; // concatenated text blocks of the response
  model: string;
  billingSource: 'platform' | 'partner_key';
  usage: { inputTokens: number; outputTokens: number };
}

export interface ExtensionAiContext {
  /**
   * Metered LLM call: the host resolves the org's provider (partner BYOK or
   * platform), enforces rate limits and org budget, performs the call, and
   * records usage BEFORE resolving. Throws ExtensionAiError for expected
   * failure modes; never falls back across billing sources.
   */
  invoke(input: ExtensionAiInvokeInput): Promise<ExtensionAiInvokeResult>;
}

/**
 * Host-resolved authorization attached to each authenticated extension request.
 *
 * Extensions must use this capability instead of treating tenant reachability
 * (`scope`, `orgId`, or an organization allowlist) as product authority. The
 * host owns wildcard matching, live role resolution, MFA feature semantics and
 * permission-cache invalidation; extensions receive only the decisions needed
 * at their route boundary.
 */
export interface ExtensionRequestAuthorization {
  hasPermission(resource: string, action: string): boolean;
  mfaSatisfied: boolean;
  /** Undefined means the resolved role has no site restriction. */
  allowedSiteIds?: readonly string[];
}

export interface ExtensionRuntimeContext {
  db: Record<string, unknown> & { execute(query: unknown): Promise<unknown> };
  secrets: {
    encryptForColumn(table: string, column: string, plaintext: string): string;
    decryptForColumn(table: string, column: string, ciphertext: string): string;
  };
  audit(event: Record<string, unknown>): Promise<void>;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>): void;
  config: Readonly<Record<string, unknown>>;
  tenancy: {
    /**
     * The org ids this extension is currently activated for (enabled installs
     * only) — the set a background sweep should iterate instead of enumerating
     * tenants itself. Fresh host-side read per call, in the HOST's system
     * scope; the extension never self-elevates.
     *
     * Throws for `installScope: "server"` extensions (there is no per-org
     * install set) and on any read failure — an unreadable set must never be
     * mistaken for an empty one. `[]` always means "activated for no orgs".
     */
    installedOrgs(): Promise<string[]>;
  };
  /** Optional metered LLM invocation capability — older hosts may not provide it. */
  ai?: ExtensionAiContext;
  /**
   * The response the host's own error handler gives for `error` (for example
   * a database saturation or statement timeout answered as 503), or undefined
   * when the host has no specific answer. An extension's `app.onError`
   * replaces the host's on its routes, so it should call this before its own
   * fallback. Older hosts may not provide it.
   */
  errorResponse?(error: unknown, c: Context): Response | undefined;
}

export interface BreezeExtensionV1 {
  register(registrar: ExtensionRegistrar, context: ExtensionRuntimeContext): void | Promise<void>;
}

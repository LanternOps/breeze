import { fetchWithAuth } from "../../stores/auth";
import { readBody } from "../shared/states";

export type SoftwarePolicyRule = {
  name: string;
  vendor?: string;
  minVersion?: string;
  maxVersion?: string;
  reason?: string;
  catalogId?: string;
  permittedOnly?: boolean;
  literalName?: boolean;
  autoRemove?: boolean;
  /** When a denial started. Set by the server, never sent. */
  since?: string;
};

export type SoftwarePolicy = {
  id: string;
  name: string;
  description?: string;
  // null = partner-wide ("All organizations") template (#2126). Optional
  // because client-side prefill drafts (not yet server rows) omit it.
  orgId?: string | null;
  partnerId?: string | null;
  // Non-null = generated from a configuration policy's feature link; the API
  // answers 409 managed_software_policy_read_only on PATCH/DELETE/remediate.
  managedByLinkId?: string | null;
  mode: "allowlist" | "blocklist" | "audit";
  rules?: {
    software: SoftwarePolicyRule[];
    allowUnknown?: boolean;
    // Programs whose administrator requests the policy answers. The editor shows
    // their number; a save does not send them.
    executable?: unknown[];
    // The opposite answers beside `software`: on a blocklist, and on an allowlist.
    approved?: SoftwarePolicyRule[];
    denied?: SoftwarePolicyRule[];
  };
  isActive: boolean;
  enforceMode: boolean;
  remediationOptions?: {
    autoUninstall?: boolean;
    autoInstall?: boolean;
    gracePeriod?: number;
    // Not shown in the editor; a save sends it back as stored.
    cooldownMinutes?: number;
  } | null;
  createdAt?: string;
  updatedAt?: string;
  /** Goes up with each save. */
  approvalGeneration?: number;
};

export type SoftwarePolicyRows = { rows: SoftwarePolicy[]; total: number };

const PAGE = 200;
/** 5,000 policies; the list says when there are more. */
const MAX_PAGES = 25;

/**
 * All active, or all inactive, policies: `GET /software-policies` gives at most
 * 200 at a time, newest change first. When their number changes while the pages
 * are read, a policy can be between two pages: they are read again. `total` is the server's own number, never
 * less than the rows.
 */
export async function readSoftwarePolicies(
  isActive: boolean,
  signal?: AbortSignal,
  attempts = 3,
): Promise<SoftwarePolicyRows> {
  const rows = new Map<string, SoftwarePolicy>();
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `/software-policies?limit=${PAGE}&isActive=${isActive}${page > 0 ? `&offset=${page * PAGE}` : ""}`;
    const body = await readBody<{ data?: unknown; pagination?: { total?: unknown } } | null>(
      await fetchWithAuth(url, signal ? { signal } : undefined),
    );
    if (!Array.isArray(body?.data)) throw new Error("software policies: malformed response");
    const read = body.data as SoftwarePolicy[];
    const counted = Number(body.pagination?.total) || 0;
    if (page > 0 && counted !== total && attempts > 1) return readSoftwarePolicies(isActive, signal, attempts - 1);
    total = counted;
    for (const policy of read) if (!rows.has(policy.id)) rows.set(policy.id, policy);
    if (read.length < PAGE || (page + 1) * PAGE >= total) break;
  }
  return { rows: [...rows.values()], total: Math.max(total, rows.size) };
}

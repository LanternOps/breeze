import { useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, type RunActionOptions } from '../../lib/runAction';

// How inbound mail from an unmatched ("unknown") sender is handled. Mirrors the
// API's PartnerInboundPolicy union (settings.ticketing.inbound.unknownSenderMode).
export type UnknownSenderMode = 'quarantine' | 'triage' | 'drop';

export interface InboundConfig {
  enabled: boolean;
  address: string;
  addressOverride: string | null;
  inboundLocalPart: string | null;
  defaultTriageOrgId: string | null;
  autoresponderEnabled: boolean;
  unknownSenderMode: UnknownSenderMode;
  dropUnverifiedSenders: boolean;
  // File a staff member's forward under the ORIGINAL sender's customer org.
  // Absent on an older API -> treated as off.
  staffForwardRouting?: boolean;
  // users.id every new inbound ticket falls back to when no routing rule
  // assigns it; null = unassigned. Absent on an older API -> treated as none.
  // Edited on the Routing tab (InboundFallbackAssigneeEditor), carried through
  // every save of this object by both surfaces.
  defaultAssigneeUserId?: string | null;
  autoresponseSubject: string | null;
  autoresponseBody: string | null;
  // Reply-content mode. Not edited by the card, but carried through so a save
  // preserves a value set via the API (the PATCH route replaces the inbound
  // sub-object wholesale — an omitted field is destroyed).
  fullMessageReply: boolean;
  slug: string;
  domainConfigured: boolean;
  // Connected mailboxes of every kind (Microsoft 365 and Google). Absent on an older
  // API -> 0.
  connectedMailboxCount?: number;
  // How many of them are Microsoft 365 mailboxes, which also send. Absent on an
  // older API -> not known.
  connectedM365MailboxCount?: number;
  // Mirrors the API's IS_HOSTED. Absent (older API) is treated as hosted.
  isHosted?: boolean;
}

// A row from GET /orgs/partners/me/default-assignee-candidates: exactly the
// users the API accepts as the default assignee.
export interface AssigneeOption {
  id: string;
  name: string | null;
  email: string;
}

/**
 * Whether email-to-ticket is on, as the newest read or save says it, for the
 * cards that show it beside the one that edits it (the connected mailboxes).
 * `enabled` is undefined until a read succeeded: nothing is claimed then.
 * `saving` holds every control of the setting, because a save replaces the
 * whole inbound object.
 */
interface InboundSwitch {
  enabled: boolean | undefined;
  saving: boolean;
}
const UNKNOWN: InboundSwitch = { enabled: undefined, saving: false };
let inboundSwitch = UNKNOWN;
let saves = 0;
const listeners = new Set<() => void>();

function publish(next: Partial<InboundSwitch>): void {
  inboundSwitch = { ...inboundSwitch, ...next };
  listeners.forEach((listener) => listener());
}

/** A page that opens again, maybe for somebody else, starts without an old answer. */
export function forgetInboundSwitch(): void {
  publish({ enabled: undefined });
}

export function useInboundSwitch(): InboundSwitch {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => inboundSwitch,
    () => UNKNOWN,
  );
}

/** GET /ticket-config -> the inbound block. Throws, with the `status`, when the response is not OK. */
export async function fetchInboundConfig(): Promise<InboundConfig> {
  const savesBefore = saves;
  const res = await fetchWithAuth('/ticket-config');
  if (!res.ok) throw Object.assign(new Error(`ticket-config load failed: ${res.status}`), { status: res.status });
  const body = (await res.json()) as { data: { inbound: InboundConfig } };
  // A read that was sent before a save answers with the setting of before it.
  if (savesBefore === saves) publish({ enabled: body.data.inbound.enabled });
  return { ...body.data.inbound, inboundLocalPart: body.data.inbound.inboundLocalPart ?? null };
}

/** Candidates filtered server-side by the same rule the save enforces. Degrades to []. */
export async function fetchAssigneeCandidates(): Promise<AssigneeOption[]> {
  try {
    const res = await fetchWithAuth('/orgs/partners/me/default-assignee-candidates');
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: AssigneeOption[] };
    return Array.isArray(body.data) ? body.data.filter((u) => u.id) : [];
  } catch {
    return [];
  }
}

/**
 * The COMPLETE ticketing.inbound object. PATCH /orgs/partners/me deep-merges
 * `ticketing` one level but replaces the `inbound` sub-object wholesale, so any
 * omitted inbound field is destroyed (this also retires the legacy
 * `triageUnknownSenders` key, which we no longer send). `address` is included
 * ONLY for a real self-hosted override, never the derived value.
 *
 * The single serializer for BOTH InboundEmailCard and the Routing tab's fallback
 * assignee editor, so the two cannot fork what a save preserves.
 */
export function buildInboundPayload(next: InboundConfig): Record<string, unknown> {
  const inbound: Record<string, unknown> = {
    enabled: next.enabled,
    defaultTriageOrgId: next.defaultTriageOrgId,
    autoresponderEnabled: next.autoresponderEnabled,
    unknownSenderMode: next.unknownSenderMode,
    dropUnverifiedSenders: next.dropUnverifiedSenders,
    staffForwardRouting: next.staffForwardRouting === true,
    defaultAssigneeUserId: next.defaultAssigneeUserId ?? null,
    autoresponseSubject: next.autoresponseSubject,
    autoresponseBody: next.autoresponseBody,
    ...(next.fullMessageReply ? { fullMessageReply: true } : {}),
  };
  if (next.addressOverride) inbound.address = next.addressOverride;
  return inbound;
}

/** Why the server refused the setting, in the reader's words (`friendly` of a save), for every control that saves it. */
export function inboundSaveRefusal(t: TFunction<'settings'>): (code: string) => string | undefined {
  return (code) =>
    code === 'ORG_NOT_ACCESSIBLE'
      ? t('settings:inboundEmail.orgNotAccessible')
      : code === 'DEFAULT_ASSIGNEE_NOT_ASSIGNABLE'
        ? t('settings:inboundEmail.defaultAssigneeNotAssignable')
        : undefined;
}

type SaveOptions = Pick<RunActionOptions<unknown>, 'errorFallback' | 'successMessage' | 'friendly' | 'onUnauthorized'>;

/** PATCH the complete inbound object through runAction (callers own the catch). */
export async function saveInboundConfig(next: InboundConfig, opts: SaveOptions): Promise<unknown> {
  publish({ saving: true });
  try {
    const answer = await runAction({
      ...opts,
      request: () =>
        fetchWithAuth('/orgs/partners/me', {
          method: 'PATCH',
          body: JSON.stringify({ settings: { ticketing: { inbound: buildInboundPayload(next) } } }),
        }),
    });
    saves += 1;
    publish({ enabled: next.enabled });
    return answer;
  } finally {
    publish({ saving: false });
  }
}

/**
 * Turns email-to-ticket on from outside the card that edits the setting: with a
 * fresh read, because the save replaces the whole object. Callers own the catch.
 * False when nothing was sent, because another save runs.
 */
export async function turnOnInbound(opts: SaveOptions): Promise<boolean> {
  if (inboundSwitch.saving) return false;
  publish({ saving: true });
  try {
    await saveInboundConfig({ ...(await fetchInboundConfig()), enabled: true }, opts);
    return true;
  } finally {
    publish({ saving: false });
  }
}

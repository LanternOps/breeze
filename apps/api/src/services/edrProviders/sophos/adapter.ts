import { z } from 'zod';
import type { EdrActionKey } from '@breeze/shared';
import { parseVendorDate } from '../normalize';
import {
  EdrProviderRequestError,
  type EdrActionRequest,
  type EdrActionResult,
  type EdrActionSupport,
  type EdrActionTargetFacts,
  type EdrAdapterContext,
  type EdrDetectionPage,
  type EdrDetectionStatusUpdate,
  type EdrProviderAdapter,
  type EdrReconcileVerdict,
  type EdrTestResult,
  type VendorEdrTenant,
  type VendorEdrTenantRef,
} from '../types';
import { SOPHOS_HOST_ALLOWLIST, SOPHOS_MAX_PAGES, SophosClient, type SophosAlert, type SophosTenantRef } from './client';
import {
  alertDisposition, alertState, isKnownAlertCategory, toStatusUpdate, toVendorDetection, toVendorEndpoint, toVendorTenant, validTenantOrigin,
} from './normalize';

// [U] The real lengths are not documented; tighten after the owner lab.
const credentialsSchema = z.object({
  clientId: z.string().trim().min(8).max(128),
  clientSecret: z.string().trim().min(16).max(512),
}).strict();

const DAY_MS = 86_400_000;
/** Re-read behind the cursor, for alerts Sophos indexes late. Upserts are idempotent. */
const OVERLAP_MS = 15 * 60_000;
const FIRST_SYNC_LOOKBACK_DAYS = 30;
/**
 * `raisedAt` is when an alert was triggered, so a device that was offline delivers alerts far behind
 * the cursor. Once a day a tenant is read again this far back.
 */
const LATE_LOOKBACK_DAYS = 7;
/** By-id reads per re-read call that may confirm an absent alert; the rest wait for the next run. */
export const SOPHOS_MAX_CLOSURE_CONFIRMATIONS = 5;
/** What Sophos enforces: these are hard limits. */
const ENFORCED = { perMinute: 100, perDay: 200_000 };
/**
 * Sophos only recommends this one, so it never stops a run (one inventory of a large partner needs
 * more). It paces how often runs are planned: the scheduler sees each call as this many, which makes
 * the enforced minute limit fill up at the recommended hourly rate.
 */
const RECOMMENDED_PER_HOUR = 1000;
const PACE = (ENFORCED.perMinute * 60) / RECOMMENDED_PER_HOUR;
const ACTIONS: readonly EdrActionKey[] = ['isolate', 'unisolate', 'scan'];

function clientFor(ctx: EdrAdapterContext): SophosClient {
  const parsed = credentialsSchema.safeParse(ctx.creds);
  if (!parsed.success) {
    // Never echo the stored value: only that it is malformed.
    throw new EdrProviderRequestError('Sophos Central credentials are invalid', { code: 'config', reauth: false, scope: 'connection' });
  }
  // The client keeps no state of its own: the token lives in ctx.runCache, tenant facts in each call.
  return new SophosClient({ creds: parsed.data, fetch: ctx.fetch, limiter: ctx.limiter, runCache: ctx.runCache });
}

const refOf = (t: VendorEdrTenantRef): SophosTenantRef => ({ tenantId: t.vendorTenantId, apiHost: t.apiHost });

function rootChanged(): EdrProviderRequestError {
  return new EdrProviderRequestError('The Sophos credential now belongs to another account; re-enter the connection credentials', {
    code: 'root_changed', scope: 'connection', reauth: true,
  });
}

function tenantError(code: string, message: string): EdrProviderRequestError {
  return new EdrProviderRequestError(message, { code, scope: 'tenant', reauth: false });
}

/** Fixed text: the framework shows equal warnings of many tenants once. */
const ODD_STATUS = 'alerts: unrecognised status kept as open';

const LOOKBACK_CUT_OFF = 'alerts: the daily look-back was cut off at its page limit';

const TOO_MANY = 'Acknowledge alerts that are no longer needed in Sophos Central, then sync again';

interface AlertCursor { from: Date; lookback: Date | null }

/**
 * `{ v: 1, from, lookback? }`; anything else is a first sync. A `from` in the future is pulled back
 * to now. `lookback` is the time of the last daily look-back; missing, unreadable or in the future
 * means one is due.
 */
function parseCursor(raw: string | null, now: Date): AlertCursor | null {
  if (!raw) return null;
  try {
    const c = z.object({ v: z.literal(1), from: z.iso.datetime(), lookback: z.iso.datetime().optional().catch(undefined) }).safeParse(JSON.parse(raw));
    if (!c.success) return null;
    const lookback = c.data.lookback ? new Date(c.data.lookback) : null;
    return { from: new Date(Math.min(Date.parse(c.data.from), now.getTime())), lookback: lookback && lookback <= now ? lookback : null };
  } catch {
    return null;
  }
}

function writeCursor(c: AlertCursor): string {
  return JSON.stringify({ v: 1, from: c.from.toISOString(), ...(c.lookback ? { lookback: c.lookback.toISOString() } : {}) });
}

/** Latest `raisedAt` (never past now), or null. */
function newestRaisedAt(alerts: SophosAlert[], now: Date): Date | null {
  const times = alerts.map((a) => parseVendorDate(a.raisedAt)?.getTime()).filter((t): t is number => t !== undefined);
  return times.length > 0 ? new Date(Math.min(Math.max(...times), now.getTime())) : null;
}

/** Oldest first with a time on every alert: only then is "read up to here" a safe place to continue. */
function isOldestFirst(alerts: SophosAlert[]): boolean {
  let last = Number.NEGATIVE_INFINITY;
  for (const a of alerts) {
    const t = parseVendorDate(a.raisedAt)?.getTime();
    if (t === undefined || t < last) return false;
    last = t;
  }
  return true;
}

export const sophosAdapter: EdrProviderAdapter = {
  key: 'sophos',
  label: 'Sophos Central',
  credentialsSchema,
  credentialFields: [
    { name: 'clientId', label: 'Client ID', secret: false, required: true },
    { name: 'clientSecret', label: 'Client secret', secret: true, required: true },
  ],
  baseUrlPolicy: null,
  hostAllowlist: SOPHOS_HOST_ALLOWLIST,
  capabilities: {
    tenantModel: 'partner', // static; what THIS credential reaches is the connection's vendor_root_type
    perTenantHost: true,
    detectionDelivery: 'poll', // the vendor has no push API
    detectionStatusModel: 'reread_open_on_inventory', // an alert is not listed again when it changes
    closesAbsentDetections: true, // two signals, see rereadDetectionStatus; false if the owner lab disproves them
    actions: ACTIONS,
    endpointIdentifiers: ['hostname', 'fqdn', 'mac', 'ip'], // serial: Macs only, so not an identifier
    installer: 'none',
    requestBudget: { perSecond: 10, ...ENFORCED },
    providerBudget: { perMinute: ENFORCED.perMinute }, // Sophos also meters per calling IP [U: how it adds up]
    // Our own ceiling. Declaring the class also turns on the limiter's action reserve. No `incidents`
    // class: alerts are read per tenant, and the scheduler takes that class as one call per run.
    operationBudgets: { actions: { perMinute: 30 } },
    defaultIntervals: { detectionsMinutes: 15, inventoryMinutes: 60 },
    maxActionTargets: 1,
    firstSyncLookbackDays: FIRST_SYNC_LOOKBACK_DAYS,
    tenantFetchConcurrency: 2,
    // Planning only. inventory: 1 endpoint page + 1 re-read by ids (an unmapped tenant: 1 count);
    // detection: 1 alert page; overhead: token + whoami + tenant page. Closures to confirm are rare
    // and left out: the enforced limits hold a run that has many.
    estimatedCalls: { perTenantDetection: PACE, perTenantInventory: 2 * PACE, perConnectionOverhead: 3 * PACE },
    rereadOpenPerRun: 50,
  },

  async testConnection(ctx): Promise<EdrTestResult> {
    try {
      const client = clientFor(ctx);
      const who = await client.whoami();
      const ok = (rootType: string, tenantCount: number): EdrTestResult =>
        ({ ok: true, rootId: who.id, rootName: `Sophos Central ${rootType}`, rootType, tenantCount, capabilityNotes: [] });
      switch (who.idType) {
        case 'partner':
          return ok('partner', (await client.listPartnerTenants(who.id)).length);
        case 'organization':
          return ok('organization', (await client.listOrganizationTenants(who.id)).length);
        case 'tenant':
          return validTenantOrigin(who.apiHosts?.dataRegion)
            ? ok('tenant', 1)
            : { ok: false, reauth: false, error: 'Sophos did not return a data-region host for this tenant' };
        case 'distributor':
          return {
            ok: false, reauth: false,
            error: 'Sophos distributor credentials are not supported. Create the API credential in Sophos Central Partner, in the organization, or in the customer tenant.',
          };
        default:
          return { ok: false, reauth: false, error: 'This Sophos credential is of an unsupported kind' };
      }
    } catch (e) {
      if (e instanceof EdrProviderRequestError) return { ok: false, error: e.message, reauth: e.reauth };
      throw e;
    }
  },

  async listTenants(ctx, root): Promise<VendorEdrTenant[]> {
    const client = clientFor(ctx);
    const who = await client.whoami();
    // The credential must still answer for the account this connection was tested with.
    if (who.id !== root.id || who.idType !== root.type) throw rootChanged();
    switch (root.type) {
      case 'partner':
        return (await client.listPartnerTenants(root.id)).map((t) => toVendorTenant(t, root.id));
      case 'organization':
        return (await client.listOrganizationTenants(root.id)).map((t) => toVendorTenant(t, root.id));
      case 'tenant':
        return [{
          vendorTenantId: root.id, name: 'Sophos Central tenant', parentId: null, tenantType: 'tenant', externalCode: null,
          apiHost: validTenantOrigin(who.apiHosts?.dataRegion),
        }];
      default:
        throw rootChanged();
    }
  },

  async listEndpoints(ctx, tenant) {
    return (await clientFor(ctx).listEndpoints(refOf(tenant))).map((e) => toVendorEndpoint(e, tenant.vendorTenantId));
  },

  async countEndpoints(ctx, tenant) {
    return clientFor(ctx).countEndpoints(refOf(tenant));
  },

  /**
   * First sync: 30 days, all or nothing. The framework holds notifications back only on a tenant's
   * first successful run, so half a back-fill would alert on the other half. Delta: from the cursor
   * minus an overlap. Past the delta cap it returns what it read and continues from there next run,
   * but only when the list is provably oldest first; otherwise it throws and the cursor stays.
   *
   * Once a day the tenant is also read 7 days back, for alerts that arrived behind the cursor and
   * for ones closed here that Sophos lists as open again. That read never moves the forward cursor,
   * and storing a known alert again notifies nobody (the framework keeps what was notified). An
   * error in either read fails the tenant, so both are repeated.
   */
  async listDetections(ctx, tenant, cursorRaw, now): Promise<EdrDetectionPage> {
    const stored = parseCursor(cursorRaw, now);
    const cursor = stored?.from ?? null;
    const from = cursor ? new Date(cursor.getTime() - OVERLAP_MS) : new Date(now.getTime() - FIRST_SYNC_LOOKBACK_DAYS * DAY_MS);
    const maxPages = cursor ? SOPHOS_MAX_PAGES.alertsDelta : SOPHOS_MAX_PAGES.alertsFirstSync;
    const client = clientFor(ctx);
    const { alerts, complete } = await client.listAlerts(refOf(tenant), { from, maxPages });
    const newest = newestRaisedAt(alerts, now);

    if (!complete) {
      if (!cursor) {
        throw tenantError('too_many_alerts', `Sophos: more than ${maxPages} pages of alerts in the last ${FIRST_SYNC_LOOKBACK_DAYS} days. ${TOO_MANY}`);
      }
      if (!isOldestFirst(alerts)) {
        throw tenantError('alerts_unordered', `Sophos: more than ${maxPages} pages of alerts, and they are not listed oldest first. ${TOO_MANY}`);
      }
      if (!newest || newest <= cursor) {
        throw tenantError('too_many_alerts', `Sophos: more than ${maxPages} pages of alerts raised within one short period. ${TOO_MANY}`);
      }
    }

    // A catch-up that was cut off goes first: the look-back waits for the run that completes it.
    const lookbackDue = stored !== null && complete && (!stored.lookback || now.getTime() - stored.lookback.getTime() >= DAY_MS);
    const late = lookbackDue
      ? await client.listAlerts(refOf(tenant), { from: new Date(now.getTime() - LATE_LOOKBACK_DAYS * DAY_MS), maxPages: SOPHOS_MAX_PAGES.alertsFirstSync })
      : null;
    // The later read wins where both returned an alert.
    const all = [...new Map([...alerts, ...(late?.alerts ?? [])].map((a) => [a.id, a])).values()];

    const kept = all.filter((a) => alertDisposition(a) === 'detection');
    // A warning marks the sync partial, so an alert the overlap reads again does not repeat it.
    const unknown = kept.filter((a) => !isKnownAlertCategory(a.category) && !(cursor && a.raisedAt && new Date(a.raisedAt) <= cursor)).length;
    // Forward only: the overlap can return nothing but alerts older than the cursor.
    const next = cursor
      ? (newest && newest > cursor ? newest : cursor)
      : (newest ?? new Date(now.getTime() - OVERLAP_MS));
    return {
      detections: kept.map((a) => toVendorDetection(a, tenant.vendorTenantId)),
      cursor: writeCursor({ from: next, lookback: !stored || lookbackDue ? now : stored.lookback }),
      warnings: [
        ...(unknown > 0 ? [`alerts: ${unknown} alert(s) with an unrecognised category kept`] : []),
        ...(kept.some((a) => alertState(a) === 'unrecognised') ? [ODD_STATUS] : []),
        ...(late && !late.complete ? [LOOKBACK_CUT_OFF] : []),
      ],
    };
  },

  /**
   * A record that says `closed` is proof of its own. Sophos may send no status: then the only sign
   * that an alert is over is that Sophos no longer has it. One such signal is not enough (an empty
   * list can be a vendor glitch), so the alert closes only when it is absent from the list by ids
   * AND its own read says 404. [U] that acknowledging an alert has that
   * effect. `no_longer_listed` states what was seen, not why.
   */
  async rereadDetectionStatus(ctx, tenant, refs): Promise<EdrDetectionStatusUpdate[]> {
    if (refs.length === 0) return [];
    const client = clientFor(ctx);
    const t = refOf(tenant);
    const listed = new Map((await client.getAlertsByIds(t, refs.map((r) => r.vendorDetectionId))).map((a) => [a.id, a]));
    const out: EdrDetectionStatusUpdate[] = [];
    const absent: string[] = [];
    for (const { vendorDetectionId } of refs) {
      const alert = listed.get(vendorDetectionId);
      if (alert) out.push(toStatusUpdate(alert, new Date()));
      else absent.push(vendorDetectionId);
    }
    let contradicted = 0;
    // Refs past the cap are omitted: the framework rotates them into a later run.
    for (const id of absent.slice(0, SOPHOS_MAX_CLOSURE_CONFIRMATIONS)) {
      const alert = await client.getAlert(t, id);
      if (alert !== 'not_found' && alertState(alert) === 'closed') {
        out.push(toStatusUpdate(alert, new Date()));
        continue;
      }
      if (alert !== 'not_found') {
        contradicted += 1;
        continue;
      }
      out.push({
        kind: 'closed', vendorDetectionId: id, vendorKind: 'alert', status: 'resolved', vendorStatus: 'no_longer_listed', resolvedAt: new Date(),
      });
    }
    if (contradicted > 0 && !ctx.runCache.has('sophos:contradiction-logged')) {
      ctx.runCache.set('sophos:contradiction-logged', Promise.resolve(true));
      console.info('[edr:sophos] alert absent from list but readable by id', { count: contradicted });
    }
    if ([...listed.values()].some((a) => alertState(a) === 'unrecognised') && !ctx.runCache.has('sophos:odd-status-logged')) {
      ctx.runCache.set('sophos:odd-status-logged', Promise.resolve(true));
      console.warn(`[edr:sophos] ${ODD_STATUS}`);
    }
    return out;
  },

  supportsAction(facts: EdrActionTargetFacts, action: EdrActionKey): EdrActionSupport {
    if (!ACTIONS.includes(action)) return { ok: false, reason: 'Not supported by Sophos Central' };
    if (facts.vendorEndpointId === null) return { ok: false, reason: 'Endpoint not linked to this vendor' };
    if (facts.tenantUnsupportedActions.includes(action)) {
      return { ok: false, reason: "This tenant's Sophos licence does not include this action" };
    }
    if (action === 'isolate' && facts.isolationState === 'isolated') return { ok: false, reason: 'Already isolated' };
    if (action === 'unisolate' && facts.isolationState === 'not_isolated') return { ok: false, reason: 'Not isolated' };
    return { ok: true };
  },

  /**
   * `succeeded` = Sophos accepted the request. Dispatch keeps an isolate / release `submitted` until
   * reconcileAction sees it on the endpoint (#12789). A scan ends here: Sophos has no scan status.
   */
  async performAction(ctx, tenant, req: EdrActionRequest, traceId): Promise<Exclude<EdrActionResult, { status: 'failed' }>> {
    if (req.target.kind !== 'endpoint' || (req.action !== 'isolate' && req.action !== 'unisolate' && req.action !== 'scan')) {
      throw new EdrProviderRequestError(`Sophos Central does not support ${req.action} on a ${req.target.kind}`, {
        code: 'unsupported_action', scope: 'operation', reauth: false,
      });
    }
    const client = clientFor(ctx);
    const id = req.target.vendorEndpointId;
    if (req.action === 'scan') await client.startScan(refOf(tenant), id);
    else await client.setIsolation(refOf(tenant), id, req.action === 'isolate', `Breeze action ${traceId}`);
    return { status: 'succeeded' };
  },

  /**
   * Read-only. `applied` needs both: the endpoint's own `isolation.status`, and the REQUESTED state
   * still agreeing with it (otherwise the opposite change is on its way). The requested state alone
   * proves nothing: when only it agrees, the request was accepted and is not in effect yet.
   */
  async reconcileAction(ctx, tenant, req): Promise<EdrReconcileVerdict> {
    if (req.target.kind !== 'endpoint' || (req.action !== 'isolate' && req.action !== 'unisolate')) return 'unknown';
    const client = clientFor(ctx);
    const t = refOf(tenant);
    const id = req.target.vendorEndpointId;
    const endpoint = await client.getEndpoint(t, id);
    if (endpoint === 'not_found') return 'unknown';
    const status = endpoint.isolation?.status;
    if (status !== 'isolated' && status !== 'notIsolated') return 'unknown';
    const wantIsolated = req.action === 'isolate';
    // An endpoint that isolated ITSELF does not show that the technician's request took effect.
    const { adminIsolated, selfIsolated } = endpoint.isolation ?? {};
    const onlySelf = adminIsolated === false || (selfIsolated === true && adminIsolated !== true);
    const inEffect = wantIsolated ? status === 'isolated' && !onlySelf : status === 'notIsolated';
    const requested = (await client.getIsolation(t, id)).enabled === wantIsolated;
    if (inEffect && requested) return 'applied';
    return inEffect || requested ? 'unknown' : 'not_applied';
  },
};

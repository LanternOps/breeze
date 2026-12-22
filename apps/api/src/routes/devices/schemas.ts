import { z } from 'zod';
import { isKnownWindowsZone, isOperatorRestartType, RESTART_BITLOCKER_CHOICES } from '@breeze/shared';
import { DEVICES_SORT_KEYS } from './cursor';
import { discoveredAssetTypeEnum } from '../../db/schema/discovery';
import { MAINTENANCE_MAX_BULK_DEVICES, MAINTENANCE_MAX_DURATION_HOURS } from '../../services/maintenanceStepUpLimits';
import { DISK_HISTORY_RANGES, HISTORY_MAX_SPAN_DAYS } from '../../services/deviceVolumeHistoryRead';
import { daysBetween } from '../../services/volumeForecast';
import { confirmReviewChangeSchema } from '../../services/deviceGroupReviewChangeSchema';

const DEVICE_ROLES = [
  'workstation', 'server', 'printer', 'router', 'switch',
  'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'
] as const;

/**
 * Asset types for the network arm of the unified Devices list, sourced
 * directly from the `discovered_asset_type` Postgres enum so the query
 * validator can never silently drift from the column it filters against
 * (the previous `z.enum(DEVICE_ROLES)` only coincidentally matched).
 */
const DISCOVERED_ASSET_TYPES = discoveredAssetTypeEnum.enumValues;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * CSV-of-UUIDs query param. Accepts `?orgIds=uuid1,uuid2,uuid3`.
 * Returns `string[]` on success, `undefined` when the param is absent.
 * Each UUID is shape-validated; a single malformed entry rejects the
 * whole list (no silent dropping of garbage).
 */
const csvUuidList = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined || raw === '') return undefined;
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return undefined;
    for (const p of parts) {
      if (!UUID_RE.test(p)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid uuid: ${p}` });
        return z.NEVER;
      }
    }
    return parts;
  });

const boolStr = z.enum(['true', 'false']).optional();

export const listDevicesSchema = z.object({
  // Legacy offset pagination — still honored when no `cursor` is provided
  // AND `page` is explicitly set, so existing callers keep working. Cursor
  // pagination supersedes for new callers (see Discussion #742).
  page: z.string().optional(),
  limit: z.string().optional(),

  // Cursor pagination (Discussion #742 PR 3).
  cursor: z.string().optional(),
  sort: z.enum(DEVICES_SORT_KEYS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  /** When true, the cursor-less first response includes a `total` count.
   *  Subsequent cursor pages never recompute — the client carries the
   *  count it received on page 1. Default off because the count(*) is the
   *  most expensive part of the query at scale. */
  includeTotal: boolStr,
  /** Opt in to the warranty projection/join for the list column. */
  includeWarranty: boolStr,
  /** Opt in to per-volume disk usage for the list column. */
  includeDisks: boolStr,

  // Single-value filters (compat).
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),

  // First-class multi-value filters (#742). Plural form of the singletons
  // above; both may be supplied. The handler ANDs them with auth's
  // org-scope so a cross-org filter is rejected by RLS at the row level.
  orgIds: csvUuidList,
  siteIds: csvUuidList,
  groupIds: csvUuidList,

  status: z.enum(['online', 'offline', 'maintenance', 'decommissioned', 'updating', 'pending']).optional(),
  includeDecommissioned: boolStr,
  isolated: boolStr,
  osType: z.enum(['windows', 'macos', 'linux']).optional(),
  role: z.enum(DEVICE_ROLES).optional(),
  search: z.string().optional()
});

// GET /devices/network — the network arm of the unified Devices list
// (#1322). Surfaces approved, unlinked discovered_assets. Offset paginated;
// keyset-across-union is deferred (see network.ts route doc).
export const listNetworkDevicesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeTotal: boolStr,

  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  orgIds: csvUuidList,
  siteIds: csvUuidList,

  // Validated against the discovered_asset_type enum directly so it cannot
  // drift from the discoveredAssets.assetType column (see DISCOVERED_ASSET_TYPES).
  assetType: z.enum(DISCOVERED_ASSET_TYPES).optional(),
  search: z.string().optional(),
});

// GET /devices/manual — the manual arm of the unified Devices list (#4622).
// Mirrors listNetworkDevicesSchema above exactly so the three arms of the
// unified list share one query vocabulary.
export const listManualAssetsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  includeTotal: boolStr,

  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  orgIds: csvUuidList,
  siteIds: csvUuidList,

  assetType: z.enum(DISCOVERED_ASSET_TYPES).optional(),
  search: z.string().optional(),
});

// POST /devices/manual — create a manual (non-networked) inventory asset.
// Written array-friendly on purpose: the CSV import path (spec Decision 6,
// deferred) reuses this element schema verbatim rather than re-deriving
// validation.
/** YYYY-MM-DD calendar date; the `date` column type. The regex alone lets
 *  "2026-02-30" through to Postgres as a 500, so round-trip it via Date.UTC. */
export const purchaseDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, 'must be a real calendar date')
  .nullish();

export const createManualAssetSchema = z.object({
  orgId: z.string().guid(),
  siteId: z.string().guid(),
  name: z.string().min(1).max(255),
  assetType: z.enum(DISCOVERED_ASSET_TYPES).optional(),
  manufacturer: z.string().max(255).nullish(),
  model: z.string().max(255).nullish(),
  serialNumber: z.string().max(255).nullish(),
  assetTag: z.string().max(128).nullish(),
  location: z.string().max(255).nullish(),
  assignedContactId: z.string().guid().nullish(),
  notes: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  // Hardware Lifecycle report. YYYY-MM-DD; null clears. An operator-entered
  // value is recorded as source 'manual' and is never overwritten by sync.
  purchaseDate: purchaseDateSchema,
});

// PATCH /devices/manual/:id. orgId is immutable after create (matching
// updateDeviceSchema's pattern of omitting the tenant key from the partial).
export const updateManualAssetSchema = createManualAssetSchema
  .partial()
  .omit({ orgId: true })
  .extend({ retiredAt: z.union([z.null(), z.string().datetime()]).optional() });

// POST /devices/manual/:id/link — exactly one subject (deviceId XOR
// discoveredAssetId), mirroring discovery.ts's linkAssetSchema shape.
export const linkManualAssetSchema = z.object({
  deviceId: z.string().guid().optional(),
  discoveredAssetId: z.string().guid().optional(),
}).refine(
  (v) => (v.deviceId == null) !== (v.discoveredAssetId == null),
  { message: 'Provide exactly one of deviceId or discoveredAssetId' },
);


// POST /devices/network — hand-entered network asset (#5213 W02). `label` is
// REQUIRED: W01 left a known gap where a url-only row falls through to an
// empty display name in the unified-list DTO (network.ts's hostname
// precedence is label > hostname > url > ip) — requiring it here closes that
// at the door. At least one of ipAddress/hostname/url is required, mirroring
// the DB CHECK discovered_assets_manual_identity_chk so a bad payload gets a
// clean 400 instead of falling through to a raw 23514.
// Base object shape shared by create and update — kept separate from the
// `.refine()`-wrapped create schema below because zod 4's refine wrapper
// cannot be `.partial()`ed directly (no `innerType()` unwrap, unlike zod 3).
const networkAssetFields = z.object({
  orgId: z.string().guid(),
  siteId: z.string().guid(),
  label: z.string().min(1).max(255),
  assetType: z.enum(DISCOVERED_ASSET_TYPES).default('unknown'),
  // zod 4 dropped `z.string().ip()` in favor of the standalone ipv4/ipv6
  // validators; `inet` in Postgres accepts either family.
  ipAddress: z.union([z.ipv4(), z.ipv6()]).nullish(),
  hostname: z.string().max(255).nullish(),
  url: z.string().url().max(2048).nullish(),
  macAddress: z.string().max(17).nullish(),
  manufacturer: z.string().max(255).nullish(),
  model: z.string().max(255).nullish(),
  notes: z.string().nullish(),
  tags: z.array(z.string()).default([]),
});

export const createNetworkAssetSchema = networkAssetFields.refine(
  (v) => Boolean(v.ipAddress || v.hostname || v.url),
  { message: 'Provide at least one of: IP address, hostname, or URL' },
);

// PATCH /devices/network/:id — orgId/siteId are immutable once created (a
// network asset does not move orgs through this route), so they are omitted
// rather than merely optional.
export const updateNetworkAssetSchema = networkAssetFields
  .partial()
  .omit({ orgId: true, siteId: true });

export const updateDeviceSchema = z.object({
  // Nullable so the inline-edit "clear" path (empty input → PATCH {displayName:null})
  // can unset the name; the devices.display_name column is nullable. See PR #787.
  displayName: z.string().max(255).nullable().optional(),
  siteId: z.string().guid().optional(),
  tags: z.array(z.string()).optional(),
  customFields: z.record(
    z.string().max(100),
    z.union([z.string().max(10000), z.number(), z.boolean(), z.null()])
  ).optional(),
  deviceRole: z.enum(DEVICE_ROLES).optional(),
  // Hardware Lifecycle report — see createManualAssetSchema.purchaseDate.
  purchaseDate: purchaseDateSchema,
  // Site-move hardening (topology site location W1, spec S§12). Guard fields, never written:
  // `expectedSiteId` is the site the caller believes the device is in (409 if it is not);
  // `siteMoveTrigger` labels the `device.site_move` audit; it is a client-asserted hint, not verified
  // (W3 derives suggestion evidence server-side). Client-supplied evidence is never accepted:
  // an `evidence` key is a 400 (z.never), not silently stripped, so a client cannot believe it was recorded.
  expectedSiteId: z.string().guid().optional(),
  siteMoveTrigger: z.enum(['manual', 'topology_suggestion']).optional(),
  evidence: z.never().optional(),
});

// POST /devices/provision — admin pre-creates a device row + downloadable
// agent config so the agent never has to call /agents/enroll. orgId+siteId
// come from the admin's input (not from an enrollment key).
// DELETE /devices/:id (decommission) — optional body. `uninstallAgent`
// defaults to `false`: the web UI that sends `true` ships in a later PR, and
// this route may deploy before it does. Defaulting `true` would silently
// queue a self_uninstall for every existing Remove call site, including
// bulk-remove over a whole fleet (#3986 task 7 — see task-7-brief.md).
export const decommissionDeviceSchema = z.object({
  uninstallAgent: z.boolean().optional().default(false),
}).strict();

// DELETE /devices/:id/permanent — optional body (#11153). Without it the purge
// refuses a device whose agent never confirmed it was uninstalled
// (409 UNINSTALL_NOT_CONFIRMED). `force: true` is the operator's explicit
// "delete anyway"; a strict boolean, so `"true"` or a stray key is a 400 rather
// than a delete the client did not quite ask for.
export const permanentDeleteDeviceSchema = z.object({
  force: z.boolean().optional().default(false),
}).strict();

// POST /devices/:id/remote-access-launch (#10922). `providerId` picks one of
// the tenant's configured tools; omitted means "the default". Strict, so a
// misspelled field is a 400 rather than a silent launch of the default tool.
// The 100-char cap matches the partner-settings provider id limit (orgs.ts).
export const remoteAccessLaunchSchema = z.object({
  providerId: z.string().min(1).max(100).optional(),
}).strict();

export const provisionDeviceSchema = z.object({
  orgId: z.string().guid(),
  siteId: z.string().guid(),
  hostname: z.string().min(1).max(255),
  osType: z.enum(['windows', 'macos', 'linux']),
  displayName: z.string().max(255).optional(),
});

export const moveOrgSchema = z.object({
  orgId: z.string().guid(),
  siteId: z.string().guid(),
  // Multi-currency (#3776): tickets bound to the device move with it. When
  // the target org bills in another currency and those tickets carry unbilled
  // monetary rows, the move is blocked (409 TICKET_MOVE_CURRENCY_BLOCKED)
  // unless explicitly accepted; `true` additionally requires invoices:write.
  acceptCurrencyMismatch: z.boolean().optional(),
  // Device move-org step-up (spec 2026-09-18 D2/D3): a single-use grant
  // minted by POST /auth/mfa/step-up for operation 'device_move_org', bound
  // to this exact { deviceId, orgId, siteId, acceptCurrencyMismatch }.
  // Required whenever ENABLE_2FA is on; the route answers
  // 403 STEP_UP_REQUIRED when it is missing or does not validate.
  // Deliberately NOT .strict() (unlike the maintenance schemas): the only
  // behaviour change for existing callers is the grant requirement itself.
  stepUpGrant: z.string().guid().optional(),
});

export const metricsQuerySchema = z.object({
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  interval: z.enum(['1m', '5m', '1h', '1d']).optional(),
  range: z.enum(['1h', '6h', '24h', '7d', '30d']).optional()
});

const HISTORY_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real `YYYY-MM-DD` calendar day: `2026-02-30` and two-digit years fail the `Date.UTC` round trip. */
function isCalendarDay(value: string): boolean {
  const m = HISTORY_DAY_RE.exec(value);
  if (!m) return false;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/**
 * GET /devices/:id/disks/history (disk space over time, #13090): `range`, or a
 * `startDate` + `endDate` pair of UTC days spanning at most
 * `HISTORY_MAX_SPAN_DAYS`. Every rule sits in one `superRefine`, since zod
 * skips a refine after an earlier failed check.
 */
export const diskHistoryQuerySchema = z.object({
  range: z.enum(DISK_HISTORY_RANGES).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
}).superRefine((q, ctx) => {
  const issue = (message: string, path: string) => ctx.addIssue({ code: 'custom', message, path: [path] });
  let datesValid = true;
  for (const key of ['startDate', 'endDate'] as const) {
    const value = q[key];
    if (value !== undefined && !isCalendarDay(value)) {
      issue(`${key} must be a calendar day as YYYY-MM-DD`, key);
      datesValid = false;
    }
  }
  if ((q.startDate === undefined) !== (q.endDate === undefined)) {
    issue('startDate and endDate must be given together', q.startDate === undefined ? 'startDate' : 'endDate');
    return;
  }
  if (q.startDate === undefined || q.endDate === undefined) return;
  if (q.range !== undefined) issue('give either range or startDate and endDate, not both', 'range');
  if (!datesValid) return;
  if (q.startDate > q.endDate) {
    issue('startDate must not be after endDate', 'startDate');
    return;
  }
  if (daysBetween(q.startDate, q.endDate) + 1 > HISTORY_MAX_SPAN_DAYS) {
    issue(`the date range may span at most ${HISTORY_MAX_SPAN_DAYS} days`, 'startDate');
  }
});

export const softwareQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().optional()
});

export const processSamplesQuerySchema = z.object({
  at: z.string().datetime().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional()
}).refine((q) => q.at || (q.from && q.to), {
  message: 'Provide either ?at=<ts> or both ?from and ?to'
});

const timeTimezonePayloadSchema = z
  .object({
    windowsId: z
      .string()
      .refine(isKnownWindowsZone, 'Unknown Windows timezone'),
  })
  .strict();
const emptyTimePayloadSchema = z.object({}).strict();
/**
 * #13203 — a per-restart BitLocker choice is meaningful on a restart only.
 * Sent with any other command type it is a 400 here, not silently ignored.
 */
const bitLockerChoiceField = z.enum(RESTART_BITLOCKER_CHOICES).optional();
const BITLOCKER_CHOICE_RESTART_ONLY_MESSAGE =
  'bitLockerChoice applies only to a restart (reboot or reboot_safe_mode).';
function refuseChoiceOnNonRestart(
  value: { type: string; bitLockerChoice?: string },
  ctx: z.RefinementCtx,
): void {
  if (value.bitLockerChoice !== undefined && !isOperatorRestartType(value.type)) {
    ctx.addIssue({
      code: 'custom',
      path: ['bitLockerChoice'],
      message: BITLOCKER_CHOICE_RESTART_ONLY_MESSAGE,
      params: { code: 'BITLOCKER_CHOICE_NOT_APPLICABLE' },
    });
  }
}

export const createCommandSchema = z
  .object({
    // 'wake' is the user-facing wake action. Internally it dispatches via the
    // wakeOnLan service and writes a deviceCommands row of type 'wake_on_lan'
    // addressed to a relay agent. See apps/api/src/services/wakeOnLan.ts.
    type: z.enum([
      'script',
      'reboot',
      'reboot_safe_mode',
      'shutdown',
      // #14375: locks the signed-in session(s); refused for devices whose
      // agent cannot (services/deviceLock.ts).
      'lock',
      'update',
      'collect_evidence',
      'execute_containment',
      'wake',
      'refresh_inventory',
      'time_resync',
      'time_set_timezone',
      'time_apply_policy',
    ]),
    payload: z.any().optional(),
    bitLockerChoice: bitLockerChoiceField,
  })
  .superRefine((value, ctx) => {
    refuseChoiceOnNonRestart(value, ctx);
    // Time management commands (#7452 W03a, index §F.4) carry a fixed payload
    // contract; every other type keeps its existing free-form payload.
    const schema =
      value.type === 'time_set_timezone'
        ? timeTimezonePayloadSchema
        : value.type === 'time_resync' || value.type === 'time_apply_policy'
          ? emptyTimePayloadSchema
          : null;
    if (!schema) return;
    const parsed = schema.safeParse(
      value.payload === undefined ? {} : value.payload,
    );
    if (!parsed.success)
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: ['payload', ...issue.path],
          message: issue.message,
        });
      }
  });

/**
 * Per-request cap on bulk command operations. 500 keeps the worst-case
 * wall time well under Cloudflare's ~100s proxy timeout (HTTP 524) even
 * if a future bulk type ends up serial — at the inline 8-worker pool
 * used by the bulk-wake path, 500 devices completes in single-digit
 * seconds. Caps DoS risk from an auth'd caller passing a giant array.
 */
export const BULK_COMMAND_MAX_DEVICES = 500;

export const bulkCommandSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(BULK_COMMAND_MAX_DEVICES),
  type: z.enum(['script', 'reboot', 'reboot_safe_mode', 'shutdown', 'lock', 'update', 'collect_evidence', 'execute_containment', 'wake', 'refresh_inventory']),
  payload: z.any().optional(),
  bitLockerChoice: bitLockerChoiceField,
}).superRefine(refuseChoiceOnNonRestart);

/**
 * RMM-QA-176 D4. `reason` and `durationHours` are REQUIRED on entry: the exit
 * contract's "audit actor/reason/window" clause cannot be met by an audit row
 * that says `reason: null`, and there is no released client to protect — the
 * route is JWT-only (index.ts:840) so no API-key integration can exist, and the
 * web ships its dialog in the same PR. Both branches are `.strict()`, so an old
 * client sending `{ enable: false, durationHours }` gets a named 400 rather
 * than silently having a field ignored. Bounds are imported, never retyped:
 * the step-up mint schema binds the SAME numbers into the grant digest.
 */
export const maintenanceReasonSchema = z.string().trim().min(3).max(500);
export const maintenanceDurationSchema = z.number().int().min(1).max(MAINTENANCE_MAX_DURATION_HOURS);

export const maintenanceModeSchema = z.discriminatedUnion('enable', [
  z.object({
    enable: z.literal(true),
    reason: maintenanceReasonSchema,
    durationHours: maintenanceDurationSchema,
    stepUpGrant: z.string().guid().optional(),
  }).strict(),
  z.object({
    enable: z.literal(false),
  }).strict(),
]);

/** Entry-only. Exit stays per-device — ending suppression needs no batching. */
export const bulkMaintenanceSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(MAINTENANCE_MAX_BULK_DEVICES),
  reason: maintenanceReasonSchema,
  durationHours: maintenanceDurationSchema,
  stepUpGrant: z.string().guid().optional(),
}).strict();

export const createGroupSchema = z.object({
  orgId: z.string().guid(),
  name: z.string().trim().min(1, 'Group name is required').max(255),
  siteId: z.string().guid().optional(),
  type: z.enum(['static', 'dynamic']),
  rules: z.any().optional(),
  parentId: z.string().guid().optional()
});

// `confirmReviewChange`: the review changes the save causes, confirmed per group (#13824 C7).
export const updateGroupSchema = createGroupSchema.partial().omit({ orgId: true }).merge(confirmReviewChangeSchema);

// Device link groups (#2138 multiboot, #2308 vm_host). A link group ties 2+
// device records together — as peer boot profiles of one physical machine
// (multiboot) or as one host server plus its guest VMs (vm_host). Sizes track
// MIN_LINK_GROUP_SIZE / MAX_LINK_GROUP_SIZE in services/deviceLinkGroups.ts.
export const LINK_GROUP_KINDS = ['multiboot', 'vm_host'] as const;

export const createLinkGroupSchema = z
  .object({
    // Defaults to 'multiboot' so pre-#2308 clients keep working unchanged.
    kind: z.enum(LINK_GROUP_KINDS).default('multiboot'),
    name: z.string().min(1).max(255).optional(),
    deviceIds: z.array(z.string().guid()).min(2).max(10),
    // vm_host only: which member is the host server. Required for vm_host
    // (the asymmetry is the whole point), rejected for multiboot (peers).
    hostDeviceId: z.string().guid().optional(),
  })
  .superRefine((d, ctx) => {
    if (d.kind === 'vm_host') {
      if (!d.hostDeviceId) {
        ctx.addIssue({ code: 'custom', path: ['hostDeviceId'], message: 'A vm_host group requires hostDeviceId' });
      } else if (!d.deviceIds.includes(d.hostDeviceId)) {
        ctx.addIssue({ code: 'custom', path: ['hostDeviceId'], message: 'hostDeviceId must be one of deviceIds' });
      }
    } else if (d.hostDeviceId !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['hostDeviceId'], message: 'hostDeviceId only applies to vm_host groups' });
    }
  });

export const updateLinkGroupSchema = z
  .object({
    // Nullable so the label can be cleared (the UI then shows its generic
    // "Linked boot profiles" heading).
    name: z.string().min(1).max(255).nullable().optional(),
    addDeviceIds: z.array(z.string().guid()).min(1).max(10).optional(),
    removeDeviceIds: z.array(z.string().guid()).min(1).max(10).optional(),
  })
  .refine(
    (d) => d.name !== undefined || d.addDeviceIds !== undefined || d.removeDeviceIds !== undefined,
    { message: 'Provide at least one of name, addDeviceIds, or removeDeviceIds' },
  );

/**
 * Hard ceiling on a bulk lifecycle call (#2787). Enforced HERE and again in
 * the bulk-purge worker: the queue payload outlives the request, so a
 * validator-only bound would be enforced by whichever process happened to
 * write the job rather than by the one doing the deleting.
 *
 * 500 is the same order as the existing bulk-command surface; it bounds a
 * synchronous restore loop to a few seconds and a purge job to a few minutes.
 */
export const BULK_LIFECYCLE_MAX_DEVICES = 500;

/** `{ deviceIds: [...] }` body shared by bulk restore and bulk permanent delete. */
export const bulkDeviceIdsSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(BULK_LIFECYCLE_MAX_DEVICES),
});

/**
 * Per-request cap on POST /devices/bulk/site (#9796, plan Gate B item 2: 100, the 50-per-batch
 * bulk-restore precedent doubled). Each device is a row lock + guarded UPDATE + denormalized
 * rewrite in its own short transaction, so the request stays well inside a normal timeout.
 * The web mirrors this constant (apps/web/src/components/devices/bulkActionGating.ts) and disables — never
 * chunks — a larger selection.
 */
export const BULK_SITE_MOVE_CAP = 100;

/** Lower-cased so a duplicate that differs only in case is caught, and `toSiteId === device.siteId` holds. */
const lowerCaseGuid = z.string().guid().transform((value) => value.toLowerCase());

/**
 * `POST /devices/bulk/site` body. `expectedSiteId` is REQUIRED and non-null: `devices.site_id` is
 * NOT NULL and the list row always knows its site, so every move carries the stale-view guard.
 * Duplicate ids are rejected by the route (whole batch, Gate B item 3), not deduplicated here.
 */
export const bulkSiteMoveSchema = z.object({
  siteId: lowerCaseGuid,
  devices: z.array(z.object({ id: lowerCaseGuid, expectedSiteId: lowerCaseGuid }).strict())
    .min(1)
    .max(BULK_SITE_MOVE_CAP),
}).strict();

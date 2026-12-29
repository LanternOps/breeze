import { z } from 'zod';
import { discoveredAssetSourceEnum } from '../../db/schema/discovery';
import { deviceStatusEnum } from '../../db/schema/devices';

export const PARTNER_EXPORT_RESOURCES = [
  'organizations',
  'sites',
  'devices',
  'device-inventory',
  'device-software',
  'device-relationships',
  'configuration-policies',
  'configuration-assignments',
  'scripts',
  'automations',
  'flows',
  'backup-configurations',
  'custom-fields',
  'custom-field-values',
  'alerts',
  'tickets',
  'device-status',
  'email-review',
  'customer-email-domains',
] as const;

export const partnerExportResourceSchema = z.enum(PARTNER_EXPORT_RESOURCES);
export type PartnerExportResource = z.infer<typeof partnerExportResourceSchema>;

export const PARTNER_EXPORT_CURSOR_MAX_LENGTH = 4096;
export const partnerExportTimestampSchema = z.string().datetime({ offset: true });
export const partnerExportCursorTokenSchema = z.string().min(1).max(PARTNER_EXPORT_CURSOR_MAX_LENGTH);
const sha256RevisionSchema = z.string().regex(/^[a-f0-9]{64}$/u, 'revision must be a SHA-256 hex digest');

export const partnerExportRecordBaseSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  siteId: z.string().uuid().nullable(),
  sourceUpdatedAt: partnerExportTimestampSchema,
  revision: sha256RevisionSchema,
}).strict();

export interface PartnerExportRecordBase {
  id: string;
  orgId: string;
  siteId: string | null;
  sourceUpdatedAt: string;
  revision: string;
}

type PartnerExportReservedKey = keyof PartnerExportRecordBase;
type WithoutPartnerExportReservedKeys<T extends z.ZodRawShape> =
  Extract<keyof T, PartnerExportReservedKey> extends never ? T : never;

const PARTNER_EXPORT_RESERVED_KEYS = new Set<PartnerExportReservedKey>(
  Object.keys(partnerExportRecordBaseSchema.shape) as PartnerExportReservedKey[],
);

/** Build an explicit, strict DTO allowlist without permitting base-contract replacement. */
export function strictPartnerExportRecordSchema<const T extends z.ZodRawShape>(
  shape: WithoutPartnerExportReservedKeys<T>,
) {
  for (const key of Object.keys(shape)) {
    if (PARTNER_EXPORT_RESERVED_KEYS.has(key as PartnerExportReservedKey)) {
      throw new TypeError(`Partner export resource schema cannot override reserved base field: ${key}`);
    }
  }
  return partnerExportRecordBaseSchema.extend(shape).strict();
}

export const createPartnerExportRecordSchema = strictPartnerExportRecordSchema;

export const partnerExportBlockedRecordSchema = z.object({
  resource: partnerExportResourceSchema,
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  reason: z.literal('secret_detected'),
  fieldPaths: z.array(
    z.string().min(1).max(256).regex(/^[A-Za-z0-9_$.[\]-]+$/u, 'field path contains unsafe characters'),
  ).max(20),
}).strict();

export type PartnerExportBlockedRecord = z.infer<typeof partnerExportBlockedRecordSchema>;

export function createPartnerExportEnvelopeSchema<T extends z.ZodType>(recordSchema: T) {
  return z.object({
    schemaVersion: z.literal('1'),
    snapshotAt: partnerExportTimestampSchema,
    data: z.array(recordSchema).max(500),
    nextCursor: partnerExportCursorTokenSchema.nullable(),
    hasMore: z.boolean(),
    blocked: z.array(partnerExportBlockedRecordSchema).max(500).optional(),
  }).strict().superRefine((value, ctx) => {
    if (value.hasMore !== (value.nextCursor !== null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nextCursor'],
        message: 'nextCursor must be present exactly when hasMore is true',
      });
    }
  });
}

export const partnerExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerExportRecordBaseSchema,
);

const nullableBoundedString = z.string().max(1000).nullable();

export const partnerOrganizationExportRecordSchema = strictPartnerExportRecordSchema({
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(100),
  type: z.enum(['customer', 'internal']),
  externalLinks: z.array(z.object({ system: z.string(), externalId: z.string(), label: z.string().nullable() }).strict()),
});
export const organizationExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerOrganizationExportRecordSchema,
);

export const partnerSiteAddressSchema = z.object({
  line1: nullableBoundedString,
  line2: nullableBoundedString,
  city: nullableBoundedString,
  region: nullableBoundedString,
  postalCode: nullableBoundedString,
  country: nullableBoundedString,
}).strict();

export const partnerSiteContactSchema = z.object({
  name: nullableBoundedString,
  email: nullableBoundedString,
  phone: nullableBoundedString,
}).strict();

export const partnerSiteExportRecordSchema = strictPartnerExportRecordSchema({
  name: z.string().min(1).max(255),
  timezone: z.string().min(1).max(64),
  address: partnerSiteAddressSchema.nullable(),
  contact: partnerSiteContactSchema.nullable(),
});
export const siteExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerSiteExportRecordSchema,
);

export const partnerDeviceExportRecordSchema = strictPartnerExportRecordSchema({
  hostname: z.string().min(1).max(255),
  displayName: z.string().max(255).nullable(),
  type: z.object({
    os: z.enum(['windows', 'macos', 'linux']),
    role: z.string().min(1).max(30),
    virtual: z.boolean(),
    virtualizationPlatform: z.string().max(30).nullable(),
  }).strict(),
  operatingSystem: z.object({
    edition: z.string().min(1).max(100),
    build: z.string().max(100).nullable(),
    architecture: z.string().min(1).max(20),
  }).strict(),
  installation: z.object({
    enrolledAt: partnerExportTimestampSchema,
  }).strict(),
  hardwareIdentity: z.object({
    serialNumber: z.string().max(100).nullable(),
    manufacturer: z.string().max(255).nullable(),
    model: z.string().max(255).nullable(),
  }).strict(),
  stableIdentifiers: z.object({
    assetTag: z.string().max(255).nullable(),
    inventoryId: z.string().max(255).nullable(),
    externalId: z.string().max(255).nullable(),
  }).strict(),
  tags: z.array(z.string().min(1).max(255)).max(200),
  groupIds: z.array(z.string().uuid()).max(500),
  groupMembership: z.object({
    total: z.number().int().nonnegative(),
    included: z.number().int().min(0).max(500),
    complete: z.boolean(),
    reason: z.literal('membership_limit_exceeded').nullable(),
  }).strict().superRefine((value, ctx) => {
    if (value.included > value.total) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['included'], message: 'included cannot exceed total' });
    }
    if (value.complete !== (value.included === value.total)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['complete'], message: 'complete must reflect membership bounds' });
    }
    if ((value.reason === null) !== value.complete) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'overflow reason must reflect completeness' });
    }
  }),
  linkGroupId: z.string().uuid().nullable(),
  linkGroupRole: z.string().max(16).nullable(),
});
export const deviceExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerDeviceExportRecordSchema,
);

export const partnerExportCollectionSchema = z.object({
  total: z.number().int().nonnegative(),
  included: z.number().int().nonnegative(),
  complete: z.boolean(),
  reason: z.literal('collection_limit_exceeded').nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.included > value.total) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['included'], message: 'included cannot exceed total' });
  }
  if (value.complete !== (value.included === value.total)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['complete'], message: 'complete must reflect collection bounds' });
  }
  if ((value.reason === null) !== value.complete) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'overflow reason must reflect completeness' });
  }
});

const nullableInventoryString = z.string().max(1000).nullable();
const inventoryCount = z.number().int().nonnegative().nullable();

export const partnerDeviceInventoryExportRecordSchema = strictPartnerExportRecordSchema({
  subjectType: z.literal('device'),
  deviceId: z.string().uuid(),
  hardware: z.object({
    processor: z.object({ model: nullableInventoryString, cores: inventoryCount, threads: inventoryCount }).strict(),
    memory: z.object({
      totalMb: inventoryCount, slotsTotal: inventoryCount, maxCapacityMb: inventoryCount, soldered: z.boolean().nullable(),
    }).strict(),
    graphics: z.object({ model: nullableInventoryString }).strict(),
    motherboard: z.object({ manufacturer: nullableInventoryString, product: nullableInventoryString, version: nullableInventoryString }).strict(),
    firmware: z.object({ biosVersion: nullableInventoryString }).strict(),
    system: z.object({ productSku: nullableInventoryString }).strict(),
  }).strict(),
  disks: z.array(z.object({
    id: z.string().uuid(), mountPoint: z.string().max(255), device: nullableInventoryString,
    fileSystem: nullableInventoryString, totalGb: z.number().nonnegative(),
  }).strict()).max(500),
  interfaces: z.array(z.object({
    id: z.string().uuid(), name: z.string().min(1).max(1000), macAddress: z.string().max(17).nullable(), primary: z.boolean(),
  }).strict()).max(500),
  addresses: z.array(z.object({
    id: z.string().uuid(), interfaceId: z.string().uuid(), interfaceName: z.string().min(1).max(1000),
    address: z.string().min(1).max(45), family: z.enum(['ipv4', 'ipv6']),
    assignment: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']),
    reservationEligible: z.boolean(), subnetMask: z.string().max(45).nullable(), gateway: z.string().max(45).nullable(),
    dnsServers: z.array(z.string().min(1).max(45)).max(20), active: z.boolean(),
    firstSeenAt: partnerExportTimestampSchema, deactivatedAt: partnerExportTimestampSchema.nullable(),
  }).strict()).max(500),
  warranty: z.object({
    status: z.enum(['active', 'expiring', 'expired', 'unknown', 'subscription_active']),
    startsOn: z.string().date().nullable(), endsOn: z.string().date().nullable(), subscription: z.boolean(),
  }).strict().nullable(),
  virtualMachines: z.array(z.object({
    id: z.string().uuid(), externalId: z.string().min(1).max(64), name: z.string().min(1).max(256),
    generation: z.number().int().positive(), memoryMb: inventoryCount, processorCount: inventoryCount,
    rctEnabled: z.boolean(), passthroughDisks: z.boolean(),
  }).strict()).max(500),
  // #5351: one entry per physical slot; empty slots are populated: false.
  memoryModules: z.array(z.object({
    id: z.string().uuid(), locator: z.string().max(128), bankLabel: z.string().max(128).nullable(),
    populated: z.boolean(), capacityMb: inventoryCount, memoryType: z.string().max(32).nullable(),
    formFactor: z.string().max(32).nullable(), speedMts: inventoryCount, configuredSpeedMts: inventoryCount,
    manufacturer: z.string().max(128).nullable(), partNumber: z.string().max(128).nullable(),
    serialNumber: z.string().max(128).nullable(),
  }).strict()).max(500),
  collections: z.object({
    disks: partnerExportCollectionSchema, interfaces: partnerExportCollectionSchema,
    addresses: partnerExportCollectionSchema, virtualMachines: partnerExportCollectionSchema,
    memoryModules: partnerExportCollectionSchema,
  }).strict(),
});

const partnerNetworkEquipmentSchema = z.object({
  // #5213 W03: 'website'/'service' — an IP-less manual asset whose identity
  // is a URL. `address` was already reachable as null even for a
  // pre-existing type before this PR (a hand-entered printer/router/etc. only
  // needs ONE of ip/hostname/url — see AddNetworkAssetModal's identity rule
  // and discovered_assets_manual_identity_chk), it just wasn't declared
  // `.nullable()` here yet; this only makes the schema match what the column
  // has always allowed. `url`/`source` are new, ordinary (non-secret) fields
  // — see the `included` bucket for `discovered_assets` in
  // tenantExportPolicyRegistry.ts. `source`'s enum is DERIVED from the DB
  // enum (not hand-copied) so a future 4th source value fails loudly at the
  // type level instead of 500ing the whole export in production the moment
  // one ships — same reasoning as DISCOVERED_ASSET_TYPES in
  // routes/devices/schemas.ts. This schema is the strict allowlist
  // projectSiteInventory's output is validated against, so a field missing
  // here fails the whole export closed with a 500.
  id: z.string().uuid(), type: z.enum(['printer', 'router', 'switch', 'firewall', 'access_point', 'nas', 'website', 'service']),
  name: z.string().max(255).nullable(), address: z.string().min(1).max(45).nullable(), macAddress: z.string().max(17).nullable(),
  manufacturer: z.string().max(255).nullable(), model: z.string().max(255).nullable(),
  url: z.string().max(2048).nullable(), source: z.enum(discoveredAssetSourceEnum.enumValues),
}).strict();

export const partnerSiteInventoryExportRecordSchema = strictPartnerExportRecordSchema({
  subjectType: z.literal('site'),
  siteSubjectId: z.string().uuid(),
  networkEquipment: z.array(partnerNetworkEquipmentSchema).max(500),
  networkSegments: z.array(z.object({
    id: z.string().uuid(), cidr: z.string().min(1).max(50),
  }).strict()).max(500),
  collections: z.object({
    networkEquipment: partnerExportCollectionSchema,
    networkSegments: partnerExportCollectionSchema,
  }).strict(),
});
export const partnerInventoryExportRecordSchema = z.discriminatedUnion('subjectType', [
  partnerDeviceInventoryExportRecordSchema,
  partnerSiteInventoryExportRecordSchema,
]);
export const deviceInventoryExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerInventoryExportRecordSchema,
);

export const partnerDeviceSoftwareExportRecordSchema = strictPartnerExportRecordSchema({
  subjectType: z.literal('device'),
  deviceId: z.string().uuid(),
  software: z.array(z.object({
    id: z.string().uuid(), name: z.string().min(1).max(500), version: z.string().max(100).nullable(),
    vendor: z.string().max(255).nullable(), installedOn: z.string().date().nullable(), managed: z.boolean(),
  }).strict()).max(1000),
  collection: partnerExportCollectionSchema,
});
export const deviceSoftwareExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerDeviceSoftwareExportRecordSchema,
);

export const partnerRelationshipEndpointSchema = z.object({
  type: z.enum(['organization', 'site', 'device', 'interface', 'address', 'virtual_machine', 'discovered_asset']),
  id: z.string().uuid(),
}).strict();

export const partnerDeviceRelationshipExportRecordSchema = strictPartnerExportRecordSchema({
  subjectType: z.literal('device'),
  deviceId: z.string().uuid(),
  edges: z.array(z.object({
    key: z.string().min(1).max(128),
    type: z.enum(['organization_site', 'site_device', 'device_interface', 'interface_address', 'hyperv_host_vm', 'network_topology', 'device_link']),
    from: partnerRelationshipEndpointSchema,
    to: partnerRelationshipEndpointSchema,
    metadata: z.object({
      interfaceName: z.string().max(1000).nullable().optional(),
      assignment: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']).optional(),
      reservationEligible: z.boolean().optional(),
      connectionType: z.string().max(50).nullable().optional(),
      vlan: z.number().int().min(0).max(4095).nullable().optional(),
      linkGroupRole: z.string().max(16).nullable().optional(),
    }).strict(),
  }).strict()).max(500),
  collection: partnerExportCollectionSchema,
});

export const partnerSiteRelationshipExportRecordSchema = strictPartnerExportRecordSchema({
  subjectType: z.literal('site'),
  siteSubjectId: z.string().uuid(),
  edges: partnerDeviceRelationshipExportRecordSchema.shape.edges,
  collection: partnerExportCollectionSchema,
});
export const partnerRelationshipExportRecordSchema = z.discriminatedUnion('subjectType', [
  partnerDeviceRelationshipExportRecordSchema,
  partnerSiteRelationshipExportRecordSchema,
]);
export const deviceRelationshipsExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerRelationshipExportRecordSchema,
);

const partnerExportJsonSchema = z.json();
const partnerDefinitionScopeSchema = z.enum(['organization', 'partner']);
const nullableDefinitionString = z.string().max(12_288).nullable();

export const partnerConfigurationPolicyExportRecordSchema = strictPartnerExportRecordSchema({
  sourceScope: partnerDefinitionScopeSchema,
  name: z.string().min(1).max(255),
  description: nullableDefinitionString,
  status: z.enum(['active', 'inactive', 'archived']),
  // One-level inheritance (#5080). `features` stays the AUTHORED links only —
  // consumers derive the effective set by following this id. A parent of an
  // exported policy is itself exported (the parent closure in policySource), so
  // this never dangles inside a single export.
  parentPolicyId: z.string().uuid().nullable(),
  features: z.array(z.object({
    id: z.string().uuid(),
    type: z.string().min(1).max(100),
    policyId: z.string().uuid().nullable(),
    settings: partnerExportJsonSchema.nullable(),
  }).strict()).max(500),
});
export const configurationPolicyExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerConfigurationPolicyExportRecordSchema,
);

export const partnerConfigurationAssignmentExportRecordSchema = strictPartnerExportRecordSchema({
  policyId: z.string().uuid(),
  policyName: z.string().min(1).max(255),
  sourceScope: partnerDefinitionScopeSchema,
  level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
  targetId: z.string().uuid(),
  priority: z.number().int(),
  roleFilter: z.array(z.string().min(1).max(30)).max(100).nullable(),
  osFilter: z.array(z.string().min(1).max(10)).max(100).nullable(),
});
export const configurationAssignmentExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerConfigurationAssignmentExportRecordSchema,
);

export const partnerScriptExportRecordSchema = strictPartnerExportRecordSchema({
  sourceScope: partnerDefinitionScopeSchema,
  name: z.string().min(1).max(255),
  description: nullableDefinitionString,
  category: z.string().max(100).nullable(),
  osTypes: z.array(z.string().min(1).max(50)).max(20),
  language: z.enum(['powershell', 'bash', 'python', 'cmd']),
  content: z.string().max(12_288),
  parameters: partnerExportJsonSchema.nullable(),
  timeoutSeconds: z.number().int().positive(),
  runAs: z.enum(['system', 'user', 'elevated']),
  version: z.number().int().positive(),
  exitCodeSeverityMapping: partnerExportJsonSchema.nullable(),
});
export const scriptExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerScriptExportRecordSchema,
);

export const partnerAutomationExportRecordSchema = strictPartnerExportRecordSchema({
  sourceScope: partnerDefinitionScopeSchema,
  name: z.string().min(1).max(255),
  description: nullableDefinitionString,
  enabled: z.boolean(),
  trigger: partnerExportJsonSchema,
  conditions: partnerExportJsonSchema.nullable(),
  actions: z.array(partnerExportJsonSchema).max(500),
  onFailure: z.enum(['stop', 'continue', 'notify']),
  notificationTargets: partnerExportJsonSchema.nullable(),
  dependencies: z.array(z.object({
    resource: z.literal('scripts'),
    id: z.string().uuid(),
  }).strict()).max(500),
  /** W06 (#5221): the Job's newest flow conversion generation, or null. Additive. */
  conversion: z.object({
    id: z.string().uuid(),
    state: z.enum(['shadow', 'switched', 'reverted']),
    flowId: z.string().uuid(),
  }).strict().nullable(),
});
export const automationExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerAutomationExportRecordSchema,
);

/**
 * W04b (#12444): `id` is the flow id, the automations export's
 * `conversion.flowId`. `draft` is the editable document and `live` the
 * publication runs use; `live` is null when nothing is published. A paused
 * flow keeps its publication. No webhook secret, no run-time state.
 */
export const partnerFlowExportRecordSchema = strictPartnerExportRecordSchema({
  sourceScope: partnerDefinitionScopeSchema,
  draft: z.object({
    name: z.string().min(1).max(255),
    description: nullableDefinitionString,
    definition: partnerExportJsonSchema,
    definitionVersion: z.number().int().positive(),
    status: z.enum(['draft', 'enabled', 'paused', 'disabled']),
  }).strict(),
  live: z.object({
    sequence: z.number().int().positive(),
    enabledAt: partnerExportTimestampSchema.nullable(),
    /** The user whose authority the publication runs with; null once that user is deleted. */
    delegatorId: z.string().uuid().nullable(),
    definition: partnerExportJsonSchema,
  }).strict().nullable(),
});
export const flowExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerFlowExportRecordSchema,
);

const partnerBackupCommonShape = {
  sourceScope: partnerDefinitionScopeSchema,
  name: z.string().min(1).max(200),
  schedule: partnerExportJsonSchema.nullable(),
  retention: partnerExportJsonSchema.nullable(),
  exclusions: z.array(z.string().max(2000)).max(500),
  completenessGaps: z.array(z.object({
    code: z.literal('restore_procedure_unavailable'),
  }).strict()).max(1),
};
export const partnerBackupDestinationExportRecordSchema = strictPartnerExportRecordSchema({
  kind: z.literal('destination'),
  ...partnerBackupCommonShape,
  sourceScope: z.literal('organization'),
  type: z.enum(['file', 'system_image', 'database', 'application']),
  provider: z.enum(['local', 's3', 'azure_blob', 'google_cloud', 'backblaze']),
  compression: z.boolean(),
  encryption: z.boolean(),
  active: z.boolean(),
  default: z.boolean(),
});
export const partnerBackupProfileExportRecordSchema = strictPartnerExportRecordSchema({
  kind: z.literal('profile'),
  ...partnerBackupCommonShape,
  description: nullableDefinitionString,
  active: z.boolean(),
  selections: partnerExportJsonSchema,
  destinationId: z.string().uuid().nullable(),
});
export const partnerBackupPolicyExportRecordSchema = strictPartnerExportRecordSchema({
  kind: z.literal('policy'),
  ...partnerBackupCommonShape,
  sourceScope: z.literal('organization'),
  enabled: z.boolean(),
  destinationId: z.string().uuid(),
  targets: partnerExportJsonSchema,
  gfs: partnerExportJsonSchema.nullable(),
  legalHold: z.boolean(),
  legalHoldReason: nullableDefinitionString,
  bandwidthLimitMbps: z.number().int().positive().nullable(),
  backupWindowStart: z.string().max(5).nullable(),
  backupWindowEnd: z.string().max(5).nullable(),
  priority: z.number().int().nullable(),
});
export const partnerBackupConfigurationExportRecordSchema = z.discriminatedUnion('kind', [
  partnerBackupDestinationExportRecordSchema,
  partnerBackupProfileExportRecordSchema,
  partnerBackupPolicyExportRecordSchema,
]);
export const backupConfigurationExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerBackupConfigurationExportRecordSchema,
);

export const partnerCustomFieldExportRecordSchema = strictPartnerExportRecordSchema({
  sourceScope: partnerDefinitionScopeSchema,
  name: z.string().min(1).max(100),
  fieldKey: z.string().min(1).max(100),
  type: z.enum(['text', 'number', 'boolean', 'dropdown', 'date']),
  options: partnerExportJsonSchema.nullable(),
  required: z.boolean(),
  defaultValue: partnerExportJsonSchema.nullable(),
  deviceTypes: z.array(z.string().min(1).max(50)).max(100).nullable(),
});
export const customFieldExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerCustomFieldExportRecordSchema,
);

export const partnerCustomFieldValueExportRecordSchema = strictPartnerExportRecordSchema({
  deviceId: z.string().uuid(),
  definitionId: z.string().uuid(),
  target: z.object({
    type: z.literal('device'),
    id: z.string().uuid(),
  }).strict(),
  name: z.string().min(1).max(100),
  fieldKey: z.string().min(1).max(100),
  type: z.enum(['text', 'number', 'boolean', 'dropdown', 'date']),
  value: partnerExportJsonSchema,
});
export const customFieldValueExportEnvelopeSchema = createPartnerExportEnvelopeSchema(
  partnerCustomFieldValueExportRecordSchema,
);

// --- Provisioning create responses (#3243) -------------------------------
//
// Created-object responses reuse the exact read-side export record schemas
// (same strict allowlists, same revision contract), so `dtoSafety` /
// `exportSafety` apply to writes exactly as they do to reads. `data` is null
// only when the post-insert safety inspection blocked the record — the row
// exists either way, and `blocked` then carries the identity.
export function createPartnerProvisioningResponseSchema<T extends z.ZodType>(recordSchema: T) {
  return z.object({
    schemaVersion: z.literal('1'),
    data: recordSchema.nullable(),
    blocked: z.array(partnerExportBlockedRecordSchema).max(1).optional(),
  }).strict().superRefine((value, ctx) => {
    // The generic record type defeats inference on the refined object shape,
    // so narrow explicitly — only the null/blocked pairing is inspected here.
    const view = value as unknown as { data: unknown; blocked?: unknown[] };
    if ((view.data === null) !== (view.blocked !== undefined && view.blocked.length > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'blocked must be present exactly when data is null',
      });
    }
  });
}

export const organizationCreateResponseSchema = createPartnerProvisioningResponseSchema(
  partnerOrganizationExportRecordSchema,
);
export const siteCreateResponseSchema = createPartnerProvisioningResponseSchema(
  partnerSiteExportRecordSchema,
);

// Enrollment keys are not an export resource, so this record is a bespoke
// strict allowlist rather than a reuse of a read DTO. The hashed `key`
// column and `keySecretHash` are deliberately absent; the one-time raw key
// travels in the response's top-level `key` field, never inside `data`.
export const partnerEnrollmentKeyCreateRecordSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  siteId: z.string().uuid().nullable(),
  name: z.string().min(1).max(255),
  usageCount: z.number().int().nonnegative(),
  maxUsage: z.number().int().positive().nullable(),
  expiresAt: partnerExportTimestampSchema.nullable(),
  createdAt: partnerExportTimestampSchema,
}).strict();

export const enrollmentKeyCreateResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: partnerEnrollmentKeyCreateRecordSchema,
  /** Returned exactly once, at creation. 64-char hex, as on the human route. */
  key: z.string().regex(/^[0-9a-f]{64}$/u),
  /**
   * Per-key enrollment secret, returned exactly once alongside `key` — and
   * ONLY when the request set `issueEnrollmentSecret: true`.
   *
   * Optional rather than nullable on purpose. Its presence is the signal that
   * `enrollment_keys.key_secret_hash` was written, which is what makes the
   * agent enrollment path require this secret instead of the global
   * `AGENT_ENROLLMENT_SECRET`. A key minted without it is absent here, so a
   * client cannot read `null` as "issued but empty".
   *
   * Agents present it as the enrollment secret; it is stored as an unpeppered
   * SHA-256 because that is what the agent enrollment path compares against.
   */
  enrollmentSecret: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  /**
   * Which secret the agent must present when it redeems `key`.
   *
   * Always present, in both directions, because the failure it prevents is
   * silent and remote: a caller that assumes the wrong model gets a clean 201
   * here and a `403 Enrollment secret required` from
   * `routes/agents/enrollment.ts` at install time, with nothing tying the two
   * together. Deriving it from "is `enrollmentSecret` present?" would work for
   * a create and not at all for a replay, which never carries the secret.
   */
  enrollmentSecretSource: z.enum(['global', 'per_key']),
}).strict();

/**
 * Replay of a completed idempotent create. Deliberately a separate schema with
 * no `key` or `enrollmentSecret`: one-time credentials are returned by the
 * single committing request and can never be re-read, so a retry gets metadata
 * only. Keeping this strict and separate means a future edit cannot widen the
 * replay path into a credential-disclosure path.
 */
export const enrollmentKeyReplayResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: partnerEnrollmentKeyCreateRecordSchema,
  /**
   * Same contract as on the create response. Derived from whether the stored
   * row has a `key_secret_hash`, never from the secret itself — a replay is
   * metadata-only and the one-time credentials stay unrecoverable.
   */
  enrollmentSecretSource: z.enum(['global', 'per_key']),
  idempotencyReplay: z.literal(true),
}).strict();

export type PartnerExportEnvelope<T extends PartnerExportRecordBase> = {
  schemaVersion: '1';
  snapshotAt: string;
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
  blocked?: PartnerExportBlockedRecord[];
};

// ---------------------------------------------------------------------------
// Alerts feed (alerts:read). Latest-state change feed keyed by the writing
// transaction id (see migrations/2026-10-30-130000-partner-api-alerts-read.sql),
// so it has its own cursor/checkpoint contract rather than the timestamp
// watermark envelope above.
// ---------------------------------------------------------------------------
export const PARTNER_ALERT_STATUSES = ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'] as const;
export const PARTNER_ALERT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
const nullableTimestamp = partnerExportTimestampSchema.nullable();
const nullableUuid = z.string().uuid().nullable();

/** alerts:write returns state only; alert content requires alerts:read. */
export const partnerAlertWriteResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  changed: z.boolean(),
  data: z.object({
    id: z.string().uuid(),
    orgId: z.string().uuid(),
    status: z.enum(PARTNER_ALERT_STATUSES),
    acknowledgedAt: nullableTimestamp,
    resolvedAt: nullableTimestamp,
    resolutionReason: z.string().nullable(),
    acknowledgedByPrincipalId: nullableUuid,
    resolvedByPrincipalId: nullableUuid,
  }).strict(),
}).strict();

export const partnerAlertExportRecordSchema = z.object({
  // Every alert has an owner kind; only its reference can be unavailable.
  owner: z.object({ kind: z.enum(['device', 'topology_site', 'backup_workload']), ref: z.string().nullable() }).strict(),
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  // Null when the alert's device is gone or not in the alert's organization.
  deviceId: z.string().uuid().nullable(),
  // Current device hostname at read time: enrichment, NOT a feed event. A
  // device rename does not advance the feed and is excluded from `revision`.
  // Limits are 2x the DB varchar length, set when zod counted UTF-16 units.
  // zod >=4.6 counts code points like Postgres, so 2x is now only headroom;
  // kept rather than tightening a partner-facing response contract (#9976).
  deviceHostname: z.string().max(510).nullable(),
  severity: z.enum(PARTNER_ALERT_SEVERITIES),
  status: z.enum(PARTNER_ALERT_STATUSES),
  title: z.string().max(1000),
  message: z.string().max(12_000).nullable(),
  triggeredAt: partnerExportTimestampSchema,
  acknowledgedAt: nullableTimestamp,
  resolvedAt: nullableTimestamp,
  dismissedAt: nullableTimestamp,
  suppressedUntil: nullableTimestamp,
  requiresHuman: z.boolean(),
  episodeId: nullableUuid,
  ruleId: nullableUuid,
  monitorId: nullableUuid,
  // Opaque, monotonic per row: changes whenever the row is written. Compare
  // for equality only; never parse.
  changeVersion: z.string().regex(/^[0-9]{1,20}$/u),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export type PartnerAlertExportRecord = z.infer<typeof partnerAlertExportRecordSchema>;

export const partnerAlertFeedEnvelopeSchema = z.object({
  schemaVersion: z.literal('1'),
  mode: z.enum(['full', 'incremental']),
  data: z.array(partnerAlertExportRecordSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
  // Present exactly on the last page of a traversal: pass it back as `since`
  // to fetch everything written after this traversal. Persist it only after
  // the whole traversal has been processed.
  checkpoint: partnerExportCursorTokenSchema.nullable(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.hasMore !== (value.nextCursor !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nextCursor'], message: 'nextCursor must be present exactly when hasMore is true' });
  }
  if (value.hasMore === (value.checkpoint !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['checkpoint'], message: 'checkpoint must be present exactly on the last page' });
  }
});


// ─── Partner API tickets (tickets:read) ───────────────────────────────────────

export const PARTNER_TICKET_STATUSES = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] as const;
export const PARTNER_TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const PARTNER_TICKET_SOURCES = ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] as const;
export const PARTNER_TICKET_WORK_KINDS = ['support', 'deliverable', 'project_task'] as const;
// #7900: the fixed ITIL classification (separate from workKind).
export const PARTNER_TICKET_TYPES = ['incident', 'service_request', 'problem', 'change'] as const;
export const PARTNER_TICKET_COMMENT_TYPES = ['comment', 'internal', 'status_change', 'assignment', 'time_entry', 'system'] as const;
export const PARTNER_TICKET_ORIGIN_PRINCIPAL_KINDS = ['user', 'ai_agent', 'system', 'service_principal', 'unknown'] as const;
/** Long free-text ticket fields are capped in the DTO (see alerts.message). */
export const PARTNER_TICKET_TEXT_MAX = 12_000;

const partnerTicketRequesterSchema = z.object({
  // The canonical requester PERSON (contacts) and the optional portal LOGIN.
  contactId: nullableUuid,
  portalUserId: nullableUuid,
  // Snapshot taken at creation (2x varchar(255); see deviceHostname above).
  name: z.string().max(510).nullable(),
  email: z.string().max(510).nullable(),
}).strict();

export const partnerTicketExportRecordSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  // Legacy display id (always present) and the per-partner sequence number.
  ticketNumber: z.string().max(100),
  internalNumber: z.string().max(40).nullable(),
  subject: z.string().max(510),
  description: z.string().max(PARTNER_TICKET_TEXT_MAX).nullable(),
  status: z.enum(PARTNER_TICKET_STATUSES),
  // The partner's custom status row the core status was set through, if any.
  statusId: nullableUuid,
  priority: z.enum(PARTNER_TICKET_PRIORITIES),
  source: z.enum(PARTNER_TICKET_SOURCES),
  workKind: z.enum(PARTNER_TICKET_WORK_KINDS),
  ticketType: z.enum(PARTNER_TICKET_TYPES),
  categoryId: nullableUuid,
  assigneeId: nullableUuid,
  deviceId: nullableUuid,
  requester: partnerTicketRequesterSchema,
  tags: z.array(z.string().max(100)).max(50),
  // External PSA/ITSM correlation, set by the integration itself.
  externalTicketId: z.string().max(510).nullable(),
  externalTicketUrl: z.string().max(4096).nullable(),
  dueDate: nullableTimestamp,
  firstResponseAt: nullableTimestamp,
  resolvedAt: nullableTimestamp,
  closedAt: nullableTimestamp,
  pendingReason: z.string().max(PARTNER_TICKET_TEXT_MAX).nullable(),
  resolutionNote: z.string().max(PARTNER_TICKET_TEXT_MAX).nullable(),
  responseSlaMinutes: z.number().int().nullable(),
  resolutionSlaMinutes: z.number().int().nullable(),
  slaBreachedAt: nullableTimestamp,
  slaBreachReason: z.string().max(1000).nullable(),
  // #8973: the stored SLA deadlines (read-only, additive). Null when the
  // target is null. *_warnAt is the 80% "breaching soon" point.
  responseDueAt: nullableTimestamp,
  resolutionDueAt: nullableTimestamp,
  responseWarnAt: nullableTimestamp,
  resolutionWarnAt: nullableTimestamp,
  createdAt: partnerExportTimestampSchema,
  updatedAt: partnerExportTimestampSchema,
  // The migration window that imported the ticket (#8313), null for a live
  // one. A mirror skips imported rows with it, so an import is never pushed
  // back into its own source.
  migrationWindowId: nullableUuid,
  // #8972: set when this ticket was merged into another; the record is then a
  // read-only tombstone. Null on every other ticket.
  mergedIntoTicketId: nullableUuid,
  mergedAt: nullableTimestamp,
  // Opaque, monotonic per row: changes whenever the row is written. Compare
  // for equality only; never parse.
  changeVersion: z.string().regex(/^[0-9]{1,20}$/u),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export type PartnerTicketExportRecord = z.infer<typeof partnerTicketExportRecordSchema>;

/**
 * A removed ticket on the feed: soft-deleted, still in an accessible org. No
 * other field — the consumer already holds the record. A ticket moved OUT of
 * the principal's org set is not representable here (its new org is not
 * readable) and is observed through the reconciliation list instead.
 */
export const partnerTicketTombstoneSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  removed: z.literal(true),
  reason: z.literal('deleted'),
  deletedAt: partnerExportTimestampSchema,
  changeVersion: z.string().regex(/^[0-9]{1,20}$/u),
}).strict();

export type PartnerTicketTombstone = z.infer<typeof partnerTicketTombstoneSchema>;

export const partnerTicketFeedItemSchema = z.union([partnerTicketExportRecordSchema, partnerTicketTombstoneSchema]);

export const partnerTicketFeedEnvelopeSchema = z.object({
  schemaVersion: z.literal('1'),
  mode: z.enum(['full', 'incremental']),
  data: z.array(partnerTicketFeedItemSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
  // Present exactly on the last page of a traversal: pass it back as `since`
  // to fetch everything written after this traversal. Persist it only after
  // the whole traversal has been processed.
  checkpoint: partnerExportCursorTokenSchema.nullable(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.hasMore !== (value.nextCursor !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nextCursor'], message: 'nextCursor must be present exactly when hasMore is true' });
  }
  if (value.hasMore === (value.checkpoint !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['checkpoint'], message: 'checkpoint must be present exactly on the last page' });
  }
});

/**
 * GET /partner-api/tickets/ids — reconciliation list: every LIVE ticket in
 * the accessible org set with its changeVersion, keyset-paged by id. A mirror
 * diffs it on a schedule to drop tickets it holds that are no longer
 * reachable (moved out of the set, or anything it missed).
 */
export const partnerTicketIdRecordSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  changeVersion: z.string().regex(/^[0-9]{1,20}$/u),
}).strict();

export const partnerTicketIdListSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.array(partnerTicketIdRecordSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
}).strict().superRefine((value, ctx) => {
  if (value.hasMore !== (value.nextCursor !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nextCursor'], message: 'nextCursor must be present exactly when hasMore is true' });
  }
});

/** GET /partner-api/tickets/:id — one record, no feed metadata. */
export const partnerTicketRecordResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: partnerTicketExportRecordSchema,
}).strict();

export const partnerTicketCommentExportRecordSchema = z.object({
  id: z.string().uuid(),
  ticketId: z.string().uuid(),
  orgId: z.string().uuid(),
  commentType: z.enum(PARTNER_TICKET_COMMENT_TYPES),
  isPublic: z.boolean(),
  // 'internal' (staff or machine), 'portal', 'email', 'ai_agent'. The
  // machine author is named by originPrincipalKind, never by a user id.
  authorType: z.string().max(100).nullable(),
  authorName: z.string().max(510).nullable(),
  originPrincipalKind: z.enum(PARTNER_TICKET_ORIGIN_PRINCIPAL_KINDS),
  // The partner service principal that wrote a 'service_principal' row (or
  // the agent run for an 'ai_agent' row); a mirror compares it to its own
  // principal id to suppress exactly its own echo.
  originPrincipalId: nullableUuid,
  content: z.string().max(PARTNER_TICKET_TEXT_MAX),
  // Status-change / assignment feed rows carry the transition here.
  oldValue: z.string().max(2000).nullable(),
  newValue: z.string().max(2000).nullable(),
  createdAt: partnerExportTimestampSchema,
  editedAt: nullableTimestamp,
  // #8313: the migration window that imported the comment (null when live),
  // and, for an imported comment, who wrote it in the source — display only,
  // no Breeze user or contact. `name` is also in authorName.
  migrationWindowId: nullableUuid,
  originalAuthor: z.object({
    name: z.string().max(510).nullable(),
    email: z.string().max(640).nullable(),
    kind: z.enum(['staff', 'requester']),
  }).strict().nullable(),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export type PartnerTicketCommentExportRecord = z.infer<typeof partnerTicketCommentExportRecordSchema>;

/** A deleted comment: returned in its creation-order slot with no content. */
export const partnerTicketCommentTombstoneSchema = z.object({
  id: z.string().uuid(),
  ticketId: z.string().uuid(),
  orgId: z.string().uuid(),
  removed: z.literal(true),
  deletedAt: partnerExportTimestampSchema,
  createdAt: partnerExportTimestampSchema,
}).strict();

export type PartnerTicketCommentTombstone = z.infer<typeof partnerTicketCommentTombstoneSchema>;

export const partnerTicketCommentListItemSchema = z.union([partnerTicketCommentExportRecordSchema, partnerTicketCommentTombstoneSchema]);

/**
 * GET /partner-api/tickets/:id/comments — keyset pages in creation order.
 * Edits surface as a changed `revision` + `editedAt`; deletes as tombstones.
 * `created_at` never changes, so the keyset stays valid across both.
 */
export const partnerTicketCommentListSchema = z.object({
  schemaVersion: z.literal('1'),
  ticketId: z.string().uuid(),
  data: z.array(partnerTicketCommentListItemSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.hasMore !== (value.nextCursor !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nextCursor'], message: 'nextCursor must be present exactly when hasMore is true' });
  }
});

// ---------------------------------------------------------------------------
// Device status feed (device-status:read, #7577). LIVE state read at request
// time — deliberately NOT part of the material-change export: no revision, no
// sourceUpdatedAt, no snapshotAt/watermark, and no partner-export read locks.
// Heartbeats would turn every row over constantly (see #6698).
// ---------------------------------------------------------------------------
// Same enum the console and MCP query_devices read (devices.status).
export const PARTNER_DEVICE_STATUSES = deviceStatusEnum.enumValues;

export const partnerDeviceStatusRecordSchema = z.object({
  deviceId: z.string().uuid(),
  orgId: z.string().uuid(),
  siteId: z.string().uuid(),
  status: z.enum(PARTNER_DEVICE_STATUSES),
  lastSeenAt: partnerExportTimestampSchema.nullable(),
  // 2x the varchar(50) column; see deviceHostname above.
  agentVersion: z.string().max(100),
}).strict();

export type PartnerDeviceStatusRecord = z.infer<typeof partnerDeviceStatusRecordSchema>;

export const partnerDeviceStatusEnvelopeSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.array(partnerDeviceStatusRecordSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.hasMore !== (value.nextCursor !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nextCursor'], message: 'nextCursor must be present exactly when hasMore is true' });
  }
});

// ---------------------------------------------------------------------------
// Inbound email review queue and customer email domains (#15065).
// ---------------------------------------------------------------------------
export const partnerEmailReviewRecordSchema = z.object({
  id: z.string().uuid(),
  fromAddress: z.string().nullable(),
  toAddress: z.string().nullable(),
  subject: z.string().nullable(),
  status: z.enum(['quarantined', 'failed']),
  reason: z.string().nullable(),
  receivedAt: partnerExportTimestampSchema,
  // Text that the secret scanner stopped: the field is null and named here. The
  // email itself stays listed, so that it can still be converted or dismissed.
  withheldFields: z.array(z.enum(['fromAddress', 'toAddress', 'subject', 'reason'])).min(1).optional(),
}).strict();
export type PartnerEmailReviewRecord = z.infer<typeof partnerEmailReviewRecordSchema>;

export const partnerEmailReviewEnvelopeSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.array(partnerEmailReviewRecordSchema).max(500),
  nextCursor: partnerExportCursorTokenSchema.nullable(),
  hasMore: z.boolean(),
}).strict();

export const partnerEmailReviewWriteResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.object({
    id: z.string().uuid(),
    status: z.enum(['created', 'ignored']),
    ticketId: z.string().uuid().nullable(),
    orgId: z.string().uuid().nullable(),
  }).strict(),
}).strict();

export const partnerCustomerEmailDomainsResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.array(z.object({
    id: z.string().uuid(),
    orgId: z.string().uuid(),
    domain: z.string(),
    isActive: z.boolean(),
    autoCreateContact: z.boolean(),
    verifiedAt: partnerExportTimestampSchema.nullable(),
  }).strict()),
}).strict();

/**
 * Write responses (tickets:write). `data` is the full record when the secret
 * scanner passes; when it fires the record is withheld (`data: null`, the
 * offending paths in `blocked`) but the ids are always present so the caller
 * can correlate. `idempotencyReplay` marks a retry answered from the claim.
 */
export const partnerTicketWriteResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  data: partnerTicketExportRecordSchema.nullable(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(1).optional(),
  idempotencyReplay: z.literal(true).optional(),
}).strict();

export const partnerTicketCommentWriteResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  id: z.string().uuid(),
  ticketId: z.string().uuid(),
  orgId: z.string().uuid(),
  data: partnerTicketCommentExportRecordSchema.nullable(),
  blocked: z.array(partnerExportBlockedRecordSchema).max(1).optional(),
  idempotencyReplay: z.literal(true).optional(),
}).strict();

/** Current external-ticket read model, shared by refs and PSA mappings. */
export const partnerAlertExternalTicketRecordSchema = z.object({
  source: z.enum(['partner_api', 'psa']),
  partnerServicePrincipalId: nullableUuid,
  externalId: z.string(),
  externalUrl: z.string().nullable(),
  externalNumber: z.string().nullable(),
  state: z.string().nullable(),
  createdAt: partnerExportTimestampSchema,
  updatedAt: nullableTimestamp,
}).strict();

export const partnerAlertExternalTicketsResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  data: z.array(partnerAlertExternalTicketRecordSchema),
}).strict();

export const partnerAlertExternalTicketPutResponseSchema = z.object({
  schemaVersion: z.literal('1'),
  changed: z.boolean(),
  data: z.object({
    alertId: z.string().uuid(), orgId: z.string().uuid(), partnerServicePrincipalId: z.string().uuid(),
    externalId: z.string(), externalUrl: z.string().nullable(), externalNumber: z.string().nullable(),
    createdAt: partnerExportTimestampSchema, updatedAt: partnerExportTimestampSchema,
  }).strict(),
}).strict();

export const partnerAlertExternalTicketDeleteResponseSchema = z.object({
  schemaVersion: z.literal('1'), deleted: z.boolean(),
}).strict();

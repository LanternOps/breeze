import { describe, expect, it } from 'vitest';
import {
  COLLECTION_OUTCOMES,
  CONFIDENCE_LEVELS,
  DIAGNOSTIC_STATES,
  DIRECTNESS_VALUES,
  EVIDENCE_CLASSES,
  FRESHNESS_VALUES,
  HEALTH_COVERAGE_VALUES,
  HEALTH_STATUSES,
  LAYOUT_PATCH_BODY_MAX_BYTES,
  LIFECYCLE_VALUES,
  NODE_KINDS,
  OBSERVATION_METHODS,
  POSITION_SOURCES,
  RELATIONSHIP_KINDS,
  REPORT_KINDS,
  TOPOLOGY_VIEWS,
  TOPOLOGY_COVERAGE_REASON_CODES,
  coverageReasonCodeSchema,
  coverageReasonSchema,
  relationshipDetailResponseSchema,
  relationshipEvidenceResponseSchema,
  collectionOutcomeSchema,
  confidenceSchema,
  diagnosticStateSchema,
  directnessSchema,
  evidenceClassSchema,
  freshnessSchema,
  graphQuerySchema,
  graphResponseSchema,
  healthCoverageSchema,
  healthStatusSchema,
  isLayoutPatchBodySizeAllowed,
  layoutPatchSchema,
  layoutWriteResultSchema,
  lifecycleSchema,
  nodeKindSchema,
  observationMethodSchema,
  positionSourceSchema,
  presentationEdgeSchema,
  presentationNodeSchema,
  relationshipKindSchema,
  reportKindSchema,
  topologyViewSchema,
} from './topology';
import { graphNodeSchema, TOPOLOGY_INTERFACE_KINDS, topologyInterfaceKindEvidence, topologyNetworkClass } from './topology';
import { TOPOLOGY_CONSUMER_DEFAULT_PREFIXES, isTopologyConsumerDefaultPrefix } from './topology';
import { topologyInterfaceRowSchema } from './topologyCollection';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const NODE_ID = '22222222-2222-4222-8222-222222222222';
const NODE_2_ID = '33333333-3333-4333-8333-333333333333';
const RELATIONSHIP_ID = '44444444-4444-4444-8444-444444444444';
const BINDING_ID = '55555555-5555-4555-8555-555555555555';
const RESULT_ID = '66666666-6666-4666-8666-666666666666';
const PRESENTATION_ID = 'presentation:overview:site-1111:gateway';

const ENUM_CASES = [
  ['nodeKindSchema', nodeKindSchema, NODE_KINDS],
  ['relationshipKindSchema', relationshipKindSchema, RELATIONSHIP_KINDS],
  ['evidenceClassSchema', evidenceClassSchema, EVIDENCE_CLASSES],
  ['confidenceSchema', confidenceSchema, CONFIDENCE_LEVELS],
  ['freshnessSchema', freshnessSchema, FRESHNESS_VALUES],
  ['lifecycleSchema', lifecycleSchema, LIFECYCLE_VALUES],
  ['collectionOutcomeSchema', collectionOutcomeSchema, COLLECTION_OUTCOMES],
  ['healthStatusSchema', healthStatusSchema, HEALTH_STATUSES],
  ['healthCoverageSchema', healthCoverageSchema, HEALTH_COVERAGE_VALUES],
  ['topologyViewSchema', topologyViewSchema, TOPOLOGY_VIEWS],
  ['directnessSchema', directnessSchema, DIRECTNESS_VALUES],
  ['diagnosticStateSchema', diagnosticStateSchema, DIAGNOSTIC_STATES],
  ['reportKindSchema', reportKindSchema, REPORT_KINDS],
  ['observationMethodSchema', observationMethodSchema, OBSERVATION_METHODS],
  ['positionSourceSchema', positionSourceSchema, POSITION_SOURCES],
] as const;

describe.each(ENUM_CASES)('%s', (_name, schema, values) => {
  it('accepts every canonical value', () => {
    for (const value of values) expect(schema.safeParse(value).success).toBe(true);
  });

  it('rejects an unknown value', () => {
    expect(schema.safeParse('future_value').success).toBe(false);
  });
});

const health = {
  status: 'healthy',
  coverage: 'monitored',
  scope: 'node',
  originNodeId: NODE_ID,
  resultId: RESULT_ID,
  reasons: [],
  freshness: 'fresh',
} as const;

const evidence = {
  classes: ['observed'],
  methods: ['lldp'],
  count: '1',
  lastObservedAt: '2026-09-15T12:00:00.000Z',
} as const;

const node = {
  id: NODE_ID,
  kind: 'endpoint',
  role: 'workstation',
  label: 'Desk 01',
  bindings: [{ id: BINDING_ID, type: 'device', referenceId: RESULT_ID }],
  lifecycle: 'active',
  freshness: 'fresh',
  evidence,
  health,
  availableActions: ['diagnose'],
} as const;

const relationship = {
  id: RELATIONSHIP_ID,
  kind: 'physical_link',
  directionality: 'undirected',
  sourceNodeId: NODE_ID,
  targetNodeId: NODE_2_ID,
  sourceInterfaceId: null,
  targetInterfaceId: null,
  meaning: 'physical',
  directness: 'direct',
  evidence,
  confidence: 'high',
  lifecycle: 'active',
  freshness: 'fresh',
  health,
  excluded: false,
  availableActions: ['diagnose'],
} as const;

const position = {
  nodeId: NODE_ID,
  x: 12.5,
  y: -9,
  pinned: true,
  source: 'user',
  rowRevision: '9007199254740993',
} as const;

const graphResponse = {
  schemaVersion: 1,
  siteId: SITE_ID,
  view: 'overview',
  asOf: '2026-09-15T12:00:00.000Z',
  revisions: { graph: '9007199254740993', health: '7', layout: '11' },
  nodes: [node],
  relationships: [relationship],
  presentation: {
    nodes: [{
      id: PRESENTATION_ID,
      view: 'overview',
      role: 'gateway',
      label: 'Other gateways',
      memberCount: 3,
      frontierToken: 'opaque-frontier-token',
      authority: false,
    }],
    edges: [{
      id: 'presentation:overview:site-1111:gateway-edge',
      sourceNodeId: NODE_ID,
      targetNodeId: PRESENTATION_ID,
      relationshipKind: null,
      presentationOnly: true,
      meaning: 'aggregate',
      contributingRelationshipIds: [RELATIONSHIP_ID],
      memberCount: 3,
      frontierToken: 'opaque-frontier-token',
      authority: false,
    }],
  },
  layout: { algorithm: 'elk', version: 1, positions: [position] },
  counts: {
    totalNodes: 4, totalRelationships: 3, visibleNodes: 2, visibleRelationships: 1,
    omittedNodes: 2, omittedRelationships: 2,
  },
  coverage: { state: 'limited', reasons: [{ code: 'projection_limit', message: 'Projection is bounded' }] },
  frontier: [{ token: 'opaque-frontier-token', label: 'More gateways', memberCount: 3 }],
  permissions: { canEdit: true, canDiagnose: true, canConfigureMonitoring: false, canMoveDevices: false },
} as const;

describe('graphQuerySchema', () => {
  it('defaults the graph view, health option and node limit', () => {
    expect(graphQuerySchema.parse({})).toEqual({
      view: 'overview', hops: 1, includeHealth: false, limit: 500,
    });
  });

  it('accepts bounded query-string values', () => {
    expect(graphQuerySchema.parse({
      view: 'logical', focusNodeId: NODE_ID, hops: '2', includeHealth: 'true', limit: '1',
    })).toEqual({ view: 'logical', focusNodeId: NODE_ID, hops: 2, includeHealth: true, limit: 1 });
  });

  it('accepts the maximum graph limit and rejects values above it', () => {
    expect(graphQuerySchema.parse({ limit: 1000 }).limit).toBe(1000);
    expect(graphQuerySchema.safeParse({ limit: 1001 }).success).toBe(false);
  });

  it('rejects malformed IDs and out-of-range hops', () => {
    expect(graphQuerySchema.safeParse({ focusNodeId: PRESENTATION_ID }).success).toBe(false);
    expect(graphQuerySchema.safeParse({ hops: 3 }).success).toBe(false);
  });

  it('rejects unknown query keys instead of stripping them', () => {
    expect(graphQuerySchema.safeParse({ siteId: SITE_ID }).success).toBe(false);
  });
});

describe('layoutPatchSchema', () => {
  it('accepts an empty or bounded canonical batch and preserves revision precision', () => {
    expect(layoutPatchSchema.parse({ expectedRevision: '9007199254740993', positions: [] }))
      .toEqual({ expectedRevision: '9007199254740993', positions: [] });
    expect(layoutPatchSchema.safeParse({
      expectedRevision: '0', positions: [{ nodeId: NODE_ID, x: -1_000_000, y: 1_000_000, pinned: false }],
    }).success).toBe(true);
  });

  it('rejects non-canonical layout IDs and non-finite coordinates', () => {
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1', positions: [
      { nodeId: 'presentation:overview:scope:gateway', x: 1, y: 2, pinned: false },
    ] }).success).toBe(false);
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1', positions: [
      { nodeId: SITE_ID, x: Infinity, y: 2, pinned: false },
    ] }).success).toBe(false);
    expect(graphQuerySchema.parse({}).limit).toBe(500);
  });

  it('rejects malformed revisions, coordinates outside the bound and missing fields', () => {
    for (const expectedRevision of ['', '-1', '+1', '01', '1.0', 1]) {
      expect(layoutPatchSchema.safeParse({ expectedRevision, positions: [] }).success).toBe(false);
    }
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1', positions: [
      { nodeId: NODE_ID, x: 1_000_001, y: 0, pinned: false },
    ] }).success).toBe(false);
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1' }).success).toBe(false);
  });

  it('rejects unknown keys and batches larger than 1,000 positions', () => {
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1', positions: [], ignored: true }).success).toBe(false);
    const item = { nodeId: NODE_ID, x: 0, y: 0, pinned: false };
    expect(layoutPatchSchema.safeParse({ expectedRevision: '1', positions: Array(1001).fill(item) }).success).toBe(false);
  });

  it('exposes the pre-parse 256 KiB byte limit', () => {
    expect(LAYOUT_PATCH_BODY_MAX_BYTES).toBe(256 * 1024);
    expect(isLayoutPatchBodySizeAllowed(LAYOUT_PATCH_BODY_MAX_BYTES)).toBe(true);
    expect(isLayoutPatchBodySizeAllowed(LAYOUT_PATCH_BODY_MAX_BYTES + 1)).toBe(false);
    expect(isLayoutPatchBodySizeAllowed(-1)).toBe(false);
    expect(isLayoutPatchBodySizeAllowed(1.5)).toBe(false);
  });
});

describe('presentation schemas', () => {
  it('accepts presentation namespace IDs without granting authority', () => {
    expect(presentationNodeSchema.safeParse(graphResponse.presentation.nodes[0]).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...graphResponse.presentation.nodes[0], authority: true }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...graphResponse.presentation.nodes[0], id: NODE_ID }).success).toBe(false);
  });

  it('requires null relationship kind and presentation-only semantics', () => {
    const edge = graphResponse.presentation.edges[0];
    expect(presentationEdgeSchema.safeParse(edge).success).toBe(true);
    expect(presentationEdgeSchema.safeParse({ ...edge, relationshipKind: 'attachment' }).success).toBe(false);
    expect(presentationEdgeSchema.safeParse({ ...edge, presentationOnly: false }).success).toBe(false);
  });

  it('keeps schematic edges free of invented contributing authority', () => {
    const schematic = {
      id: 'presentation:physical:scope:cable', sourceNodeId: NODE_ID, targetNodeId: NODE_2_ID,
      relationshipKind: null, presentationOnly: true, meaning: 'schematic',
      contributingRelationshipIds: [], authority: false,
    };
    expect(presentationEdgeSchema.safeParse(schematic).success).toBe(true);
    expect(presentationEdgeSchema.safeParse({ ...schematic, contributingRelationshipIds: [RELATIONSHIP_ID] }).success).toBe(false);
  });
});

describe('graphResponseSchema', () => {
  it('validates the complete graph, layout and permission envelope', () => {
    const parsed = graphResponseSchema.parse(graphResponse);
    expect(parsed.revisions.graph).toBe('9007199254740993');
    expect(parsed.layout.positions[0]?.rowRevision).toBe('9007199254740993');
  });

  it('rejects unknown schema versions and keys', () => {
    expect(graphResponseSchema.safeParse({ ...graphResponse, schemaVersion: 2 }).success).toBe(false);
    expect(graphResponseSchema.safeParse({ ...graphResponse, extra: true }).success).toBe(false);
  });

  it('requires UTC timestamps rather than offset-local timestamps', () => {
    expect(graphResponseSchema.safeParse({ ...graphResponse, asOf: '2026-09-15T06:00:00-06:00' }).success).toBe(false);
  });

  it('takes the number of devices, and an answer from before it was sent', () => {
    const counts = { ...graphResponse.counts, totalDevices: 3 };
    expect(graphResponseSchema.parse({ ...graphResponse, counts }).counts.totalDevices).toBe(3);
    expect(graphResponseSchema.parse(graphResponse).counts).not.toHaveProperty('totalDevices');
    expect(graphResponseSchema.safeParse({ ...graphResponse, counts: { ...counts, totalDevices: '3' } }).success).toBe(false);
  });

  it('rejects missing envelope sections and string-valued bounded counts', () => {
    const { permissions: _permissions, ...missingPermissions } = graphResponse;
    expect(graphResponseSchema.safeParse(missingPermissions).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse, counts: { ...graphResponse.counts, totalNodes: '4' },
    }).success).toBe(false);
  });

  it('requires an explanation when health status or freshness is unknown', () => {
    expect(graphResponseSchema.safeParse({
      ...graphResponse,
      nodes: [{ ...node, health: { ...health, status: 'unknown', reasons: [] } }],
    }).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse,
      nodes: [{ ...node, health: { ...health, freshness: 'unknown', reasons: [] } }],
    }).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse,
      nodes: [{
        ...node,
        health: {
          ...health,
          status: 'unknown',
          freshness: 'unknown',
          reasons: [{ code: 'not_evaluated', message: 'No health result has been evaluated' }],
        },
      }],
    }).success).toBe(true);
  });

  it('requires an explanation for limited or unknown graph coverage', () => {
    expect(graphResponseSchema.safeParse({
      ...graphResponse, coverage: { state: 'limited', reasons: [] },
    }).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse, coverage: { state: 'unknown', reasons: [] },
    }).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse, coverage: { state: 'complete', reasons: [] },
    }).success).toBe(true);
  });

  it('enforces the 1,000-node and 2,000-relationship response bounds', () => {
    expect(graphResponseSchema.safeParse({
      ...graphResponse, nodes: Array(1001).fill(node),
    }).success).toBe(false);
    expect(graphResponseSchema.safeParse({
      ...graphResponse, relationships: Array(2001).fill(relationship),
    }).success).toBe(false);
  });
});

describe('layoutWriteResultSchema', () => {
  it('validates the accepted-batch-only response shape', () => {
    const result = { siteId: SITE_ID, view: 'overview', layoutRevision: '9007199254740993', positions: [position] };
    expect(layoutWriteResultSchema.parse(result)).toEqual(result);
  });

  it('requires server-owned position fields and rejects unknown keys', () => {
    const { source: _source, ...positionWithoutSource } = position;
    expect(layoutWriteResultSchema.safeParse({
      siteId: SITE_ID, view: 'overview', layoutRevision: '1', positions: [positionWithoutSource],
    }).success).toBe(false);
    expect(layoutWriteResultSchema.safeParse({
      siteId: SITE_ID, view: 'overview', layoutRevision: '1', positions: [], actorId: RESULT_ID,
    }).success).toBe(false);
  });
});

describe('M2 physical read contracts (D11)', () => {
  const port = { interfaceId: RESULT_ID, name: 'port-24', alias: 'Uplink', key: 'if:24', retired: false } as const;
  const endpoint = (nodeId: string) => ({ nodeId, label: 'Core switch', port, reportedPort: null });
  const detail = {
    siteId: NODE_ID, graphRevision: '7', relationship: { ...relationship, excluded: true },
    endpoints: { source: endpoint(NODE_ID), target: { ...endpoint(NODE_2_ID), port: null, reportedPort: { namespace: 'if_index', value: '12' } } },
    physical: { method: 'fdb', resolution: 'resolved', portRole: 'learned', association: null, fdbSelection: 'competing' },
    alternatives: [{ relationshipId: BINDING_ID, sourceNodeId: NODE_2_ID, sourceNodeLabel: 'Access switch', targetNodeId: NODE_ID, port, confidence: 'low' }],
    exclusions: [{ id: RESULT_ID, view: 'physical', reason: 'Lab cable', createdAt: '2026-09-15T12:00:00.000Z' }],
    detailCoverage: { state: 'limited', reason: 'fdb_competing_candidates' },
  } as const;

  it('exports the coverage reason schema with the M0/M1 codes kept and M2 codes added', () => {
    for (const code of ['topology_preparing', 'legacy_evidence_only', 'projection_bounded']) expect(TOPOLOGY_COVERAGE_REASON_CODES).toContain(code);
    for (const code of ['collection_complete_empty', 'collection_unsupported', 'collection_timeout', 'collection_failed', 'collection_partial_limit',
      'collection_partial', 'credentials_missing', 'interface_unresolved', 'controller_site_unmapped', 'controller_site_other_org', 'no_collector']) {
      expect(TOPOLOGY_COVERAGE_REASON_CODES).toContain(code);
      expect(coverageReasonCodeSchema.safeParse(code).success).toBe(true);
    }
    expect(coverageReasonSchema.safeParse({ code: 'collection_timeout', message: 'Timed out', count: 2 }).success).toBe(true);
    // Additive: a code outside the known list and a reason without a count still parse.
    expect(coverageReasonSchema.safeParse({ code: 'legacy_evidence_only', message: 'Legacy' }).success).toBe(true);
    expect(coverageReasonSchema.safeParse({ code: 'future_reason', message: 'Later' }).success).toBe(true);
    expect(coverageReasonSchema.safeParse({ code: 'x', message: 'Bad count', count: -1 }).success).toBe(false);
    expect(coverageReasonSchema.safeParse({ code: 'x', message: 'Extra', extra: 1 }).success).toBe(false);
  });

  it('validates relationship detail with ports, alternatives and exclusion state', () => {
    expect(relationshipDetailResponseSchema.safeParse(detail).success).toBe(true);
    expect(relationshipDetailResponseSchema.safeParse({ ...detail, physical: null, alternatives: [], exclusions: [] }).success).toBe(true);
    expect(relationshipDetailResponseSchema.safeParse({ ...detail, extra: true }).success).toBe(false);
    expect(relationshipDetailResponseSchema.safeParse({ ...detail, physical: { ...detail.physical, portRole: 'cable' } }).success).toBe(false);
    expect(relationshipDetailResponseSchema.safeParse({ ...detail, alternatives: Array.from({ length: 51 }, () => detail.alternatives[0]) }).success).toBe(false);
  });

  it('validates paginated evidence with observations, confirmations and detail status', () => {
    const evidenceResponse = {
      siteId: NODE_ID, graphRevision: '7', relationshipId: RELATIONSHIP_ID, cursor: null,
      observations: [{ id: RESULT_ID, method: 'lldp', evidenceClass: 'observed', producerKind: 'discovery', protocol: 'lldp',
        observedAt: '2026-09-15T12:00:00.000Z', effectiveAt: '2026-09-15T12:00:00.000Z', receivedAt: '2026-09-15T12:00:01.000Z',
        freshUntil: '2026-09-15T13:00:00.000Z', status: 'expired' }],
      confirmations: [{ sourceId: BINDING_ID, producerKind: 'discovery', protocol: 'lldp', firstPositiveAt: '2026-09-15T11:00:00.000Z',
        lastPositiveAt: '2026-09-15T12:00:00.000Z', freshUntil: '2026-09-15T13:00:00.000Z', lifecycle: 'active', completeMissCount: 0 }],
      summary: evidence, details: { state: 'available', reason: null },
    };
    expect(relationshipEvidenceResponseSchema.safeParse(evidenceResponse).success).toBe(true);
    expect(relationshipEvidenceResponseSchema.safeParse({ ...evidenceResponse, details: { state: 'unavailable', reason: 'legacy_summary_only' } }).success).toBe(true);
    expect(relationshipEvidenceResponseSchema.safeParse({ ...evidenceResponse, observations: [{ ...evidenceResponse.observations[0], attributes: {} }] }).success).toBe(false);
    expect(relationshipEvidenceResponseSchema.safeParse({ ...evidenceResponse, details: { state: 'gone', reason: null } }).success).toBe(false);
  });
});

describe('grouped overview contract (2026-10-02)', () => {
  const inventory = {
    source: 'device', name: 'DRT-HYG3', addresses: ['10.1.2.57', 'fe80::1c2a'], mac: 'aa:bb:cc:dd:ee:ff',
    vendor: null, model: null, os: 'windows 10.0.19045', type: 'workstation',
    presence: { state: 'offline', source: 'agent', agentStatus: 'offline', lastSeenAt: '2026-10-01T22:00:00.000Z' },
  };
  const group = {
    kind: 'network', basis: 'inferred_site_prefix', networkClass: 'lan', prefix: '10.1.2.0/24', address: null,
    gatewayAddresses: ['10.1.2.100'], conflict: false, observerCount: 20,
    members: [{ nodeId: NODE_ID, placement: 'observed', primary: true, stale: false }, { nodeId: NODE_2_ID, placement: 'address_match', primary: true, stale: false }],
    canonicalNodeIds: [NODE_ID],
  };
  const groupNode = { ...graphResponse.presentation.nodes[0], id: 'presentation:overview:abc123:net-0123456789abcdef0123456789abcdef01234567',
    role: 'network_group', label: '10.1.2.0/24', group };

  it('accepts optional inventory on graph nodes and keeps nodes without it valid', () => {
    const node = graphResponse.nodes[0];
    expect(graphNodeSchema.safeParse(node).success).toBe(true);
    expect(graphNodeSchema.safeParse({ ...node, inventory }).success).toBe(true);
    expect(graphNodeSchema.safeParse({ ...node, inventory: { ...inventory, addresses: Array(9).fill('10.0.0.1') } }).success).toBe(false);
    expect(graphNodeSchema.safeParse({ ...node, inventory: { ...inventory, presence: { ...inventory.presence, state: 'healthy' } } }).success).toBe(false);
    expect(graphNodeSchema.safeParse({ ...node, inventory: { ...inventory, extra: 1 } }).success).toBe(false);
  });

  it('accepts group metadata on presentation nodes with the 64-char id segment', () => {
    expect(presentationNodeSchema.safeParse(groupNode).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, members: [{ nodeId: 'presentation:x', placement: 'observed', primary: true, stale: false }] } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, kind: 'switch' } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, members: [{ ...group.members[0], placement: 'guessed' }] } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...groupNode, authority: true }).success).toBe(false);
  });

  it('accepts a declared lan group and an empty declared card; rejects an unknown declaration state (site location W1)', () => {
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, declaration: { state: 'declared', sources: ['discovery_profile'] } } }).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, declaration: { state: 'undeclared', sources: [] } } }).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...groupNode, memberCount: 0, group: { ...group, basis: 'declared_site_network', members: [], canonicalNodeIds: [],
      gatewayAddresses: [], observerCount: 0, declaration: { state: 'declared', sources: ['network_baseline'] } } }).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, declaration: { state: 'maybe', sources: [] } } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, declaration: { state: 'declared', sources: ['dhcp_scope'] } } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...groupNode, group: { ...group, declaration: { state: 'declared', sources: [], extra: 1 } } }).success).toBe(false);
  });

  it('labels aggregate edges with a presentation role without inventing authority', () => {
    const edge = { ...graphResponse.presentation.edges[0], role: 'routes_via' };
    expect(presentationEdgeSchema.safeParse(edge).success).toBe(true);
    expect(presentationEdgeSchema.safeParse({ ...edge, role: 'cable' }).success).toBe(false);
    expect(presentationEdgeSchema.safeParse({ ...edge, role: 'shared_devices', contributingRelationshipIds: [] }).success).toBe(false);
  });

  it('accepts neighbour-cache corroboration only with its bounded provenance (#7816)', () => {
    const neighbor = { method: 'neighbor_cache', evidenceClass: 'inferred', confidence: 'low', observerNodeId: NODE_ID, observerLabel: 'DRT-HYG3',
      sourceId: NODE_2_ID, rowKey: 'n:10.1.2.80', interfaceName: 'Ethernet', address: '10.1.2.80', mac: '00:11:22:33:44:55', state: 'stale',
      confirmedAt: '2026-10-02T10:00:00.000Z', expiresAt: '2026-10-02T10:15:00.000Z' };
    const seen = { nodeId: NODE_2_ID, placement: 'neighbor_seen', primary: true, stale: false, neighbor };
    const withSeen = (member: unknown, extra: Record<string, unknown> = {}) => ({ ...groupNode, group: { ...group, members: [member], ...extra } });
    expect(presentationNodeSchema.safeParse(withSeen(seen)).success).toBe(true);
    // neighbor_seen needs provenance; other placements never carry it.
    expect(presentationNodeSchema.safeParse(withSeen({ ...seen, neighbor: undefined })).success).toBe(false);
    expect(presentationNodeSchema.safeParse(withSeen({ ...group.members[1], neighbor })).success).toBe(false);
    // Never "verified", never a canonical method or confidence upgrade.
    expect(presentationNodeSchema.safeParse(withSeen({ ...seen, neighbor: { ...neighbor, confidence: 'high' } })).success).toBe(false);
    expect(presentationNodeSchema.safeParse(withSeen({ ...seen, neighbor: { ...neighbor, state: 'failed' } })).success).toBe(false);
    expect(presentationNodeSchema.safeParse(withSeen({ ...seen, neighbor: { ...neighbor, observerLabel: 'x'.repeat(256) } })).success).toBe(false);
    expect(presentationNodeSchema.safeParse(withSeen({ ...seen, neighbor: { ...neighbor, producerEpoch: 'e' } })).success).toBe(false);
    expect(presentationNodeSchema.safeParse(withSeen(seen, { neighborCoverage: 'limited', conflictBasis: ['gateway_mac'] })).success).toBe(true);
    expect(presentationNodeSchema.safeParse(withSeen(seen, { conflictBasis: ['gateway_vendor'] })).success).toBe(false);
  });

  it('accepts corroborated gateway MACs on a gateway group (#7817)', () => {
    const gateway = { ...groupNode, role: 'gateway_group', group: { ...group, kind: 'gateway', basis: 'reported_gateway', networkClass: null, prefix: null,
      address: '10.1.2.1', gatewayAddresses: [], members: [],
      gatewayMacs: [{ address: '10.1.2.1', mac: '00:11:22:33:44:55', observerCount: 3, confirmedAt: '2026-10-02T10:00:00.000Z', expiresAt: '2026-10-02T10:15:00.000Z' }] } };
    expect(presentationNodeSchema.safeParse(gateway).success).toBe(true);
    expect(presentationNodeSchema.safeParse({ ...gateway, group: { ...gateway.group, gatewayMacs: Array(17).fill(gateway.group.gatewayMacs[0]) } }).success).toBe(false);
    expect(presentationNodeSchema.safeParse({ ...gateway, group: { ...gateway.group, gatewayMacs: [{ ...gateway.group.gatewayMacs[0], verified: true }] } }).success).toBe(false);
  });

  it('round-trips a whole grouped response', () => {
    const response = { ...graphResponse, nodes: [{ ...graphResponse.nodes[0], inventory }], presentation: { nodes: [groupNode], edges: graphResponse.presentation.edges } };
    expect(graphResponseSchema.safeParse(response).success).toBe(true);
  });

  it.each([
    ['10.1.2.0/24', 'lan'], ['192.168.0.0/16', 'lan'], ['2600:100e:b238:76c8::/64', 'lan'],
    ['169.254.0.0/16', 'link_local'], ['fe80::/64', 'link_local'],
    ['100.124.30.54/32', 'host'], ['fd60:da62:3322::e3c/128', 'host'],
    ['100.64.0.0/10', 'overlay'], ['100.100.0.0/16', 'overlay'], ['fd7a:115c:a1e0::/48', 'overlay'],
    ['0.0.0.0/0', 'other'], ['::/0', 'other'], ['10.0.0.0/7', 'other'],
  ])('classifies %s as %s', (prefix, expected) => {
    expect(topologyNetworkClass(prefix)).toBe(expected);
  });

  // #7819: the agent-reported interface kind wins; CIDR is only the fallback for an unknown kind.
  it.each([
    // A VPN on an ordinary RFC1918 range is an overlay, whatever its CIDR looks like.
    ['10.8.0.0/24', 'tunnel', 'overlay'], ['192.168.50.0/24', 'tunnel', 'overlay'], ['fd00:1234::/64', 'tunnel', 'overlay'],
    // A tunnel's own single-host address (Tailscale 100.x/32, WireGuard /32) is the overlay, not a host route.
    ['100.101.102.103/32', 'tunnel', 'overlay'], ['fd7a:115c:a1e0::1/128', 'tunnel', 'overlay'],
    // A genuine CGNAT LAN on a link-layer interface stays a LAN.
    ['100.64.0.0/10', 'ethernet', 'lan'], ['100.100.0.0/16', 'wifi', 'lan'], ['100.72.0.0/16', 'bridge', 'lan'],
    // A cellular uplink is a WAN, not a site LAN: a carrier CGNAT address keeps the CIDR guess.
    ['100.80.0.0/12', 'cellular', 'overlay'], ['10.20.0.0/16', 'cellular', 'lan'],
    ['fd7a:115c:a1e0::/48', 'ethernet', 'lan'],
    // Address-shape facts are not heuristics: link-local scope and single-host prefixes still apply on a link.
    ['169.254.0.0/16', 'tunnel', 'link_local'], ['fe80::/64', 'tunnel', 'link_local'], ['169.254.0.0/16', 'ethernet', 'link_local'],
    ['10.1.2.3/32', 'ethernet', 'host'], ['0.0.0.0/0', 'ethernet', 'other'],
    // Unknown/ambiguous kinds (and old rows with no kind) keep the CIDR heuristic exactly.
    ['100.64.0.0/10', 'unknown', 'overlay'], ['100.64.0.0/10', 'virtual', 'overlay'], ['100.64.0.0/10', 'other', 'overlay'],
    ['100.64.0.0/10', null, 'overlay'], ['100.64.0.0/10', undefined, 'overlay'], ['100.64.0.0/10', 'not-a-kind', 'overlay'],
    ['10.8.0.0/24', 'unknown', 'lan'], ['10.8.0.0/24', null, 'lan'], ['100.124.30.54/32', 'virtual', 'host'],
  ] as const)('classifies %s on a %s interface as %s', (prefix, kind, expected) => {
    expect(topologyNetworkClass(prefix, kind)).toBe(expected);
  });

  it('maps every reportable interface kind to exactly one evidence class', () => {
    expect(Object.fromEntries(TOPOLOGY_INTERFACE_KINDS.map((kind) => [kind, topologyInterfaceKindEvidence(kind)]))).toEqual({
      ethernet: 'link', wifi: 'link', bridge: 'link', cellular: 'unknown', tunnel: 'tunnel', virtual: 'unknown', other: 'unknown', unknown: 'unknown',
    });
    expect(topologyInterfaceKindEvidence(null)).toBe('unknown');
    expect(topologyInterfaceKindEvidence(undefined)).toBe('unknown');
  });

  it('accepts exactly the shared interface kinds on the agent interface row', () => {
    const row = { rowKey: 'k', interfaceKey: 'k', osIndex: 1, name: 'eth0', adminState: 'up', operState: 'up', mtu: 1500, addresses: [] };
    for (const kind of TOPOLOGY_INTERFACE_KINDS) expect(topologyInterfaceRowSchema.safeParse({ ...row, kind }).success).toBe(true);
    expect(topologyInterfaceRowSchema.safeParse({ ...row, kind: 'wireguard' }).success).toBe(false);
  });
});

describe('isTopologyConsumerDefaultPrefix', () => {
  it('keeps the reviewed list frozen at 19 entries', () => {
    expect(TOPOLOGY_CONSUMER_DEFAULT_PREFIXES).toHaveLength(19);
    expect(Object.isFrozen(TOPOLOGY_CONSUMER_DEFAULT_PREFIXES)).toBe(true);
  });
  it.each([
    ['192.168.1.0/24', true],
    ['192.168.69.0/24', true],
    ['192.168.68.0/24', true],
    ['10.1.5.0/24', false],
    ['10.0.0.0/24', true],
    ['10.0.0.0/16', true],
    ['172.16.5.0/24', false],
    ['not-a-prefix', false],
    ['', false],
    ['192.168.1.0/33', false],
    ['192.168.1.0', false],
    ['fd00::/64', false],
    ['fe80::/10', false],
    ['300.1.1.0/24', false],
  ])('isTopologyConsumerDefaultPrefix(%s) = %s', (prefix, expected) => {
    expect(isTopologyConsumerDefaultPrefix(prefix)).toBe(expected);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';
import { bodyLimitForPath } from './bodyLimit';

const MB = 1024 * 1024;
const KB = 1024;

describe('bodyLimitForPath', () => {
  it('keeps the 1MB default on the public Xero webhook (Xero W05 refinement 8)', () => {
    expect(bodyLimitForPath('/api/v1/webhooks/xero')).toMatchObject({ rule: 'default', maxSize: 1 * MB });
  });

  it('caps the public EDR push webhook at 256 KB, exact /webhooks/edr/<uuid> only (W03 PR-B)', () => {
    expect(bodyLimitForPath('/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e')).toEqual({
      rule: 'edr-webhook', maxSize: 256 * KB, error: 'Request body too large',
    });
    // Anything that is not the exact route shape keeps the default (the route 404s it).
    expect(bodyLimitForPath('/api/v1/webhooks/edr/not-a-uuid').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/x').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/edr/connections').rule).toBe('default');
  });

  it('caps the public flow webhook at 262144 bytes, exact /webhooks/flows/<uuid> only (W05)', () => {
    expect(bodyLimitForPath('/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e')).toEqual({
      rule: 'flow-webhook', maxSize: 262144, error: 'Request body too large',
    });
    expect(bodyLimitForPath('/api/v1/webhooks/flows/not-a-uuid').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/x').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/webhooks/flows').rule).toBe('default');
  });

  it('carves out software inventory bulk and its targets at 4.5 MiB, exact paths only (#7947)', () => {
    for (const path of ['/api/v1/software-inventory/bulk', '/api/v1/software-inventory/query/targets']) {
      expect(bodyLimitForPath(path)).toMatchObject({ rule: 'software-inventory-bulk', maxSize: 4.5 * MB });
    }
    for (const path of ['/api/v1/software-inventory/approve', '/api/v1/software-inventory/bulk/extra', '/api/v1/software-inventory']) {
      expect(bodyLimitForPath(path).rule).toBe('default');
    }
  });

  it('carves out the software policy remediate route at 4.5 MiB, exact path only (#15436)', () => {
    expect(bodyLimitForPath('/api/v1/software-policies/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/remediate')).toMatchObject({ rule: 'software-remediate', maxSize: 4.5 * MB });
    for (const path of ['/api/v1/software-policies/x', '/api/v1/software-policies/x/check', '/api/v1/software-policies/x/remediate/preview']) {
      expect(bodyLimitForPath(path).rule).toBe('default');
    }
  });

  it('applies the tight 1MB default to ordinary routes', () => {
    expect(bodyLimitForPath('/api/v1/devices')).toEqual({
      rule: 'default',
      maxSize: 1 * MB,
      error: 'Request body too large',
    });
    expect(bodyLimitForPath('/api/v1/software/catalog')).toEqual({
      rule: 'default',
      maxSize: 1 * MB,
      error: 'Request body too large',
    });
  });

  it('carves out dev-push binary uploads at 150MB', () => {
    expect(bodyLimitForPath('/api/v1/dev/push')).toEqual({
      rule: 'dev-push',
      maxSize: 150 * MB,
      error: 'Binary too large (max 150MB)',
    });
    expect(bodyLimitForPath('/api/v1/dev/push/anything')).toEqual({
      rule: 'dev-push',
      maxSize: 150 * MB,
      error: 'Binary too large (max 150MB)',
    });
  });

  // Regression for #2401: agent command results on the heartbeat/REST
  // fallback leg can legitimately carry multi-MB stdout (capture_pprof
  // profiles, big script output). commandResultSchema caps stdout/stderr at
  // 5MB each; the body limit must not 413 a schema-valid result.
  it('carves out agent command-result submissions at 12MB', () => {
    expect(
      bodyLimitForPath('/api/v1/agents/agent-1/commands/11111111-1111-4111-8111-111111111111/result'),
    ).toEqual({
      rule: 'agent-command-result',
      maxSize: 12 * MB,
      error: 'Command result too large (max 12MB)',
    });
    // The bare /commands collection route keeps the default; it is not one of
    // the carved-out ingest segments.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/commands').maxSize).toBe(1 * MB);
    // /heartbeat is now carved to 5MB (#3516) — covered by its own test below.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/heartbeat').maxSize).toBe(5 * MB);
  });

  // Sized from the agent's 4MB file_write cap (~5.6MB base64 + JSON envelope);
  // the agent's WS read limit is derived from the same cap (issue #2399).
  it('carves out file-browser uploads at 8MB', () => {
    expect(bodyLimitForPath('/api/v1/system-tools/devices/dev-1/files/upload')).toEqual({
      rule: 'file-upload',
      maxSize: 8 * MB,
      error: 'File too large (max 4MB)',
    });
  });

  // Regression for #1377: the software package (installer) upload route must get a
  // 500MB+ carve-out, not the 1MB default. Before the fix, any installer over 1MB
  // was rejected by the global gate with "Request body too large" before the route's
  // own 500MB MAX_UPLOAD_SIZE check could run.
  it('carves out software package installer uploads above the route 500MB cap (#1377)', () => {
    const result = bodyLimitForPath('/api/v1/software/catalog/cat-123/versions/upload');
    expect(result.error).toBe('Package too large (max 500MB)');
    expect(result.maxSize).toBeGreaterThan(500 * MB);
    expect(result.maxSize).toBe(512 * MB);
  });

  it('does not over-match the software carve-out to sibling software routes', () => {
    // The version metadata route (no file body) and the catalog list must stay at the default.
    expect(bodyLimitForPath('/api/v1/software/catalog/cat-123/versions').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/software/catalog/cat-123/versions/upload/extra').maxSize).toBe(1 * MB);
  });

  // #3516: agent inventory/heartbeat ingest routes each declare a route-level
  // 5MB bodyLimit that the global 1MB gate was silently overriding, so a large
  // software inventory 413'd and sync went permanently stale.
  it('carves out agent inventory/heartbeat ingest routes at 5MB (#3516)', () => {
    for (const seg of ['hardware', 'software', 'disks', 'network', 'connections', 'changes', 'heartbeat']) {
      expect(
        bodyLimitForPath(`/api/v1/agents/agent-1/${seg}`).maxSize,
        `agents/${seg} should be carved to 5MB`,
      ).toBe(5 * MB);
    }
  });

  it('does not widen the deliberately-1MB agent routes or over-match siblings (#3516)', () => {
    // monitoring-results declares its own 1MB route limit — must NOT be widened.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/monitoring-results').maxSize).toBe(1 * MB);
    // warranty-info declares 1MB too.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/warranty-info').maxSize).toBe(1 * MB);
    // logs/process-sample declare tighter route limits and are not in the allowlist.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/logs').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/agents/agent-1/process-sample').maxSize).toBe(1 * MB);
    // The commands result route keeps its own (earlier, more specific) 12MB carve-out.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/commands/cmd-1/result').maxSize).toBe(12 * MB);
    // Anchored: a deeper path under a matched segment must not match.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/software/extra').maxSize).toBe(1 * MB);
    // A non-listed sibling stays at the default.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/status').maxSize).toBe(1 * MB);
  });

  // Script bundle intake (#3245): a bundle can carry a whole script library;
  // the schema caps scripts-per-bundle and per-content size, and 20MB is the
  // effective total-bundle cap.
  it('carves out script bundle import/preview at 20MB', () => {
    expect(bodyLimitForPath('/api/v1/scripts/bundle/import')).toEqual({
      rule: 'script-bundle',
      maxSize: 20 * MB,
      error: 'Bundle too large (max 20MB)',
    });
    expect(bodyLimitForPath('/api/v1/scripts/bundle/preview')).toEqual({
      rule: 'script-bundle',
      maxSize: 20 * MB,
      error: 'Bundle too large (max 20MB)',
    });
    // Export (GET, no body) and the rest of /scripts stay on the default.
    expect(bodyLimitForPath('/api/v1/scripts/bundle/export').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/scripts').maxSize).toBe(1 * MB);
  });

  // Chunked package uploads (#2951): each chunk is a raw octet-stream request
  // of at most 8MB (the client's UPLOAD_CHUNK_SIZE); 9MB gives the route's own
  // per-chunk size check headroom to answer with its specific message.
  it('carves out software upload-session chunks at 9MB', () => {
    expect(
      bodyLimitForPath(
        '/api/v1/software/catalog/11111111-1111-4111-8111-111111111111/versions/uploads/22222222-2222-4222-8222-222222222222/chunks',
      ),
    ).toEqual({
      rule: 'software-chunk',
      maxSize: 9 * MB,
      error: 'Chunk too large (max 8MB)',
    });
    // Session create/status/complete/abort stay on the tight default.
    expect(
      bodyLimitForPath(
        '/api/v1/software/catalog/11111111-1111-4111-8111-111111111111/versions/uploads',
      ).maxSize,
    ).toBe(1 * MB);
  });

  // Regression for #3482: quote block/cover image uploads. The UI advertises
  // "PNG or JPEG, up to 5 MB" (WebP dropped in #3483 — pdfkit can't embed it)
  // and the route registers its own 5MB+64KB bodyLimit, but the global gate
  // ran first and 413'd anything over 1MB with the generic "Request body too
  // large".
  it('carves out quote image uploads at the route 5MB cap (#3482)', () => {
    expect(bodyLimitForPath('/api/v1/quotes/11111111-1111-4111-8111-111111111111/images')).toEqual({
      rule: 'image-upload',
      maxSize: 5 * MB + 64 * KB,
      error: 'Image too large (max 5 MB)',
    });
    // Sibling quote routes keep the tight default.
    expect(bodyLimitForPath('/api/v1/quotes').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/quotes/quote-1').maxSize).toBe(1 * MB);
    // GET of a single image is not the upload route.
    expect(bodyLimitForPath('/api/v1/quotes/quote-1/images/img-1').maxSize).toBe(1 * MB);
  });

  // Same shadowing bug, same 5MB advertised cap, found alongside #3482.
  it('carves out catalog item image and user avatar uploads at 5MB', () => {
    expect(bodyLimitForPath('/api/v1/catalog/item-1/image')).toEqual({
      rule: 'image-upload',
      maxSize: 5 * MB + 64 * KB,
      error: 'Image too large (max 5 MB)',
    });
    // Avatar keeps its own wording: at equal thresholds this gate answers
    // before the route's middleware, so the message here is what callers see.
    expect(bodyLimitForPath('/api/v1/users/me/avatar')).toEqual({
      rule: 'avatar',
      maxSize: 5 * MB + 64 * KB,
      error: 'Avatar file too large (max 5 MB)',
    });
    expect(bodyLimitForPath('/api/v1/catalog/item-1').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/users/me').maxSize).toBe(1 * MB);
  });

  it('carves out contract template version uploads at the route 10MB cap', () => {
    expect(
      bodyLimitForPath('/api/v1/contracts/contract-templates/tpl-1/versions/upload'),
    ).toEqual({
      rule: 'contract-template',
      maxSize: 10 * MB + 64 * KB,
      error: 'File exceeds the 10MB upload limit',
    });
    expect(bodyLimitForPath('/api/v1/contracts/contract-templates/tpl-1/versions').maxSize).toBe(1 * MB);
  });

  it('allows a 4 MiB adjacency report plus envelope on topology/adjacency only', () => {
    expect(bodyLimitForPath('/api/v1/agents/agent-1/topology/adjacency')).toEqual({
      rule: 'agent-topology-adjacency', maxSize: 4 * MB + 64 * KB, error: 'Adjacency report too large (max 4 MiB)',
    });
    expect(bodyLimitForPath('/api/v1/agents/agent-1/topology/adjacency/extra').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/agents/agent-1/topology').maxSize).toBe(1 * MB);
  });

  it('allows the 8 MiB topologyV1 companion plus the legacy telemetry body on unifi-telemetry only', () => {
    expect(bodyLimitForPath('/api/v1/agents/agent-1/unifi-telemetry')).toEqual({
      rule: 'agent-unifi-telemetry', maxSize: 9 * MB, error: 'UniFi telemetry too large (max 8 MiB topology + 1 MiB telemetry)',
    });
    expect(bodyLimitForPath('/api/v1/agents/agent-1/unifi-telemetry/extra').maxSize).toBe(1 * MB);
    expect(bodyLimitForPath('/api/v1/agents/agent-1/unifi-collectors').maxSize).toBe(1 * MB);
  });

  it('allows exactly 2 MiB on hardware-health without widening sibling paths', () => {
    expect(bodyLimitForPath('/api/v1/agents/agent-1/hardware-health')).toEqual({
      rule: 'agent-hardware-health',
      maxSize: 2 * 1024 * 1024,
      error: 'Request body too large',
    });
    for (const suffix of [
      'hardware-health/extra',
      'hardware-health-extra',
      'monitoring-results',
      'warranty-info',
    ]) {
      expect(bodyLimitForPath(`/api/v1/agents/agent-1/${suffix}`).maxSize).toBe(1024 * 1024);
    }
  });

  it('allows exactly 2 MiB on workloads without widening sibling paths', () => {
    expect(bodyLimitForPath('/api/v1/agents/agent-1/workloads')).toEqual({
      rule: 'agent-workloads',
      maxSize: 2 * 1024 * 1024,
      error: 'Request body too large',
    });
    for (const suffix of ['workloads/extra', 'workloads-extra', 'warranty-info']) {
      expect(bodyLimitForPath(`/api/v1/agents/agent-1/${suffix}`).maxSize).toBe(1024 * 1024);
    }
  });

  // #3517: the rule label is what body-limit telemetry groups on, so it has to
  // stay a closed set AND actually discriminate. A carve-out that reuses another
  // branch's label (or forgets to change 'default') would silently file its 413s
  // under the wrong bucket — exactly the blindness this telemetry exists to fix.
  it('gives every carve-out branch a distinct, non-default rule label (#3517)', () => {
    const sampled: Record<string, string> = {
      'dev-push': '/api/v1/dev/push',
      'file-upload': '/api/v1/system-tools/devices/dev-1/files/upload',
      'software-chunk':
        '/api/v1/software/catalog/cat-1/versions/uploads/up-1/chunks',
      'software-package': '/api/v1/software/catalog/cat-1/versions/upload',
      'agent-command-result': '/api/v1/agents/agent-1/commands/cmd-1/result',
      'script-bundle': '/api/v1/scripts/bundle/import',
      'image-upload': '/api/v1/catalog/item-1/image',
      avatar: '/api/v1/users/me/avatar',
      'contract-template': '/api/v1/contracts/contract-templates/tpl-1/versions/upload',
      'agreement-signed-copy': '/api/v1/contracts/agreement-requests/record-signed',
      'agent-ingest': '/api/v1/agents/agent-1/software',
      'agent-hardware-health': '/api/v1/agents/agent-1/hardware-health',
      'agent-time-status': '/api/v1/agents/agent-1/time-status',
      'agent-wake-status': '/api/v1/agents/agent-1/wake-status',
      'agent-workloads': '/api/v1/agents/agent-1/workloads',
      'edr-webhook': '/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e',
      'flow-webhook': '/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e',
      'wisp-thread-attachment': '/api/v1/wisp/thread/11111111-1111-4111-8111-111111111111/attachments',
    };
    for (const [rule, path] of Object.entries(sampled)) {
      expect({ path, rule: bodyLimitForPath(path).rule }).toEqual({ path, rule });
    }
    expect(bodyLimitForPath('/api/v1/devices').rule).toBe('default');
    // agent-logs / agent-process-sample are route-level rules: their limits are
    // TIGHTER than the global default, so the gate must NOT claim them.
    expect(bodyLimitForPath('/api/v1/agents/agent-1/logs').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/agents/agent-1/process-sample').rule).toBe('default');
    // Labels are Sentry tag values: bounded, and free of the characters
    // `sentry.ts` rejects (`/?#`, CR/LF) so they can never smuggle a path.
    for (const rule of [
      ...Object.keys(sampled),
      'default',
      'agent-logs',
      'agent-process-sample',
    ]) {
      expect(rule).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    }
  });
});

/**
 * Drift guard for the recurring "route-level bodyLimit is shadowed by the
 * global gate" bug (#1377, #3482, and the three sibling upload routes #3482
 * swept up).
 *
 * The global gate is registered as `app.use('*', ...)` in index.ts, long before
 * any sub-app is mounted, so it ALWAYS runs first. A `bodyLimit({ maxSize })`
 * declared on an individual route is therefore unreachable above whatever
 * `bodyLimitForPath` grants that path — writing one without a matching carve-out
 * here silently caps the route at 1MB while the code (and usually the UI copy)
 * claims otherwise.
 *
 * Every route file that registers its own bodyLimit must be listed below with
 * the concrete path(s) it guards and the global limit that path actually gets.
 * Adding a new one fails this test until the author records the decision.
 */
const ROUTE_LEVEL_BODY_LIMITS: Record<
  string,
  {
    // A bare string path gets `globalMaxSize`; a `{ path, maxSize }` entry
    // carries its own expected limit, for files whose routes legitimately differ
    // (e.g. heartbeat.ts serves /heartbeat at 5MB and /monitoring-results at 1MB).
    paths: (string | { path: string; maxSize: number })[];
    globalMaxSize: number;
    note: string;
  }
> = {
  'portalScim.ts': {
    paths: ['/api/v1/scim/portal/v2/Users'],
    globalMaxSize: 1 * MB,
    note: 'tighter than the gate — 64 KiB SCIM User / PatchOp body (portal registration W9 #11386); the SCIM error body answers 413.',
  },
  'devPush.ts': {
    paths: ['/api/v1/dev/push'],
    globalMaxSize: 150 * MB,
    note: 'carved out — agent binaries',
  },
  'users.ts': {
    paths: ['/api/v1/users/me/avatar'],
    globalMaxSize: 5 * MB + 64 * KB,
    note: 'carved out — 5MB avatar',
  },
  'catalog/catalog.ts': {
    paths: ['/api/v1/catalog/item-1/image'],
    globalMaxSize: 5 * MB + 64 * KB,
    note: 'carved out — 5MB product image',
  },
  'contracts/agreementRequests.ts': {
    paths: ['/api/v1/contracts/agreement-requests/record-signed'],
    globalMaxSize: 10 * MB + 64 * KB,
    note: 'carved out — 10MB externally signed agreement copy (#8865 W1c)',
  },
  'contracts/templates.ts': {
    paths: ['/api/v1/contracts/contract-templates/tpl-1/versions/upload'],
    globalMaxSize: 10 * MB + 64 * KB,
    note: 'carved out — 10MB template document',
  },
  'quotes/acceptanceEvidence.ts': {
    paths: ['/api/v1/quotes/quote-1/acceptance/evidence'],
    globalMaxSize: 10 * MB + 64 * KB,
    note: 'carved out — 10MB accept-on-behalf evidence file (#6633)',
  },
  'quotes/lifecycle.ts': {
    paths: ['/api/v1/quotes/quote-1/images'],
    globalMaxSize: 5 * MB + 64 * KB,
    note: 'carved out — 5MB quote image (#3482)',
  },
  'agents/heartbeat.ts': {
    // /heartbeat carved to 5MB (#3516). /monitoring-results deliberately stays
    // at the 1MB default: its own route-level bodyLimit is 1MB, so the gate must
    // agree — this per-path override is the guard against widening it by accident.
    paths: [
      '/api/v1/agents/agent-1/heartbeat',
      { path: '/api/v1/agents/agent-1/monitoring-results', maxSize: 1 * MB },
    ],
    globalMaxSize: 5 * MB,
    note: 'carved out — 5MB agent heartbeat ingest (#3516); monitoring-results kept at its declared 1MB.',
  },
  'agents/inventory.ts': {
    // hardware/software/disks/network carved to 5MB (#3516) so the schema item
    // caps (software: 10,000 items) bind instead of the 1MB byte gate.
    // warranty-info declares its own 1MB route limit and stays there.
    paths: [
      '/api/v1/agents/agent-1/hardware',
      '/api/v1/agents/agent-1/software',
      '/api/v1/agents/agent-1/disks',
      '/api/v1/agents/agent-1/network',
      { path: '/api/v1/agents/agent-1/warranty-info', maxSize: 1 * MB },
    ],
    globalMaxSize: 5 * MB,
    note: 'carved out — 5MB agent inventory ingest (#3516); warranty-info kept at its declared 1MB.',
  },
  'agents/attestation.ts': {
    paths: ['/api/v1/agents/agent-1/attestation/challenge', '/api/v1/agents/agent-1/attestation/complete'],
    globalMaxSize: 1 * MB,
    note: 'tighter than the gate — 16 KiB TPM attestation bodies (#8318 T1).',
  },
  'agents/connections.ts': {
    paths: ['/api/v1/agents/agent-1/connections'],
    globalMaxSize: 5 * MB,
    note: 'carved out — 5MB agent connections ingest (#3516); same shape as heartbeat/inventory.',
  },
  'agents/pamElevationUnable.ts': {
    paths: ['/api/v1/agents/agent-1/pam/elevation-unable'],
    globalMaxSize: 1 * MB,
    note: 'tighter than the gate — 8 KiB device-unable report (#9517), enforced on bytes read so a chunked body is capped too.',
  },
  'agents/elevationWithdraw.ts': {
    paths: ['/api/v1/agents/agent-1/elevation-requests/10000000-0000-4000-8000-000000000009/withdraw'],
    globalMaxSize: 1 * MB,
    note: 'tighter than the gate — 4 KiB withdraw body (#8971).',
  },
  'agents/hardwareHealth.ts': {
    paths: ['/api/v1/agents/agent-1/hardware-health'],
    globalMaxSize: 2 * MB,
    note: 'carved out — 2MB hardware/RAID snapshot ingest (#6856); route and gate agree at 2MB.',
  },
  'agents/oemUpdates.ts': {
    paths: ['/api/v1/agents/agent-1/oem-updates/verification'],
    globalMaxSize: 1 * MB,
    note: 'tighter than the gate — 4 KiB vendor update verification report (#11065).',
  },
  'agents/timeStatus.ts': {
    paths: ['/api/v1/agents/agent-1/time-status'],
    globalMaxSize: 512 * 1024,
    note: 'Time status route and global gate both enforce 512 KiB.',
  },
  'agents/wakeStatus.ts': {
    paths: ['/api/v1/agents/agent-1/wake-status'],
    globalMaxSize: 64 * 1024,
    note: 'Wake status route and global gate both enforce 64 KiB (#10838).',
  },
  'agents/workloads.ts': {
    paths: ['/api/v1/agents/agent-1/workloads'],
    globalMaxSize: 2 * MB,
    note: 'carved out — 2MB workload inventory report (#3834); route and gate agree at 2MB.',
  },
  'agents/logs.ts': {
    paths: ['/api/v1/agents/agent-1/logs'],
    globalMaxSize: 1 * MB,
    note: 'route limit (256KB) is TIGHTER than the global default, so it applies as written.',
  },
  'agents/pamObservations.ts': {
    paths: [
      '/api/v1/agents/agent-1/commands/11111111-1111-4111-8111-111111111111/pam-observations',
    ],
    globalMaxSize: 1 * MB,
    note: 'route limit (32KB) is TIGHTER than the global default, so it applies as written.',
  },
  'helper/requests.ts': {
    paths: ['/api/v1/helper/requests/11111111-1111-4111-8111-111111111111/attachments'],
    globalMaxSize: 10 * MB,
    note: 'Assist accepts a raw screenshot of up to 10 MiB.',
  },
  'wispThreads.ts': {
    paths: ['/api/v1/wisp/thread/11111111-1111-4111-8111-111111111111/attachments'],
    globalMaxSize: 6 * MB,
    note: 'carved out — Wisp thread attachment (5 MiB text + 1 MiB envelope/JSON escaping); route and gate agree at 6MB.',
  },
  'agents/processSample.ts': {
    paths: ['/api/v1/agents/agent-1/process-sample'],
    globalMaxSize: 1 * MB,
    note: 'route limit (256KB) is TIGHTER than the global default, so it applies as written.',
  },
};

// index.ts hosts the global gate itself; bodyLimit.ts is this module. Route
// surfaces live under src/ generally (routes/, but also modules/, extensions/),
// so the scan roots at src/ rather than src/routes to catch registrations
// mounted from outside the routes tree.
// index.ts mounts the global gate; bodyLimitGate.ts IS the gate (it owns the
// only `bodyLimit(` call that is not route-level); bodyLimit.ts is this module.
const SCAN_EXEMPT = new Set([
  'index.ts',
  'middleware/bodyLimit.ts',
  'middleware/bodyLimitGate.ts',
]);

function filesRegisteringBodyLimit(dir: string, root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      found.push(...filesRegisteringBodyLimit(full, root));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      const rel = relative(root, full);
      if (SCAN_EXEMPT.has(rel)) continue;
      // Deliberately loose: `bodyLimit(opts)` and `bodyLimit(make(5 * MB))`
      // must be caught too, not just an inline object literal. Over-inclusion
      // fails loudly and is the correct bias for a drift guard.
      if (/\b(?:bodyLimit|countedBodyLimit)\(/.test(readFileSync(full, 'utf8'))) {
        found.push(rel.startsWith('routes/') ? rel.slice('routes/'.length) : rel);
      }
    }
  }
  return found;
}

describe('route-level bodyLimit registrations vs the global gate', () => {
  const srcDir = join(__dirname, '..');

  it('every file that registers its own bodyLimit is recorded here', () => {
    const actual = filesRegisteringBodyLimit(srcDir, srcDir).sort();
    // Fail loudly if the scan root ever stops resolving — an empty scan would
    // otherwise make this assertion pass vacuously against an empty registry.
    expect(actual.length).toBeGreaterThan(0);
    const recorded = Object.keys(ROUTE_LEVEL_BODY_LIMITS).sort();
    // A new entry means someone added a route-level bodyLimit. Decide whether
    // that path needs a bodyLimitForPath carve-out (it does, if the route limit
    // is larger than 1MB) and record the decision above.
    expect(actual).toEqual(recorded);
  });

  it('the global gate grants each recorded path the limit it claims', () => {
    for (const [file, { paths, globalMaxSize, note }] of Object.entries(ROUTE_LEVEL_BODY_LIMITS)) {
      for (const entry of paths) {
        const path = typeof entry === 'string' ? entry : entry.path;
        const expected = typeof entry === 'string' ? globalMaxSize : entry.maxSize;
        expect(
          { file, path, maxSize: bodyLimitForPath(path).maxSize },
          `${file} (${note})`,
        ).toEqual({ file, path, maxSize: expected });
      }
    }
  });
});

describe('Wisp thread attachment carve-out (W04 6b)', () => {
  it('gives POST /wisp/thread/:id/attachments 5 MiB + 1 MiB of headroom', () => {
    expect(bodyLimitForPath('/api/v1/wisp/thread/11111111-1111-4111-8111-111111111111/attachments')).toEqual({
      rule: 'wisp-thread-attachment',
      maxSize: 6 * MB,
      error: 'Attachment too large (max 5 MiB)',
    });
  });

  it('does NOT widen the sibling thread routes', () => {
    for (const path of [
      '/api/v1/wisp/thread',
      '/api/v1/wisp/thread/11111111-1111-4111-8111-111111111111/focus',
      '/api/v1/wisp/thread/11111111-1111-4111-8111-111111111111/attachments/x',
      '/api/v1/wisp/grants',
    ]) {
      expect(bodyLimitForPath(path).rule, path).toBe('default');
    }
  });
});

describe('ticket attachment upload carve-out (W08 #3902)', () => {
  it('gives POST /tickets/:id/attachments 10 MiB + 64 KiB of headroom', () => {
    const p = bodyLimitForPath('/api/v1/tickets/11111111-2222-4333-8444-555555555555/attachments');
    expect(p).toEqual({
      rule: 'ticket-attachment',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Attachment too large (max 10 MB)',
    });
  });

  it('does NOT widen the sibling comment route', () => {
    expect(bodyLimitForPath('/api/v1/tickets/11111111-2222-4333-8444-555555555555/comments').rule)
      .toBe('default');
  });

  it('does not match the content sub-path', () => {
    expect(
      bodyLimitForPath('/api/v1/tickets/11111111-2222-4333-8444-555555555555/attachments/22222222-2222-4333-8444-555555555555/content').rule,
    ).toBe('default');
  });
});

describe('org document upload carve-out (service deliverables W03)', () => {
  const ORG = '11111111-2222-4333-8444-555555555555';
  const DOC = '22222222-2222-4333-8444-555555555555';
  const expected = {
    rule: 'org-document',
    maxSize: 10 * 1024 * 1024 + 64 * 1024,
    error: 'Document too large (max 10 MB)',
  };

  it('gives the three multipart upload routes 10 MiB + 64 KiB of headroom', () => {
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/documents`)).toEqual(expected);
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/documents/${DOC}/replace`)).toEqual(expected);
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/deliverables/occurrences/${DOC}/evidence/upload`)).toEqual(expected);
  });

  it('does NOT widen the JSON siblings', () => {
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/documents/${DOC}`).rule).toBe('default');
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/documents/${DOC}/content`).rule).toBe('default');
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/deliverables/occurrences/${DOC}/evidence`).rule).toBe('default');
    expect(bodyLimitForPath(`/api/v1/orgs/${ORG}/deliverables/occurrences/${DOC}/deliver`).rule).toBe('default');
  });
});

describe('quote acceptance evidence carve-out (#6633)', () => {
  const Q = '11111111-2222-4333-8444-555555555555';

  it('gives the evidence upload 10 MiB + 64 KiB of headroom', () => {
    expect(bodyLimitForPath(`/api/v1/quotes/${Q}/acceptance/evidence`)).toEqual({
      rule: 'quote-acceptance-evidence',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Evidence file too large (max 10 MB)',
    });
  });

  it('gives record-signed the signed-copy headroom and nothing else under agreement-requests (#8865 W1c)', () => {
    expect(bodyLimitForPath('/api/v1/contracts/agreement-requests/record-signed')).toEqual({
      rule: 'agreement-signed-copy',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Signed copy too large (max 10 MB)',
    });
    expect(bodyLimitForPath('/api/v1/contracts/agreement-requests').rule).toBe('default');
    expect(bodyLimitForPath('/api/v1/contracts/agreement-requests/record-signed/extra').rule).toBe('default');
  });

  it('does NOT widen the quote JSON routes', () => {
    expect(bodyLimitForPath(`/api/v1/quotes/${Q}/accept-on-behalf`).rule).toBe('default');
    expect(bodyLimitForPath(`/api/v1/quotes/${Q}/acceptance`).rule).toBe('default');
  });
});

describe('YARA rule test sample carve-out (#6263 W04-2)', () => {
  const SET = '22222222-2222-4222-8222-222222222222';

  it('gives the test upload 10 MiB + 64 KiB so the route answers its own 413', () => {
    expect(bodyLimitForPath(`/api/v1/security/yara/rule-sets/${SET}/test`)).toEqual({
      rule: 'yara-test-sample',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'File too large (max 10 MB)',
    });
  });

  it('leaves every other /security/yara path at the default', () => {
    for (const p of [
      `/api/v1/security/yara/rule-sets/${SET}`,
      `/api/v1/security/yara/rule-sets/${SET}/rules`,
      `/api/v1/security/yara/rule-sets/${SET}/ioc-import`,
      `/api/v1/security/yara/rule-sets/${SET}/test/extra`,
      '/api/v1/security/yara/rule-sets/not-a-uuid/test',
      '/api/v1/security/yara/rules/33333333-3333-4333-8333-333333333333',
    ]) {
      expect(bodyLimitForPath(p).rule, p).toBe('default');
    }
  });
});

/**
 * Per-route request body-size limits.
 *
 * The global default is intentionally tight (1MB). Routes that legitimately
 * accept larger payloads (binary/dev-push, file-browser uploads, software
 * package installers) are carved out explicitly here so the
 * global gate doesn't reject them with a generic 413 before their own
 * route-level size checks ever run.
 *
 * Kept as a pure function (no Hono/server imports) so it can be unit-tested
 * without booting the API.
 */
/**
 * Stable, closed-set identity for the carve-out branch that matched.
 *
 * #3517: the global gate's 413s were invisible server-side, and the obvious fix
 * (log the path) is exactly what `middleware/requestPathLogger.ts` forbids — the
 * gate runs at `app.use('*')` BEFORE routing, so no bounded matched-route label
 * exists yet. The rule label is bounded by construction, needs no redaction, and
 * is the dimension operators actually want to group on ("which limit is firing,
 * and how often"). Keep it a union type: adding a carve-out below without a
 * label here is a type error, which is the point.
 */
export type BodyLimitRule =
  | 'default'
  | 'dev-push'
  | 'file-upload'
  | 'software-chunk'
  | 'software-package'
  | 'agent-command-result'
  | 'script-bundle'
  | 'software-inventory-bulk'
  | 'software-remediate'
  | 'image-upload'
  | 'avatar'
  | 'contract-template'
  | 'agent-ingest'
  | 'agent-hardware-health'
  | 'agent-time-status'
  | 'agent-wake-status'
  | 'agent-workloads'
  | 'agent-topology-adjacency'
  | 'agent-unifi-telemetry'
  | 'ticket-attachment'
  | 'org-document'
  | 'quote-acceptance-evidence'
  | 'agreement-signed-copy'
  | 'edr-webhook'
  | 'flow-webhook'
  | 'inbound-email'
  | 'yara-test-sample'
  | 'wisp-thread-attachment'
  | 'agent-enroll'
  // Route-level limits TIGHTER than the global default, so `bodyLimitForPath`
  // never returns them — the route's own gate is the one that answers. They
  // share this namespace so all body-limit 413s group on one tag.
  | 'agent-logs'
  | 'agent-process-sample'
  | 'agent-pam-observation'
  // #8839: agentAuthMiddleware's own ceiling while it buffers a wrapped agent
  // route's body before opening the org transaction (agentRequestBody.ts). It
  // sits ABOVE every agent carve-out here, so behind the global gate it only
  // answers if the gate is ever bypassed or reordered.
  | 'agent-wrapped-body';

export interface BodyLimitPolicy {
  rule: BodyLimitRule;
  maxSize: number;
  error: string;
  code?: 'too_large';
  /**
   * For a route that reads its body before it knows the sender: at most `max`
   * requests over `above` bytes (or of unknown length) are read at the same time
   * by one API process, and `maxPerAddress` from one address. Another one gets a
   * 503, which the sender tries again. A body that has not arrived within
   * `readWithinMs` is given up with a 408, so a slow sender cannot keep a place.
   */
  largeAtOnce?: { above: number; max: number; maxPerAddress: number; readWithinMs: number };
}

export const ASSIST_SCREENSHOT_BODY_LIMIT: BodyLimitPolicy = {
  rule: 'ticket-attachment', maxSize: 10 * 1024 * 1024,
  error: 'Attachment too large (max 10 MiB)', code: 'too_large',
};

export function bodyLimitForPath(path: string): BodyLimitPolicy {
  // EDR vendor push webhook (W03 PR-B): unauthenticated ingress whose body is
  // only a hint (opaque ids), so it is capped BELOW the default. GravityZone
  // batches events; 256 KB is ample and bounds pre-auth work.
  if (/^\/api\/v1\/webhooks\/edr\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path)) {
    return { rule: 'edr-webhook', maxSize: 256 * 1024, error: 'Request body too large' };
  }
  // Flow webhook ingress (Tool Catalog W05): public, HMAC/token authenticated in
  // the handler, so the cap must hold before the body is read. 262,144 B is
  // FLOW_RUN_LIMITS.webhookMaxBodyBytes (packages/shared); kept literal because
  // this module is deliberately free of imports.
  if (/^\/api\/v1\/webhooks\/flows\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path)) {
    return { rule: 'flow-webhook', maxSize: 262_144, error: 'Request body too large' };
  }
  // Incoming ticket mail (Mailgun route, #15400). The attachments come with the
  // message, so 1 MiB refused every mail with a photo or a PDF. Mailgun takes in
  // at most 25 MB; the text fields come up to three times on top (plain, HTML,
  // stripped). The signature is inside the body, so it is read before the sender
  // is known: only a few large ones at a time. Mailgun repeats a 503 for hours.
  if (path === '/api/v1/webhooks/tickets/email-inbound') {
    return {
      rule: 'inbound-email', maxSize: 32 * 1024 * 1024, error: 'Message too large (max 32 MB)',
      largeAtOnce: { above: 1024 * 1024, max: 4, maxPerAddress: 2, readWithinMs: 60_000 },
    };
  }
  // Agent enrollment: answered before any credential is checked, so the body
  // is capped at what an honest enrollment can be. With every string of
  // enrollSchema at its bound and 100 network interfaces the body is about
  // 119 KiB (pinned by routes/agents/enrollBodyLimit.test.ts); a real one is
  // ~2 KiB.
  if (path === '/api/v1/agents/enroll') {
    return { rule: 'agent-enroll', maxSize: 128 * 1024, error: 'Request body too large' };
  }
  // Dev-push uploads agent binaries (~20MB); skip the default 1MB limit.
  if (path.startsWith('/api/v1/dev/push')) {
    return { rule: 'dev-push', maxSize: 150 * 1024 * 1024, error: 'Binary too large (max 150MB)' };
  }
  // File browser uploads send base64-encoded content in JSON body (~33%
  // overhead). The agent caps file_write at 4MB decoded (~5.6MB base64, see
  // fileUploadBodySchema); 8MB covers that plus JSON envelope/escaping.
  if (path.match(/^\/api\/v1\/system-tools\/devices\/[^/]+\/files\/upload$/)) {
    return { rule: 'file-upload', maxSize: 8 * 1024 * 1024, error: 'File too large (max 4MB)' };
  }
  // Chunked software package uploads (#2951): each chunk is a raw
  // application/octet-stream body of at most 8MB (client UPLOAD_CHUNK_SIZE,
  // server-validated chunk_size cap). 9MB headroom lets the route's own
  // per-chunk limit answer with its specific message instead of this one.
  if (path.match(/^\/api\/v1\/software\/catalog\/[^/]+\/versions\/uploads\/[^/]+\/chunks$/)) {
    return { rule: 'software-chunk', maxSize: 9 * 1024 * 1024, error: 'Chunk too large (max 8MB)' };
  }
  // Software package (installer) uploads are multipart and capped at 500MB by the
  // route's own MAX_UPLOAD_SIZE check; give the body limit headroom over that so the
  // route returns its specific "File too large" message instead of this generic one.
  if (path.match(/^\/api\/v1\/software\/catalog\/[^/]+\/versions\/upload$/)) {
    return {
      rule: 'software-package',
      maxSize: 512 * 1024 * 1024,
      error: 'Package too large (max 500MB)',
    };
  }
  // Raw Assist screenshots share the 10 MiB ticket attachment cap.
  if (/^\/api\/v1\/helper\/requests\/[^/]+\/attachments$/.test(path)) {
    return ASSIST_SCREENSHOT_BODY_LIMIT;
  }
  // Ticket comment attachments (W08 #3902): one multipart file per request,
  // capped at 10 MiB by TICKET_ATTACHMENT_LIMITS.maxBytes and by the
  // ticket_attachments_size_chk CHECK. Without this carve-out every upload
  // 413s at the global 1 MB gate before the route's own check ever runs
  // (#3482 class). The 64 KiB headroom covers the multipart envelope so the
  // route's specific ATTACHMENT_TOO_LARGE message wins.
  if (path.match(/^\/api\/v1\/tickets\/[^/]+\/attachments$/)) {
    return {
      rule: 'ticket-attachment',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Attachment too large (max 10 MB)',
    };
  }
  // Org document library uploads (service deliverables W03): one multipart
  // file per request, capped at 10 MiB (TICKET_ATTACHMENT_LIMITS.maxBytes) by
  // orgDocumentService. Upload, replace, and the occurrence evidence upload
  // (which files an org document). Same #3482-class reason and slack as the
  // ticket-attachment carve-out above. The JSON siblings stay at the default.
  if (
    path.match(/^\/api\/v1\/orgs\/[^/]+\/documents$/) ||
    path.match(/^\/api\/v1\/orgs\/[^/]+\/documents\/[^/]+\/replace$/) ||
    path.match(/^\/api\/v1\/orgs\/[^/]+\/deliverables\/occurrences\/[^/]+\/evidence\/upload$/)
  ) {
    return {
      rule: 'org-document',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Document too large (max 10 MB)',
    };
  }
  // Agent command results submitted via the heartbeat/REST fallback leg (used
  // when the WS path is unavailable). commandResultSchema already caps stdout
  // and stderr at 5MB each; without this carve-out a large-but-valid result
  // (e.g. a ~2.8MB capture_pprof profile payload, or big script output) is
  // 413-rejected before the schema runs, the row never completes, and the
  // caller sees a misleading generic timeout (#2401). 12MB covers both capped
  // fields plus JSON escaping/envelope. Agent-authenticated route.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/commands\/[^/]+\/result$/)) {
    return {
      rule: 'agent-command-result',
      maxSize: 12 * 1024 * 1024,
      error: 'Command result too large (max 12MB)',
    };
  }
  // Script bundle import/preview (#3245): a bundle carries whole script
  // libraries (up to 200 scripts x 256KB content, both capped by the bundle
  // schema). 20MB is the effective total-bundle cap; the schema's per-field
  // caps answer with specific messages below it.
  if (path === '/api/v1/scripts/bundle/import' || path === '/api/v1/scripts/bundle/preview') {
    return { rule: 'script-bundle', maxSize: 20 * 1024 * 1024, error: 'Bundle too large (max 20MB)' };
  }
  // Software Inventory bulk (#7947, OD-4): up to 1,000 titles per request,
  // and as many unticked keys in the "all matching" resolution. At the
  // schema's longest name (500 UTF-16 units) and vendor (200), a body is about
  // 1.4 MB in 4-byte characters, 2.1 MB in 3-byte ones and 4.2 MB when every
  // character is written as a JSON \u escape (6 bytes per unit); 4.5 MiB
  // covers that with the envelope. The schema's own cap answers above it.
  if (path === '/api/v1/software-inventory/bulk' || path === '/api/v1/software-inventory/query/targets') {
    return { rule: 'software-inventory-bulk', maxSize: 4.5 * 1024 * 1024, error: 'Request body too large' };
  }
  // Software policy Remediate (#15436): the confirmed titles of up to 500
  // devices, 20,000 in all. The preview offers at most 4 MiB of them
  // (MAX_REMEDIATION_TARGETS_BYTES), so what it offers can be sent back beside
  // the device ids.
  if (/^\/api\/v1\/software-policies\/[^/]+\/remediate$/.test(path)) {
    return { rule: 'software-remediate', maxSize: 4.5 * 1024 * 1024, error: 'Request body too large' };
  }
  // Multipart image/document uploads that the UI advertises at 5 MB (10 MB for
  // contract templates). Each of these routes already registers its OWN
  // `bodyLimit` sized to its cap + 64KB multipart slack, but a route-level
  // limit can only ever make a path TIGHTER, never looser: this global gate
  // runs at `app.use('*')` before any route is mounted, so without a carve-out
  // here every one of them 413s at 1MB with the generic message (#3482 for
  // quote images; same shape as #1377). Sizes below MUST stay >= the route's
  // own limit — where the two are equal this gate answers first, so the message
  // here is the one callers see and should read the same as the route's. The
  // 64KB slack covers multipart part headers and boundaries on top of the raw
  // file bytes.
  if (
    path.match(/^\/api\/v1\/quotes\/[^/]+\/images$/) ||
    path.match(/^\/api\/v1\/catalog\/[^/]+\/image$/)
  ) {
    return {
      rule: 'image-upload',
      maxSize: 5 * 1024 * 1024 + 64 * 1024,
      error: 'Image too large (max 5 MB)',
    };
  }
  // Evidence file on an accept-on-behalf acceptance (#6633): one multipart PDF/
  // PNG/JPEG, capped at 10 MiB by the route and quoteAcceptanceEvidence.ts.
  // Same #3482-class reason and 64 KiB slack as the carve-outs above; the GET
  // sibling and the JSON accept route stay at the default.
  if (path.match(/^\/api\/v1\/quotes\/[^/]+\/acceptance\/evidence$/)) {
    return {
      rule: 'quote-acceptance-evidence',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Evidence file too large (max 10 MB)',
    };
  }
  // Record signed agreement (#8865 W1c): one multipart form with an optional
  // externally signed copy (PDF/PNG/JPEG), capped at 10 MiB by the route and
  // agreementRequestService. Same 64 KiB slack as the evidence carve-out.
  if (path.match(/^\/api\/v1\/contracts\/agreement-requests\/record-signed$/)) {
    return {
      rule: 'agreement-signed-copy',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'Signed copy too large (max 10 MB)',
    };
  }
  // YARA rule test upload (#6263 W04-2): one raw octet-stream sample, capped
  // at 10 MiB (YARA_TEST_SAMPLE_MAX_BYTES) by the route's own exact check,
  // which answers YARA_TEST_TOO_LARGE inside this 64 KiB slack. Every other
  // /security/yara path stays at the default.
  if (/^\/api\/v1\/security\/yara\/rule-sets\/[0-9a-f-]{36}\/test$/i.test(path)) {
    return { rule: 'yara-test-sample', maxSize: 10 * 1024 * 1024 + 64 * 1024, error: 'File too large (max 10 MB)' };
  }
  // Wisp thread attachment (W04 6b): one multipart text file OR a JSON
  // `{ text, label }` paste, capped at 5 MiB of decoded text by the route
  // (THREAD_ATTACHMENT_MAX_BYTES, 413 too_large). 1 MiB of headroom covers the
  // multipart envelope and the JSON escaping of pasted text; the route
  // registers the same ceiling (WISP_THREAD_ATTACHMENT_BODY_LIMIT). The JSON
  // siblings under /wisp/thread stay at the default.
  if (/^\/api\/v1\/wisp\/thread\/[^/]+\/attachments$/.test(path)) {
    return { rule: 'wisp-thread-attachment', maxSize: 6 * 1024 * 1024, error: 'Attachment too large (max 5 MiB)' };
  }
  if (path === '/api/v1/users/me/avatar') {
    return {
      rule: 'avatar',
      maxSize: 5 * 1024 * 1024 + 64 * 1024,
      error: 'Avatar file too large (max 5 MB)',
    };
  }
  if (path.match(/^\/api\/v1\/contracts\/contract-templates\/[^/]+\/versions\/upload$/)) {
    return {
      rule: 'contract-template',
      maxSize: 10 * 1024 * 1024 + 64 * 1024,
      error: 'File exceeds the 10MB upload limit',
    };
  }
  // Agent inventory/heartbeat ingest (#3516). Every one of these routes already
  // registers its OWN `bodyLimit({ maxSize: 5MB })` — hardware/software/disks/
  // network (routes/agents/inventory.ts), heartbeat (heartbeat.ts) and
  // connections (connections.ts) — but a route-level limit can only make a path
  // TIGHTER, never looser: this gate runs at `app.use('*')` before any route is
  // mounted, so without a carve-out here they all 413 at the 1MB default. That
  // fired silently in the field: a Linux host with 2,500-4,000 dpkg/rpm packages
  // (schema cap: 10,000 items, ~4.5MB) exceeds 1MB, the agent's 413 is not
  // retryable and its error is discarded, and software inventory goes
  // permanently stale with no server- or agent-side signal.
  //
  // 5MB matches what every one of these routes already declared, so the intent
  // is on record, not a new capacity decision — it sizes the byte gate so the
  // schema's 10,000-item cap is the limit that actually binds. Explicit
  // final-segment allowlist (not a broad `agents/:id/.*`) so it does NOT match
  // `/monitoring-results` (deliberately 1MB in heartbeat.ts) or the already
  // carved-out `/commands/:id/result` above.
  // Hardware/RAID snapshot ingest (#6856): bounded at 2 MiB by the route's own
  // schema caps (max 2000 components, max 32 sources). Matched before the
  // broader agent-ingest branch below so it gets its own distinct rule label
  // and its own (smaller) size, not the 5MB agent-ingest allowance.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/hardware-health$/)) {
    return {
      rule: 'agent-hardware-health',
      maxSize: 2 * 1024 * 1024,
      error: 'Request body too large',
    };
  }
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/time-status$/)) {
    return {
      rule: 'agent-time-status',
      maxSize: 512 * 1024,
      error: 'Request body too large',
    };
  }
  // Wake-on-LAN readiness snapshot (#10838): 64 KiB.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/wake-status$/)) {
    return {
      rule: 'agent-wake-status',
      maxSize: 64 * 1024,
      error: 'Request body too large',
    };
  }
  // Workload inventory report (#3834): capped at 2 MiB. The schema caps (max
  // 1000 workloads per runtime, max 5 runtimes, per-field widths) do NOT fit
  // inside this at their maximums (~14 MB worst case); a typical item is
  // ~750 B. The agent must keep its report under this byte budget itself
  // (truncate and send `complete: false`) rather than rely on the schema caps,
  // or the whole report — detection included — is refused with 413.
  // Matched before the broader agent-ingest branch so it keeps its own label.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/workloads$/)) {
    return {
      rule: 'agent-workloads',
      maxSize: 2 * 1024 * 1024,
      error: 'Request body too large',
    };
  }
  // Discovery adjacency (M2 #5998 D14): one per-target AdjacencyV2 report of at
  // most 4 MiB (ADJACENCY_V2_MAX_BYTES, which the route's schema re-checks) plus
  // the `{parentJobId, report}` envelope. The agent bounds the report before
  // posting, so this is a transport ceiling, not a normal operating size.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/topology\/adjacency$/)) {
    return { rule: 'agent-topology-adjacency', maxSize: 4 * 1024 * 1024 + 64 * 1024, error: 'Adjacency report too large (max 4 MiB)' };
  }
  // UniFi telemetry (M2 #5998 Task 5): the legacy poll body plus the optional
  // typed `topologyV1` companion, which the shared wire guard bounds at 8 MiB
  // (UNIFI_TOPOLOGY_V1_MAX_BYTES; the Go collector drops a larger companion
  // before posting). The legacy half keeps its historical 1 MiB default, so
  // the gate is the sum. Without this every companion-bearing poll above 1 MiB
  // 413s here and the LEGACY telemetry of that poll is lost with it.
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/unifi-telemetry$/)) {
    return { rule: 'agent-unifi-telemetry', maxSize: 9 * 1024 * 1024, error: 'UniFi telemetry too large (max 8 MiB topology + 1 MiB telemetry)' };
  }
  if (path.match(/^\/api\/v1\/agents\/[^/]+\/(hardware|software|disks|network|connections|changes|heartbeat)$/)) {
    return { rule: 'agent-ingest', maxSize: 5 * 1024 * 1024, error: 'Request body too large' };
  }
  return { rule: 'default', maxSize: 1024 * 1024, error: 'Request body too large' };
}

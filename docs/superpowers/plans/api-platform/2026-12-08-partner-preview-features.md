---
tracking_issue: LanternOps/breeze#13604
---

# Preview Features per Partner Implementation Plan (phase 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A platform administrator switches a preview feature on for one partner from a screen, with no restart, for the four phase-1 keys `asset_circuits`, `device_compare`, `session_recording` and `remote_multi_monitor`.

**Architecture:**
- **Data.** A partner-axis table `partner_feature_previews` (a row means "on"), readable by its partner, writable only in system scope.
- **Resolver.** `previewKeysForPartner(partnerId | null)` returns `BREEZE_PREVIEW_FEATURES` ∪ that partner's granted keys that are still hidden and listed in `PARTNER_PREVIEWABLE_FEATURE_KEYS`. It caches per partner for 60 s and is cleared on every API process through the cluster cache bus.
- **Checks.** `requireFeature(key)` resolves the caller's partner: from the auth context inside shared routers, and from a quiet token read on the `/circuits` router. The viewer connect exchange sends the effective list for the device's partner. The web features store holds the union, tied to the signed-in identity. The compare page reads a cookie hint.
- **Admin.** `/admin/preview-features` (platform administrators, MFA, written reason, audit).

**Tech Stack:** Hono/TypeScript API, PostgreSQL with hand-written migrations and forced RLS, Drizzle (queries only), Redis cluster cache bus, Vitest; Astro + React web with zustand; shared registry in `packages/shared`.

**Spec:** `docs/superpowers/specs/api-platform/2026-12-08-partner-preview-features-design.md` (approved 2026-12-08). Every § below points into it. Code references are `path:line` on main at `919ffc3c97`. Re-check each one at wave start.

## Global Constraints

- **Rigor:** high for W1–W4. They touch auth, RLS, a migration and identity-bound client state. Write the red test first. Run one independent review round per wave. W5 is low.
- **Phase 1 keys (exact):** `asset_circuits` (W2), `device_compare`, `session_recording`, `remote_multi_monitor` (W4). `hp_warranty_collection` is not eligible in this design.
- **The list grows only with its checks.** `PARTNER_PREVIEWABLE_FEATURE_KEYS` ships empty in W1. A key is added only in the PR that makes every check for it tenant-aware. `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` (Task 7) enforces this.
- **Effective set (D3):** server-wide keys ∪ granted keys that are hidden and partner-previewable, in registry order. `GET /config` stays env-only and unauthenticated (D6).
- **Tenant source (D5, settled below):** `auth.partnerId` for `partner` and `organization` scope. System scope and a null partner give the server-wide set only. For a device (viewer exchange) or an organization, use the owning partner. Any lookup failure gives the server-wide set only.
- **Who writes:** platform administrators only, behind `platformAdminMiddleware` + `requireMfa()`. Writes run in system context outside the request context. Reason: 10–500 characters, trimmed.
- **Copy (English, exact):**
  - Page title `Preview features`.
  - Page description `Switch an unfinished feature on for one partner. Previews are unsupported.`
  - Dialog line `Unsupported preview: it may not work and may change`.
  - Switch-off dialog `The feature disappears for this partner. Its data is kept, and work already running finishes.`
  - Column heads `Feature`, `Everyone`, `This partner`, `Switched on`.
  - Cell text `On (server)`, `Off`, `On for all`, `Not yet`.
  - Section `Where previews are on`.
- **Words:** in code, copy and docs, a feature here is "preview" or "not finished". Glossary nouns from `docs/agents/ui-coherence.md` §2: Partner, Organization, Device.
- **Locales:** `en, de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR, tr-TR`. A new `en` key lands in all eight in the same wave (`apps/web/src/locales/README.md`).
- **Migration:** `apps/api/migrations/2027-02-11-150000-partner-feature-previews.sql`. It sorts after the newest committed file, `2027-02-11-140000-backup-sla-config-last-evaluated-at.sql`. Re-check against `origin/main` before every push (`scripts/check-migration-naming.sh --staged`). Idempotent, no `BEGIN`/`COMMIT`. It writes no rows, so it elects no scope. RLS and policies go in the same file.
- **Registration:** `PARTNER_TENANT_TABLES` only. There is no `org_id`, so the org cascade, merge and export lists do not apply. Partner purge reaches the table through `cascadeDeletePartner`'s `information_schema` sweep, as it does `partner_entitlements` (`apps/api/migrations/2027-01-04-100000-partner-entitlements.sql:1-3`).
- **Catch placement:** every resolver read runs in its own `runOutsideDbContext(() => withSystemDbAccessContext(...))`, with the catch outside it. Never catch inside a held request transaction (`docs/agents/tenancy-rls.md`, "A catch around a query needs withDbTransaction").
- **Commands:**
  - Shared: `cd packages/shared && npx vitest run <file>`.
  - API unit: `cd apps/api && npx vitest run <file>`.
  - Web: `cd apps/web && npx vitest run <file>`.
  - API integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <file>`, then `pnpm test-stack down`.
  - RLS coverage: `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`, with the test stack up.
  - Migrations: `cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`, then `pnpm db:check-drift` against the test stack.
  - Typecheck: `pnpm exec tsc --build apps/api/tsconfig.tests.json` (set `NODE_OPTIONS=--max-old-space-size=12288` locally), `pnpm --filter @breeze/shared typecheck`, `cd apps/web && pnpm exec astro check`.
  - Never put `--` before `--run`. Vitest path filters are substring matches, so read the reported file count.
- **CI:** the RLS suite and integration suites fail only under **Integration Tests**. A stacked PR runs no CI. Every wave branches from `main` and targets `main`.

## Review Focus

1. **One browser tab, two partners.** A user of partner A signs out and a user of partner B signs in without a reload. Expected: none of A's previews appear for B, even while B's read is in flight, and the compare-page hint is cleared. Pinned by Task 11, `sign out then sign in as another partner in the same document drops the first partner's previews before the second read answers`, and Task 17, `a reset clears the hint cookie`.
2. **A signed-out or bad-token caller on `/circuits` while some partner has the grant.** Expected: the same 404 body and the same response headers as a path no router owns. No audit row, no rate-limit header, no database read. Pinned by Task 9, `never touches the rate budget, the audit writer or the database, and sets no response header`, and Task 10, `granted to a partner: no credentials and a token that fails verification answer like a path no router owns`.
3. **A grant switched off while another API process has it cached.** Expected: the other process drops it on the bus message. With Redis down, it drops it within 60 s. Pinned by Task 3, `a cluster invalidation from another process drops the local entry without re-publishing` and `after 60 s it reads again`.
4. **A stored row whose key is no longer hidden or no longer previewable** (the feature graduated, or the key left the list). Expected: the row is ignored on every read, a PUT is refused with 400, and DELETE still removes it. Pinned by Task 3, `a stored row whose key left the registry or the previewable list is ignored`, and Task 4, `PUT refuses a beta, GA or unknown key` and `DELETE removes a row whose key is no longer previewable`.
5. **A platform administrator whose own session is partner A grants partner B.** Expected: only B's row changes, and the audit row carries partner B. Pinned by Task 4, `PUT for partner B by an administrator whose session is partner A writes and audits partner B only`, and Task 2, `enable for partner B from inside a partner-A request context changes only partner B`.

---

## Settled by reading code (spec §9)

| # | Question | Decision | Evidence |
|---|---|---|---|
| 1 | Does an organization-scope session carry its partner id? | **Yes. Use `auth.partnerId` for `partner` and `organization` scope.** Do not look up the organization's partner per request. A null value gives the server-wide set only. The comment at `middleware/entitlement.ts:20-25` describes how things were before #12246. W1 does not edit it; that file is out of scope. | Organization sign-in sets the partner from the organization: `apps/api/src/routes/auth/helpers.ts:1816-1832`. The sole session issuer pins every organization session to the organization's owning partner: `apps/api/src/services/userSession.ts:80-99,101-123,167`. The middleware copies the signed claim into `auth.partnerId`: `apps/api/src/middleware/auth.ts:903-924` (line 914), comment at `auth.ts:930-936`. Organization scope gets no partner-axis RLS authority: `auth.ts:555-565`. Access tokens last 15 minutes: `apps/api/src/services/jwt.ts:7`. A pre-#12246 token heals at refresh: `userSession.ts:101-107`. |
| 2 | Side effects of authenticating inside a feature-only router's check | **`authMiddleware` is never called before the decision.** A new `quietPreviewPartnerId(c)` does four things only: it reads the Bearer header, calls `verifyToken`, requires `type === 'access'` and `partner`/`organization` scope, and runs the read-only revocation check. Then it returns `payload.partnerId` or null. Missing credentials, bad credentials and an ungranted partner all return `notFoundResponse(c)`. Only a granted partner continues to `authMiddleware`, which then answers as usual. | On its way, `authMiddleware` charges the per-user Redis budget and sets `X-RateLimit-*` headers (`auth.ts:686`, `middleware/rateLimitBudget.ts:122-125,158-175`). It writes the `auth.mfa.enrollment.required` audit row and answers 428 (`auth.ts:800-829`). Its IP check writes `ip_allowlist.*` audit rows (`auth.ts:983-988`, `services/ipAllowlist.ts:183-206`). It also reads the database (`auth.ts:691-708`). `verifyToken` only logs at debug level (`services/jwt.ts:317-355`). `isUserTokenRevoked` reads Redis and counts as revoked when Redis is down (`services/tokenRevocation.ts:68-93`). |
| 3 | Does a system-scope token ever have a partner id? | **No, as issued today. The resolver ignores it either way:** system scope resolves to the server-wide set unless a handler supplies a device or organization. | Scope `system` is chosen only when there is no partner or organization membership, so `partnerId` stays null (`routes/auth/helpers.ts:1757-1762,1844-1852`). Organization binding is the only rewrite at issuance (`services/userSession.ts:110-123`). |
| 4 | Can an existing admin route serve the partner picker? | **No. Add `GET /admin/partners?search=`** (Task 5). | `GET /orgs/partners` requires system scope (`routes/orgs.ts:661`), so an administrator whose session is partner-scoped (spec §7) cannot use it. `/admin/trust/queue` lists the trust queue (`routes/admin/trust.ts:177`). `/admin/monitor-conversion/partners` lists the conversion backlog (`routes/admin/monitorConversion.ts:51`). The entitlement routes take a known id (`routes/admin/entitlements.ts:113-118`). |
| 5 | Cache pattern and the process-local cache contract | **Copy `services/entitlements.ts`:** a per-partner `Map` with `fetchedAt`, a 60 s TTL, a generation counter that drops a read started before an invalidate, `registerClusterCache` under a name declared in the file, `invalidate…` publishing on the bus, and `runAfterDbContextCommit` after writes. **Difference, from D7:** a failed read returns "no grants" and is not stored. Nothing is served stale. Classify the new `cache` as `{ kind: 'cluster', name: 'partner-feature-previews' }`. | `services/entitlements.ts:12-21,70-72,210-239,273-315,385-390`. The contract requires every module-level cache to be classified, and every `cluster` name to be registered at import by its own file (`__tests__/processLocalCaches.contract.test.ts:9-36,71,247-277`). |
| 6 | What the viewer does with `previewFeatures` | **No viewer change.** The exchange sends `previewKeysForDevice(session.deviceId)` in place of `previewedFeatureKeys()`. | The exchange already knows the device and resolves its partner (`routes/desktopWs.ts:1806-1821`). It answers at `desktopWs.ts:1847-1855`. The viewer keeps any string list (`apps/viewer/src/lib/api.ts:67-81`) and turns on the display picker when the list contains `remote_multi_monitor` (`apps/viewer/src/components/DesktopViewer.tsx:1349`). |
| 7 | How `session_recording` and `device_compare` are checked in the web, and where the store can reset | **Store checks:** `SessionHistoryPage.tsx:20-39` (`FeatureGate`), `DeviceCompare.tsx:665-672` (`FeatureGate mode="page"`), `DeviceList.tsx:998-999` (`useFeatureAvailable`), `AssetCircuitCard.tsx:113`. All read `useFeaturesStore().previewFeatures` (`lib/featureMaturity.ts:42-61`). **Server check:** `pages/devices/compare.astro:8` calls `isFeatureVisibleOnServer` (`lib/featureMaturity.server.ts:14-16`, env only). **Store today:** it loads `/config` once per document and never resets (`stores/featuresStore.ts:59-70,167-171`). **Reset points:** `logout()` at `stores/auth.ts:254-292` (sign-out and partner switch, which already reset the entitlements and currency caches there), `login()` at `auth.ts:225-247`, and `setUser` when the user id changes at `auth.ts:206-212`. Partner previews follow the import-free cache module pattern of `lib/entitlementsCache.ts`, which `auth.ts` resets directly. | as listed |
| 8 | Contract tests the waves must update or satisfy | Listed per task below. API: `featureMaturityRoutes.contract.test.ts` (W2), `processLocalCaches.contract.test.ts` and `partner-wide-write-coverage.test.ts` (W1), `aiToolFeatureMaturity.contract.test.ts` and `workerRegistry.featureMaturity.contract.test.ts` (must stay green; phase-1 keys own no tools or workers), `routerAuthGate.contract.test.ts` (stays green: it previews every key server-wide), `rls-coverage.integration.test.ts` (W1), the new `partnerPreviewableKeys.contract.test.ts` (W1, W2, W4). Web: `featureMaturity.contract.test.ts` (W4 page rule), `no-silent-mutations.test.ts`, `Sidebar.nav.test.tsx`, `localeParity`, `translationCoverage` and `titleKeyUsage` (W3). | `featureMaturityRoutes.contract.test.ts:26-52,269-288,562-590`. Web page rule: `lib/__tests__/featureMaturity.contract.test.ts:331-375,513-545,584-595`. `rls-coverage.integration.test.ts:308-310`. `partner-wide-write-coverage.test.ts:481-484`. `Sidebar.nav.test.tsx:140-149`. |

---

## File ownership

| Wave | Owns |
|---|---|
| W1 | `packages/shared/src/featureMaturity.ts`, `packages/shared/src/featurePreviews.ts`, `packages/shared/src/index.ts`; the migration; `apps/api/src/db/schema/partnerFeaturePreviews.ts`, `db/schema/index.ts`; `apps/api/src/services/partnerFeaturePreviews.ts`; `apps/api/src/routes/admin/{previewFeatures,partners,index}.ts`; `apps/api/src/routes/config.ts`; tests beside each; `__tests__/{processLocalCaches.contract,partner-wide-write-coverage,partnerPreviewableKeys.contract}.test.ts`; `__tests__/integration/{rls-coverage,partnerFeaturePreviewsRls}.integration.test.ts` |
| W2 | `apps/api/src/middleware/requireFeature.ts`, `apps/api/src/middleware/quietPreviewIdentity.ts`, `apps/api/src/routes/circuits.ts` (comment at 61-64 only), `__tests__/featureMaturityRoutes.contract.test.ts`, `__tests__/partnerPreviewableKeys.contract.test.ts`, `packages/shared/src/featureMaturity.ts` (list entry) |
| W3 | `apps/web/**` only: `lib/partnerPreviewsCache.ts`, `stores/featuresStore.ts`, `stores/auth.ts` (three reset calls), `lib/featureMaturity.ts`, `components/shared/Switch.tsx`, `components/pam/ui.tsx` (re-export), `components/billing/shared/OrgCombobox.tsx`, `pages/admin/preview-features.astro`, `components/admin/PreviewFeaturesAdmin.tsx`, `components/admin/PreviewFeatureDialogs.tsx`, `components/layout/Sidebar.tsx`, `components/settings/PlanAndFeaturesPage.tsx`, locale files, tests beside each |
| W4 | `apps/api/src/routes/desktopWs.ts` (exchange only) + `desktopWs_utils_http.test.ts`; `apps/web/src/lib/featureMaturity.server.ts`, `apps/web/src/lib/previewHintCookie.ts`, `apps/web/src/stores/featuresStore.ts` (hint write), `apps/web/src/pages/devices/compare.astro`, `apps/web/src/lib/__tests__/featureMaturity.contract.test.ts`, `SessionHistoryPage.test.tsx`, `DeviceList` and `DeviceCompare` tests; `packages/shared/src/featureMaturity.ts` (three list entries); `__tests__/partnerPreviewableKeys.contract.test.ts` |
| W5 | `apps/docs/src/content/docs/deploy/beta-and-preview-features.mdx`, `docs/release-notes/next-release-draft.md` |

W2 and W3 both branch from `main` after W1 merges. They share no file.

---

## Wave W1: Data, resolver, admin API

### Task 1: Shared previewable list, labels and DTO types

**Files:**
- Modify: `packages/shared/src/featureMaturity.ts`, `packages/shared/src/featureMaturity.test.ts`, `packages/shared/src/index.ts`
- Create: `packages/shared/src/featurePreviews.ts`, `packages/shared/src/featurePreviews.test.ts`

**Interfaces:**
- Produces, in `featureMaturity.ts`:
  ```ts
  export const PARTNER_PREVIEWABLE_FEATURE_KEYS: readonly HiddenFeatureKey[]; // Object.freeze([]) in W1
  export function isPartnerPreviewable(value: unknown): value is HiddenFeatureKey;
  /** Server-wide keys ∪ granted keys that are hidden and in `previewable`, deduped, registry order. */
  export function effectivePreviewKeys(
    serverWide: readonly HiddenFeatureKey[],
    granted: Iterable<string>,
    previewable?: readonly HiddenFeatureKey[], // default PARTNER_PREVIEWABLE_FEATURE_KEYS
  ): HiddenFeatureKey[];
  ```
- Produces, in `featurePreviews.ts` (exported from the root barrel; browser-safe, no Node imports):
  ```ts
  export const PREVIEW_REASON_MIN_LENGTH = 10;
  export const PREVIEW_REASON_MAX_LENGTH = 500;
  export const HIDDEN_FEATURE_LABELS: Readonly<Record<HiddenFeatureKey, { name: string; description: string }>>;
  export interface AdminPreviewFeatureRow {
    key: HiddenFeatureKey; name: string; description: string;
    partnerPreviewable: boolean; serverWide: boolean;
    partners: { id: string; name: string }[];
  }
  export interface AdminPartnerPreviewRow {
    key: HiddenFeatureKey; partnerPreviewable: boolean; serverWide: boolean; enabled: boolean;
    enabledAt: string | null; reason: string | null;
    enabledBy: { id: string; name: string | null; email: string | null } | null;
  }
  export interface SessionPreviewFeatures {
    previewFeatures: HiddenFeatureKey[];
    partnerPreviews: { key: HiddenFeatureKey; enabledAt: string }[];
  }
  ```
- English labels for the phase-1 keys (exact). Take the other hidden keys' names from their existing nav label or docs page title.
  - `asset_circuits`: `Asset circuits` / `WAN circuits on devices and network assets, with provider and served sites.`
  - `device_compare`: `Device comparison` / `Compare the hardware and software of selected devices side by side.`
  - `session_recording`: `Session recording link` / `A link to a remote session's recording in session history.`
  - `remote_multi_monitor`: `Display picker (viewer)` / `Choose which display to view in the remote desktop viewer.`

- [ ] **Red:**
  - In `featureMaturity.test.ts`:
    - `PARTNER_PREVIEWABLE_FEATURE_KEYS is a duplicate-free subset of HIDDEN_FEATURE_KEYS in registry order`.
    - `isPartnerPreviewable is false for beta, GA, unknown and prototype names` (`'linux_agent'`, `'devices'`, `'toString'`).
    - `effectivePreviewKeys(['c2c_backup'], ['asset_circuits','linux_agent','nope'], ['asset_circuits'])` → `['c2c_backup','asset_circuits']` in registry order. The same call with `previewable` `[]` → `['c2c_backup']`.
  - In `featurePreviews.test.ts`: `HIDDEN_FEATURE_LABELS has a non-empty name and description for every hidden key and no other key`.
- [ ] **Run:** `cd packages/shared && npx vitest run src/featureMaturity.test.ts src/featurePreviews.test.ts` → FAIL.
- [ ] **Green:** implement the declarations above. Then run `pnpm --filter @breeze/shared typecheck`.
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(shared): partner-previewable key list and preview labels`.

### Task 2: Table, migration, schema and RLS

**Files:**
- Create: `apps/api/migrations/2027-02-11-140000-partner-feature-previews.sql`, `apps/api/src/db/schema/partnerFeaturePreviews.ts`, `apps/api/src/__tests__/integration/partnerFeaturePreviewsRls.integration.test.ts`
- Modify: `apps/api/src/db/schema/index.ts` (export), `apps/api/src/__tests__/integration/rls-coverage.integration.test.ts` (`PARTNER_TENANT_TABLES`, after `partner_entitlements` at line 310, with a one-line comment saying shape 3 and that this is its only registration)

**Interfaces:**
- Produces: the Drizzle table `partnerFeaturePreviews` with columns `partnerId`, `featureKey`, `reason`, `enabledBy`, `enabledAt`, and `type PartnerFeaturePreviewRow`.
- Migration, using the template `2027-01-04-100000-partner-entitlements.sql:21-59`:
  - The table from spec §4.1, with `PRIMARY KEY (partner_id, feature_key)`.
  - `CONSTRAINT partner_feature_previews_key_len_chk CHECK (char_length(feature_key) BETWEEN 1 AND 64)`.
  - `CONSTRAINT partner_feature_previews_reason_len_chk CHECK (char_length(reason) BETWEEN 10 AND 500)`.
  - `ENABLE` and `FORCE ROW LEVEL SECURITY`.
  - Policy `partner_feature_previews_partner_read`: `FOR SELECT TO breeze_app USING (breeze_current_scope() = 'system' OR breeze_has_partner_access(partner_id))`.
  - Policy `partner_feature_previews_system_write`: `FOR ALL TO breeze_app`, with `USING` and `WITH CHECK` both `breeze_current_scope() = 'system' AND breeze_has_partner_access(partner_id)`.
  - Each policy inside a `pg_policies` existence check.
  - `GRANT SELECT, INSERT, DELETE ON partner_feature_previews TO breeze_app` (no UPDATE: rows are inserted and deleted only).
  - A header comment naming the shape and the two-policy reason.

- [ ] **Red:** in `partnerFeaturePreviewsRls.integration.test.ts`, modelled on `partnerEntitlementsRls.integration.test.ts`:
  - `ENABLE + FORCE RLS`.
  - `policies: one SELECT-only partner read policy and one system-only write policy`.
  - `partner A cannot INSERT its own row (42501)`.
  - `partner A cannot DELETE its own row (0 rows) and still reads it`.
  - `partner A has no UPDATE grant on its own row (42501)`.
  - `partner B reads none of partner A's rows`.
  - `partner B cannot INSERT a partner A row (42501)`.
  - `an organization-scope context reads zero rows directly`.
  - `a reason under 10 characters is refused (23514)`.
  - `cascadeDeletePartner removes the rows with no hand registration`.
- [ ] **Run:** `pnpm test-stack up`; `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/partnerFeaturePreviewsRls.integration.test.ts` → FAIL (no table).
- [ ] **Green:** write the migration and the schema.
- [ ] **Run:**
  - the integration file → PASS;
  - `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage` → PASS;
  - `cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts` → PASS;
  - `pnpm db:check-drift` → no drift;
  - `scripts/check-migration-naming.sh --staged` → OK.
- [ ] **Verify as `breeze_app`** (`docs/agents/tenancy-rls.md` step 6). Forge a partner-scope insert. It must fail with `new row violates row-level security policy`.
- [ ] **Commit:** `feat(api): partner_feature_previews table with partner-read, system-write RLS`.

### Task 3: Resolver, cache and writes

**Files:**
- Create: `apps/api/src/services/partnerFeaturePreviews.ts`, `apps/api/src/services/partnerFeaturePreviews.test.ts`
- Modify: `apps/api/src/__tests__/processLocalCaches.contract.test.ts` (add `'apps/api/src/services/partnerFeaturePreviews.ts#cache': { kind: 'cluster', name: 'partner-feature-previews' }`), `apps/api/src/__tests__/partner-wide-write-coverage.test.ts` (add an exemption for `services/partnerFeaturePreviews.ts`: "preview grants are written only in system context by the platform-admin routes in routes/admin/previewFeatures.ts (platformAdminMiddleware + requireMfa); no partner-scoped caller reaches these writes"), `partnerFeaturePreviewsRls.integration.test.ts` (two cases below)

**Interfaces:**
- Consumes: `previewedFeatureKeys()` (`services/featureMaturity.ts:30`), `effectivePreviewKeys`, `isPartnerPreviewable`, `isHiddenFeatureKey` (Task 1), `partnerIdForOrg` / `partnerIdForDevice` (`services/partnerTrust.ts:225-237`), `getClusterCacheBus`, `registerClusterCache`, `runAfterDbContextCommit`.
- Produces:
  ```ts
  export const PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS = 60_000;
  export const PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME = 'partner-feature-previews';
  export interface PartnerPreviewGrant { key: HiddenFeatureKey; reason: string; enabledBy: string | null; enabledAt: Date }
  /** Cached rows for one partner, filtered to hidden and previewable keys. [] on a read failure (not stored). */
  export function partnerPreviewGrants(partnerId: string): Promise<readonly PartnerPreviewGrant[]>;
  /** previewedFeatureKeys() ∪ partnerPreviewGrants(partnerId). Never throws. */
  export function previewKeysForPartner(partnerId: string | null): Promise<readonly HiddenFeatureKey[]>;
  /** auth.partnerId for 'partner' and 'organization' scope; null for 'system'. */
  export function previewPartnerIdForAuth(auth: Pick<AuthContext, 'scope' | 'partnerId'>): string | null;
  export function previewKeysForAuth(auth: Pick<AuthContext, 'scope' | 'partnerId'>): Promise<readonly HiddenFeatureKey[]>;
  export function previewKeysForOrg(orgId: string | null): Promise<readonly HiddenFeatureKey[]>;   // lookup failure → server-wide
  export function previewKeysForDevice(deviceId: string): Promise<readonly HiddenFeatureKey[]>;    // lookup failure → server-wide
  export function invalidatePartnerFeaturePreviewCache(partnerId?: string): void;
  export function enablePartnerFeaturePreview(input: { partnerId: string; key: HiddenFeatureKey; reason: string; enabledBy: string }): Promise<{ before: PartnerPreviewGrant | null }>;
  export function disablePartnerFeaturePreview(input: { partnerId: string; key: HiddenFeatureKey }): Promise<{ before: PartnerPreviewGrant | null }>;
  export function __resetPartnerFeaturePreviewCacheForTests(): void;
  ```
- Reads: `runOutsideDbContext(() => withSystemDbAccessContext(fn, 'partnerFeaturePreviews.read'))`, with the try/catch outside it. The id always comes from verified context or an admin route parameter. The cache stores raw rows. Filtering by `isHiddenFeatureKey` and `isPartnerPreviewable` happens at read time, so a list change needs no invalidation.
- Writes: in system context. Enable is `INSERT … ON CONFLICT (partner_id, feature_key) DO NOTHING`; the first grant's reason and time stand. Disable is `DELETE … RETURNING`. Each reads `before` in the same transaction and invalidates after commit.

- [ ] **Red:** in `partnerFeaturePreviews.test.ts`, with a mocked db as in `entitlements.test.ts:1-112` and `@breeze/shared` mocked so the list is `['asset_circuits']`:
  - `previewKeysForPartner(null) returns the server-wide keys only and reads nothing`.
  - `adds a granted key only while it is hidden and partner-previewable`.
  - `a stored row whose key left the registry or the previewable list is ignored and the other rows still resolve`.
  - `second call within 60 s does not read the database; after 60 s it reads again`.
  - `a read failure answers the server-wide keys, is reported at most once a minute per partner, and is not cached`.
  - `invalidatePartnerFeaturePreviewCache(partnerId) drops the entry and publishes ('partner-feature-previews', partnerId)`; with no argument it publishes `null`.
  - `a cluster invalidation from another process drops the local entry without re-publishing`.
  - `a read that started before an invalidate is returned but not stored`.
  - `previewPartnerIdForAuth: partner and organization scope give auth.partnerId; system scope and a null partnerId give null`.
  - `previewKeysForDevice resolves the device's partner; a failed lookup answers the server-wide keys`.
  - `enable inserts ON CONFLICT DO NOTHING in system context and invalidates after commit; a repeat returns the existing grant as before`.
  - `disable deletes and invalidates after commit; a repeat returns before: null`.
  - `a failed write does not invalidate`.
  - Integration: `previewKeysForPartner resolves partner A's grant from an organization-scope request context`, and `enable for partner B from inside a partner-A request context changes only partner B`.
- [ ] **Run:** `cd apps/api && npx vitest run src/services/partnerFeaturePreviews.test.ts src/__tests__/processLocalCaches.contract.test.ts src/__tests__/partner-wide-write-coverage.test.ts` → FAIL.
- [ ] **Green:** implement.
- [ ] **Run** the same, plus the integration file → PASS.
- [ ] **Commit:** `feat(api): preview resolver with per-partner cache and cluster clearing`.

### Task 4: Admin API and audit

**Files:**
- Create: `apps/api/src/routes/admin/previewFeatures.ts`, `apps/api/src/routes/admin/previewFeatures.test.ts`
- Modify: `apps/api/src/routes/admin/index.ts`. Mount `previewFeaturesAdminRoutes` and `partnersAdminRoutes` (Task 5) with `adminRoutes.route('/', …)` after `entitlementsAdminRoutes` (line 109), each with a one-line comment.

**Interfaces:**
- Consumes: Task 3 service, `HIDDEN_FEATURE_KEYS`, `HIDDEN_FEATURE_LABELS`, `isHiddenFeatureKey`, `isPartnerPreviewable`, `previewedFeatureKeys`, `requireMfa`, `writeRouteAudit`.
- Produces (all under `/api/v1/admin`, behind `platformAdminMiddleware`):

  | Route | Body | Answer |
  |---|---|---|
  | `GET /preview-features` | – | `{ data: AdminPreviewFeatureRow[] }`, one per hidden key in registry order. The partners per key come from one system-context read joined to `partners.name`. |
  | `GET /partners/:partnerId/preview-features` | – | `{ partner: { id, name }, data: AdminPartnerPreviewRow[] }`, or `404 { error: 'Partner not found' }`. Reads the table directly, uncached. |
  | `PUT /partners/:partnerId/preview-features/:key` | `z.strictObject({ reason })`, trimmed, 10–500 | `200 { data: AdminPartnerPreviewRow }`. Refusals: `400 { code: 'unknown_preview_feature' }` when the key is not hidden, `400 { code: 'not_partner_previewable' }`, `404` partner. |
  | `DELETE /partners/:partnerId/preview-features/:key` | same | `200 { data: AdminPartnerPreviewRow }`. Accepts any hidden key, so old rows can be removed. `400 unknown_preview_feature` otherwise. |

- Writes carry `requireMfa()` before validation, as `admin/entitlements.ts:136-141` does.
- Audit after commit: `writeRouteAudit(c, { orgId: null, partnerId, action: 'partner.feature_preview.enabled' | 'partner.feature_preview.disabled', resourceType: 'partner_feature_preview', resourceId: partnerId, details: { partnerId, featureKey, reason, previous: 'on' | 'off' }, result: 'success' })`.

- [ ] **Red:** in `previewFeatures.test.ts`, mounted as `admin/entitlements.test.ts` mounts its router:
  - `GET /preview-features lists every hidden key in registry order with name, previewable, serverWide and the partners that have it`.
  - `GET per partner answers 404 for an unknown partner`.
  - `GET per partner reports who, when and why for each enabled key`.
  - `PUT refuses a beta, GA or unknown key with 400 unknown_preview_feature and writes nothing`.
  - `PUT refuses a hidden key that is not partner-previewable with 400 not_partner_previewable`.
  - `PUT and DELETE answer 403 MFA_REQUIRED without MFA`.
  - `PUT rejects a reason under 10 characters and a body with extra fields`.
  - `PUT for partner B by an administrator whose session is partner A writes and audits partner B only`.
  - `PUT twice leaves one grant and audits previous 'off' then 'on'`.
  - `DELETE twice answers 200 both times and audits previous 'on' then 'off'`.
  - `DELETE removes a row whose key is no longer previewable`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/admin/previewFeatures.test.ts` → FAIL.
- [ ] **Green** → **Run** → PASS. Also run `src/__tests__/writeRoutePermissionGate.contract.test.ts` → PASS.
- [ ] **Commit:** `feat(api): platform-admin preview feature routes with audit`.

### Task 5: Partner picker route

**Files:**
- Create: `apps/api/src/routes/admin/partners.ts`, `apps/api/src/routes/admin/partners.test.ts`

**Interfaces:**
- Produces: `export const partnersAdminRoutes: Hono` with `GET /partners`.
  - Query: `search` (trimmed, 0–100 characters) and `limit` (1–50, default 25).
  - Answer: `{ data: { id: string; name: string; status: string }[] }`. Partners with `deleted_at IS NULL` only, ordered by `lower(name), id`. The match is `ILIKE '%' || escapeLike(search) || '%'` (`utils/sql.ts:9`). Read in `runOutsideDbContext(() => withSystemDbAccessContext(...))`.

- [ ] **Red:**
  - `empty search returns the first 25 partners by name`.
  - `search matches part of a name, case-insensitively`.
  - `% and _ in the search are matched literally`.
  - `deleted partners are left out`.
  - `limit above 50 is refused with 400`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/admin/partners.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(api): admin partner search for pickers`.

### Task 6: `GET /config/preview-features`

**Files:**
- Modify: `apps/api/src/routes/config.ts` (after `/ml-feature-flags`, line 115), `apps/api/src/routes/config.test.ts`

**Interfaces:**
- Consumes: `previewKeysForAuth`, `previewPartnerIdForAuth`, `partnerPreviewGrants` (Task 3).
- Produces: `GET /api/v1/config/preview-features`, using `authMiddleware` and `requireScope('organization', 'partner', 'system')`. It answers `SessionPreviewFeatures` with `Cache-Control: private, no-store`. `partnerPreviews` lists the session partner's grants (key and `enabledAt` ISO only, never the reason or who), and is `[]` for system scope.

- [ ] **Red:**
  - `answers 401 without credentials`.
  - `a partner session gets the server-wide keys and its partner's grants; partnerPreviews carries enabledAt and no reason`.
  - `an organization session gets its owning partner's previews from auth.partnerId`.
  - `a system session gets the server-wide keys and an empty partnerPreviews`.
  - `answers Cache-Control: private, no-store`.
  - `GET /config still answers the env-only previewFeatures`.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/config.test.ts` → FAIL. **Green** → **Run** → PASS. Also run `src/__tests__/routerAuthGate.contract.test.ts` → PASS.
- [ ] **Commit:** `feat(api): authenticated read of the session's preview features`.

### Task 7: Previewable-keys contract

**Files:**
- Create: `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts`

**Interfaces:**
- The test file holds one map, so later waves edit only its entries:
  ```ts
  type Site =
    | { serverWideOnly: readonly HiddenFeatureKey[] | 'all' | (() => readonly HiddenFeatureKey[]) }
    | { tenantAware: string }      // the file must also import '…/services/partnerFeaturePreviews'
    | { envOnlyByDesign: string }; // routes/config.ts only (D6)
  const SERVER_WIDE_CALL_SITES: Record<string /* repo path */, Site>;
  ```
- Step 1 seeds the map. Scan every non-test `.ts`, `.tsx` and `.astro` file under `apps/api/src`, `ee/*/src` and `apps/web/src`. Match calls to `isFeatureVisible(`, `assertFeatureVisible(`, `previewedFeatureKeys(`, `featureMaturityGateKey(` and `isFeatureVisibleOnServer(`. Leave out the two definition files `apps/api/src/services/featureMaturity.ts` and `apps/web/src/lib/featureMaturity.server.ts`. W1 classification:
  - `apps/api/src/middleware/requireFeature.ts`: `serverWideOnly: 'all'`.
  - `apps/api/src/routes/desktopWs.ts`: `serverWideOnly: 'all'`.
  - `apps/api/src/routes/config.ts`: `envOnlyByDesign`.
  - `apps/api/src/services/partnerFeaturePreviews.ts`: `tenantAware`.
  - `apps/api/src/services/aiToolEnvGates.ts`: `() => [...new Set(AI_TOOL_FEATURE.values())]`.
  - `apps/api/src/services/drStepFeature.ts` and `drExecutionService.ts`: `() => Object.values(DR_STEP_FEATURE)`.
  - `apps/api/src/services/aiToolsDocs.ts`: the keys tagged in `apps/api/src/data/docsIndex.json`.
  - `apps/web/src/pages/devices/compare.astro`: `['device_compare']`.
  - `apps/web/src/pages/c2c/index.astro`: `['c2c_backup']`.
  - Each remaining call site: the literal key it passes.

- [ ] **Red:**
  - `every file that calls a server-wide maturity helper is classified, and every classified file still calls one`.
  - `no partner-previewable key is decided by a serverWideOnly site`.
  - `every tenantAware site imports the preview resolver`.
  - `a partner-previewable key owns no AI tools, AI tool exceptions, workers, event subscribers or prompt phrases, and tags no docs page` (phase-1 rule; W6 relaxes it with per-caller filtering).
  - Fixture: `the check fails a synthetic previewable key that a serverWideOnly site decides`. This proves the rule is not vacuous while the list is empty.
- [ ] **Run:** `cd apps/api && npx vitest run src/__tests__/partnerPreviewableKeys.contract.test.ts` → FAIL (file missing), then write it → PASS.
- [ ] **Commit:** `test(api): contract that a previewable key has only tenant-aware checks`.

### W1 execution split and parallelism

- **Seven tasks: no split.** If the wave must split, cut along W1a (Tasks 1, 2, 3, 6, 7) and W1b (Tasks 4, 5). W1b depends on W1a. W3 needs both.
- **Parallel groups.** First Task 1. Then group A: Task 2, Task 5 and Task 7, which are file-disjoint. Then Task 3 (after 2). Then Task 4 and Task 6 together (after 3). Task 4 owns `routes/admin/index.ts` and mounts Task 5's router.
- **Tier.** Every W1 task stays on the higher tier: tenancy, RLS, migration and platform-admin writes.
- **Before the PR:** run the full API unit suite (`pnpm --filter @breeze/api test --run`), the RLS coverage suite, the new integration file and the typecheck.

---

## Wave W2: Tenant-aware route checks (`asset_circuits`)

### Task 8: `requireFeature` resolves the caller's partner

**Files:**
- Modify: `apps/api/src/middleware/requireFeature.ts`, `apps/api/src/middleware/requireFeature.test.ts`

**Interfaces:**
- Consumes: `previewPartnerIdForAuth`, `previewKeysForPartner` (Task 3); `quietPreviewPartnerId` (Task 9).
- `requireFeature(key)` keeps its signature and its `FEATURE_GATE` marker. The order:
  1. `isFeatureVisible(key)` → `next()`. This covers GA, beta and server-wide keys, and is unchanged.
  2. A key that is not partner-previewable → `notFoundResponse(c)`.
  3. `partnerId` is `previewPartnerIdForAuth(c.get('auth'))` when an auth context exists (a shared router, after authentication). Otherwise it is `await quietPreviewPartnerId(c)` (a feature-only router, before authentication).
  4. `isFeatureAvailable(key, await previewKeysForPartner(partnerId))` → `next()`, else `notFoundResponse(c)`.
- Rewrite the doc comment (`requireFeature.ts:19-32`) to match.

- [ ] **Red** (`asset_circuits` made previewable through a mock of `@breeze/shared`):
  - `a shared-router check uses the auth context's partner and never reads the Authorization header`.
  - `an organization-scope caller is checked against auth.partnerId`.
  - `a system-scope caller gets the server-wide answer`.
  - `a non-previewable hidden key is answered from the server list only and never calls the resolver`.
  - `a server-wide key never calls the quiet identity`.
- [ ] **Run:** `cd apps/api && npx vitest run src/middleware/requireFeature.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(api): requireFeature resolves the caller's partner for preview keys`.

### Task 9: Quiet identity for feature-only routers

**Files:**
- Create: `apps/api/src/middleware/quietPreviewIdentity.ts`, `apps/api/src/middleware/quietPreviewIdentity.test.ts`

**Interfaces:**
- Produces: `export async function quietPreviewPartnerId(c: Context): Promise<string | null>`. The steps are:
  1. Read `Authorization: Bearer …`.
  2. `verifyToken` (`services/jwt.ts:317`).
  3. Require `type === 'access'`.
  4. Require `scope` to be `partner` or `organization`.
  5. Require `!(await isUserTokenRevoked(sub, iat))` (`services/tokenRevocation.ts:68`).
  6. Return `partnerId`.
- Anything else returns null, and so does any thrown error. It never calls `authMiddleware`, `chargeUserRateBudget`, `writeAuditEvent`, `getUserPermissions` or the database, and never sets a header.

- [ ] **Red:**
  - `no Authorization header → null`.
  - `a token that fails verification, an expired token and a refresh token → null`.
  - `a revoked token → null; Redis unavailable → null`.
  - `a system-scope token → null`.
  - `a partner- or organization-scope access token → its partnerId`.
  - `never touches the rate budget, the audit writer or the database, and sets no response header` (spies on each, and the response headers stay empty).
- [ ] **Run:** `cd apps/api && npx vitest run src/middleware/quietPreviewIdentity.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(api): quiet preview identity for feature-only routers`.

### Task 10: Route contract, probes, and `asset_circuits` listed

**Files:**
- Modify: `apps/api/src/__tests__/featureMaturityRoutes.contract.test.ts`, `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` (reclassify `middleware/requireFeature.ts` as `tenantAware`), `packages/shared/src/featureMaturity.ts` (`PARTNER_PREVIEWABLE_FEATURE_KEYS = ['asset_circuits']`), `apps/api/src/routes/circuits.ts:61-64` (comment only)

**Interfaces:**
- The contract keeps its structural ordering rules (`featureMaturityRoutes.contract.test.ts:269-288`). The check runs before authentication on a feature-only router, and after it on a shared router. Its header (lines 26-52) gains one rule: a partner-previewable key on a feature-only router answers like a path no router owns to every caller except a signed-in member of a granted partner. A server-wide preview still answers the normal 401 without credentials.
- Test harness changes:
  - `probe.PARTNER_ID` and `probe.grants: Map<string, HiddenFeatureKey[]>`.
  - The `authMiddleware` mock sets `partnerId: probe.PARTNER_ID` (line 139).
  - `vi.mock('../middleware/quietPreviewIdentity')` returns `probe.PARTNER_ID` for `Bearer feature-maturity-probe` and null otherwise.
  - `previewKeysForPartner` is mocked to `previewedFeatureKeys() ∪ probe.grants.get(id)`.

- [ ] **Red:** new `it.each` over enforced keys that have probes and are partner-previewable, with `BREEZE_PREVIEW_FEATURES` empty:
  - `$key: granted to the caller's partner only: reaches its handler`.
  - `$key: granted to another partner only: answers like a missing route`.
  - `$key: granted to a partner: no credentials and a token that fails verification answer like a path no router owns (feature-only router) or like the missing sibling (shared router)`.
  - `$key: the three refusals carry identical status, body and header names`.
  - Meta: `asset_circuits is partner-previewable and keeps its probes`.
- [ ] **Run:** `cd apps/api && npx vitest run src/__tests__/featureMaturityRoutes.contract.test.ts src/__tests__/partnerPreviewableKeys.contract.test.ts` → FAIL. Then list the key and reclassify → PASS.
- [ ] **Run the neighbours:** `src/__tests__/routerAuthGate.contract.test.ts`, `src/services/aiToolFeatureMaturity.contract.test.ts`, `src/services/workerRegistry.featureMaturity.contract.test.ts`, and `cd packages/shared && npx vitest run src/featureMaturity.test.ts src/featureOwnership` → PASS.
- [ ] **Commit:** `feat(api): asset circuits can be previewed per partner`.

### W2 execution split and parallelism

- **Parallel groups.** Task 8 and Task 9 run together: they own different files, and Task 8 builds against Task 9's signature. Task 10 comes last.
- **Tier.** All three stay on the higher tier: authentication ordering and response equality.
- **Before the PR:** run the full API unit suite. The web circuits card follows the store and shows only after W3 merges. Until then a granted partner reaches the circuits API, and the card stays hidden.

---

## Wave W3: Web (admin page, Plan & features, store)

### Task 11: Partner previews in the features store, tied to the signed-in identity

**Files:**
- Create: `apps/web/src/lib/partnerPreviewsCache.ts`, `apps/web/src/lib/partnerPreviewsCache.test.ts`
- Modify: `apps/web/src/stores/featuresStore.ts`, `apps/web/src/stores/featuresStore.test.ts`, `apps/web/src/lib/featureMaturity.ts`, `apps/web/src/lib/featureMaturity.test.ts`, `apps/web/src/stores/auth.ts` (call `resetPartnerPreviewsCache()` in `logout()` beside `resetEntitlementsCache()` at line 258, in `login()`, and in `setUser` when the user id changes)

**Interfaces:**
- `lib/partnerPreviewsCache.ts` imports nothing from the stores, as `lib/entitlementsCache.ts` does:
  ```ts
  export const partnerPreviewsCache: { generation: number };
  export function subscribePartnerPreviewsCache(listener: () => void): () => void;
  export function resetPartnerPreviewsCache(): void; // bumps generation, notifies synchronously
  ```
- `featuresStore` additions:
  ```ts
  serverPreviewFeatures: readonly HiddenFeatureKey[];           // from /config
  partnerPreviews: readonly { key: HiddenFeatureKey; enabledAt: string }[];
  partnerPreviewsSettled: boolean;
  loadPartnerPreviews: () => Promise<void>;                      // GET /config/preview-features, once per generation
  ```
  `previewFeatures` becomes `effectivePreviewKeys(serverPreviewFeatures, partnerPreviews.map(k))`, so every current reader follows unchanged (`lib/navGates.ts:94`, `Sidebar.tsx:831`, `CommandPalette.tsx:137`, `MaturityBadge`, `FeatureGate`). The store subscribes to the cache. A reset sets `partnerPreviews = []` and `partnerPreviewsSettled = false`. A response from an older generation is dropped. A non-2xx answer (a 404 from an older API included), a malformed body or a thrown error settles with `[]`.
- `useFeatureAvailable(key)`:
  - For a partner-previewable key while `useAuthStore().isAuthenticated`, it calls `loadPartnerPreviews()`, and `settled` also waits for `partnerPreviewsSettled`.
  - For every other key, and while signed out, it behaves as today and never requests the new route.

- [ ] **Red:**
  - `previewFeatures is the server list until partner previews load, then the union in registry order`.
  - `a 404 from /config/preview-features (older API) settles with no partner previews`.
  - `a 401, a 500 or a malformed body settles with no partner previews and is not retried in a loop`.
  - `sign out then sign in as another partner in the same document drops the first partner's previews before the second read answers` (drive `useAuthStore.logout()` and `login()`).
  - `a response that arrives after a reset is dropped`.
  - `useFeatureAvailable for a partner-previewable key stays unsettled until partner previews settle when signed in; other hidden keys settle on /config alone`.
  - `useFeatureAvailable never requests /config/preview-features while signed out`.
- [ ] **Run:** `cd apps/web && npx vitest run src/lib/partnerPreviewsCache.test.ts src/stores/featuresStore.test.ts src/lib/featureMaturity.test.ts` → FAIL. **Green** → **Run** → PASS. Also run `src/stores/auth` (read the file count) → PASS.
- [ ] **Commit:** `feat(web): features store adds the partner's previews and resets on identity change`.

### Task 12: Shared parts for the admin page

**Files:**
- Create: `apps/web/src/components/shared/Switch.tsx`, `apps/web/src/components/shared/Switch.test.tsx`. Move `Switch` from `components/pam/ui.tsx:204` unchanged; `pam/ui.tsx` re-exports it.
- Modify: `apps/web/src/components/billing/shared/OrgCombobox.tsx`, `apps/web/src/components/billing/shared/OrgCombobox.test.tsx`

**Interfaces:**
- `Switch({ checked, onToggle, testId, ariaLabel, disabled })`, unchanged. Recipe: `apps/web/DESIGN.md` "Switch".
- `OrgCombobox` gains `onQueryChange?: (query: string) => void`. When set, the component reports the typed query and shows `options` as given, without local filtering. The parent supplies server results with the selected entry first. Its ARIA shape is unchanged.

- [ ] **Red:** `Switch renders role=switch with aria-checked and calls onToggle; disabled does not`; `OrgCombobox with onQueryChange reports the typed query and shows the given options unfiltered`; the existing PAM tests still pass.
- [ ] **Run:** `cd apps/web && npx vitest run src/components/shared/Switch.test.tsx src/components/billing/shared/OrgCombobox.test.tsx src/components/pam` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `refactor(web): shared Switch; OrgCombobox server search mode`.

### Task 13: Administration → Preview features

**Files:**
- Create: `apps/web/src/pages/admin/preview-features.astro` (`DashboardLayout titleKey="titles.adminPreviewFeatures"`, as `pages/admin/ai-kill-switch.astro` does), `apps/web/src/components/admin/PreviewFeaturesAdmin.tsx` (+ test), `apps/web/src/components/admin/PreviewFeatureDialogs.tsx` (+ test)
- Modify: `apps/web/src/components/layout/Sidebar.tsx`. Add `{ name: 'Preview Features', labelKey: 'nav.previewFeatures', href: '/admin/preview-features', icon: FlaskConical, platformAdminOnly: true }` to the `administration` section (`Sidebar.tsx:534-554`). Also modify `components/layout/Sidebar.nav.test.tsx` and the `en` locale files `admin.json` (`previewFeatures.*`, including `previewFeatures.features.<key>.name|description`), `common.json` (`nav.previewFeatures`) and `pages.json` (`titles.adminPreviewFeatures`).

**Interfaces:**
- Consumes: the Task 4 and Task 5 routes; `AdminPreviewFeatureRow`, `AdminPartnerPreviewRow`, `PREVIEW_REASON_MIN_LENGTH` (Task 1); `Switch`, `OrgCombobox` (Task 12).
- Page type: **Editor** (ui-coherence rule 13), switch-and-confirm with a toast (settings rule 7).
- Shared parts it uses:
  - `PageHeader` (title and description; the right side reads "Server: {n} preview(s) on for everyone").
  - `OrgCombobox` in server mode, labelled `Partner`, fed from `GET /admin/partners?search=`.
  - `ResponsiveTable` with `<th>` heads in the Label-caps recipe. No sorting: rows follow registry order.
  - `Switch`.
  - `ConfirmDialog` with `variant="warning"` to switch on and `variant="destructive"` to switch off, each with a reason `<textarea>` as `children` and `confirmDisabled` until it reaches 10 characters.
  - `runAction` for PUT and DELETE.
  - `EmptyState` when no partner is selected.
  - `AccessDenied` on 403.
  - The error banner recipe with Retry on a failed load.
  - `EntityLink`-style buttons under "Where previews are on" that select that partner.
  - `formatDate` from `lib/dateTimeFormat`.
- Rows:
  - **Feature:** name and description.
  - **Everyone:** `On (server)` or `Off`.
  - **This partner:**
    - a `Switch` when the key is partner-previewable and not server-wide;
    - `On for all` when the key is server-wide;
    - `Not yet` otherwise.
  - **Switched on:** `{name or email} · {date} · "{reason}"`, truncated with a `title`, or `–`.
- URL state: `#partner=<uuid>` through `useHashState` (`lib/useHashState.ts:86`).
- `MFA_REQUIRED` answers show the same message as `components/admin/AiKillSwitch.tsx`.

- [ ] **Red:**
  - `lists one row per hidden key in registry order with its Everyone state`.
  - `no partner selected shows the empty state and no switches`.
  - `selecting a partner writes #partner=<id> and loads its state; loading with the hash restores it`.
  - `a previewable key not on for everyone shows a switch; a server-wide key shows On for all; a key not yet previewable shows Not yet`.
  - `switching on opens the dialog with the unsupported line; Confirm stays disabled until the reason has 10 characters; confirm sends PUT with the reason through runAction`.
  - `switching off opens the destructive dialog that says the data is kept and running work finishes; confirm sends DELETE`.
  - `selecting a partner name under Where previews are on selects that partner`.
  - `a 403 shows AccessDenied; a failed load shows the error with Retry`.
  - Sidebar: `lists a platform-admin-only Preview features entry in Administration`.
- [ ] **Run:** `cd apps/web && npx vitest run src/components/admin/PreviewFeaturesAdmin.test.tsx src/components/admin/PreviewFeatureDialogs.test.tsx src/components/layout/Sidebar.nav.test.tsx src/lib/__tests__/no-silent-mutations.test.ts src/lib/i18n/titleKeyUsage.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(web): Administration > Preview features`.

### Task 14: Plan & features lists the partner's previews

**Files:**
- Modify: `apps/web/src/components/settings/PlanAndFeaturesPage.tsx`, `PlanAndFeaturesPage.test.tsx`, `apps/web/src/locales/en/settings.json`

**Interfaces:**
- Consumes: `useFeaturesStore((s) => s.partnerPreviews)` and `loadPartnerPreviews` (Task 11), and the label keys from Task 13.
- A "Preview features" section after the entitlement list. It shows each feature's name, `Since {date}` (`formatDate`) and the unsupported notice. It never shows the reason, is absent when the list is empty, and has no controls.

- [ ] **Red:** `no Preview features section when nothing is on`; `lists each partner preview with its date and the unsupported notice, and never the reason`.
- [ ] **Run:** `cd apps/web && npx vitest run src/components/settings/PlanAndFeaturesPage.test.tsx` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(web): Plan & features shows the partner's previews`.

### Task 15: Locales (eight)

**Files:**
- Modify: `apps/web/src/locales/{de-DE,es-419,fr-FR,fr-CA,it-IT,pt-BR,tr-TR}/{admin,common,pages,settings}.json`

- [ ] **Red:** `cd apps/web && npx vitest run src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts` → FAIL after Tasks 13 and 14.
- [ ] **Green:** translate every new key. Keep `{{placeholders}}` and plural suffixes.
- [ ] **Run** → PASS.
- [ ] **Commit:** `feat(web): preview feature strings in eight locales`. The PR description carries the machine-draft lines from `apps/web/src/locales/README.md`.

### W3 execution split and parallelism

- **Parallel groups.** Group A: Task 11 and Task 12, which are file-disjoint. Group B: Task 13 (after 12) and Task 14 (after 11), which are file-disjoint: Task 13 owns `admin`, `common` and `pages` in `en`, Task 14 owns `settings`. Task 15 comes last.
- **Tier.** Task 15 is mechanical (lower tier). Task 12 is mostly mechanical, but it changes a component other pages use, so keep it on the higher tier. Tasks 11, 13 and 14 stay on the higher tier: identity reset and platform-admin writes.
- **PR statements:**
  - ui-coherence §6: page type Editor; shared parts listed in Task 13; zero hand-written tables, overlays, tab strips, search boxes and local formatters; new noun "Preview feature" added to the glossary row if missing.
  - Settings rule 9 (spec §3.4): home Administration → Preview features; level platform, per partner; resolver `previewKeysForPartner`; places the concept is configured: 1 before (server variable), 2 after (server variable for the whole server, the screen for one partner). The variable is not removed.
- **Before the PR:** run the full web suite (`pnpm --filter @breeze/web test --run`) and `astro check`.

---

## Wave W4: Device comparison, session recording link, display picker

### Task 16: Viewer connect exchange sends the device partner's list

**Files:**
- Modify: `apps/api/src/routes/desktopWs.ts:1851-1854`, `apps/api/src/routes/desktopWs_utils_http.test.ts` (the `previewFeatures on the exchange response` block, line 568)

**Interfaces:**
- Consumes: `previewKeysForDevice` (Task 3).
- `previewFeatures: await previewKeysForDevice(session.deviceId)`. This works for any session scope. Update the comment at lines 1852-1853.

- [ ] **Red:**
  - `lists remote_multi_monitor when the device's partner has the grant and the server does not`.
  - `omits it for a device of a partner without the grant`.
  - `falls back to the server list when the device's partner cannot be read`.
  - The three existing cases stay.
- [ ] **Run:** `cd apps/api && npx vitest run src/routes/desktopWs_utils_http.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Viewer:** no code change (Settled #6). Run `cd apps/viewer && npx vitest run src/lib/api.test.ts src/components/ViewerToolbar.monitorPicker.test.tsx` → PASS.
- [ ] **Commit:** `feat(api): viewer exchange sends the device partner's previews`.

### Task 17: Cookie hint and the compare page

**Files:**
- Create: `apps/web/src/lib/previewHintCookie.ts`, `apps/web/src/lib/previewHintCookie.test.ts`
- Modify:
  - `apps/web/src/lib/featureMaturity.server.ts` (+ test);
  - `apps/web/src/stores/featuresStore.ts` (write the hint after partner previews load, and clear it on reset);
  - `apps/web/src/pages/devices/compare.astro:4,8`;
  - `apps/web/src/lib/__tests__/featureMaturity.contract.test.ts` (page rule, lines 331-375, and fixtures, lines 513-545);
  - `apps/web/src/components/devices/DeviceCompare.test.tsx`.

**Interfaces:**
- `previewHintCookie.ts`:
  ```ts
  export const PREVIEW_HINT_COOKIE = 'breeze_preview_hint';
  export function parsePreviewHint(raw: string | undefined): HiddenFeatureKey[]; // partner-previewable keys only, deduped
  export function writePreviewHintCookie(keys: readonly HiddenFeatureKey[]): void; // Path=/; SameSite=Lax; session cookie; [] clears
  export function clearPreviewHintCookie(): void;
  ```
  Follow the cookie write in `lib/appearance.ts:138-147`. Write only the partner-granted keys, never the server-wide ones.
- `featureMaturity.server.ts` gains:
  ```ts
  export function isFeatureVisibleForPage(key: FeatureKey, cookies: { get(name: string): { value: string } | undefined }): boolean;
  ```
  It returns `isFeatureVisibleOnServer(key) || (isPartnerPreviewable(key) && parsePreviewHint(cookies.get(PREVIEW_HINT_COOKIE)?.value).includes(key))`.
- `compare.astro`: `if (!isFeatureVisibleForPage('device_compare', Astro.cookies)) return Astro.rewrite('/404');`. `FeatureGate mode="page"` in `DeviceCompare.tsx:668` stays the authority.
- Web page rule: for a partner-previewable key, the first frontmatter statement must be `isFeatureVisibleForPage('<key>', Astro.cookies)`. For other keys it stays `isFeatureVisibleOnServer('<key>')`.

- [ ] **Red:**
  - `parsePreviewHint keeps only partner-previewable hidden keys, dedupes, and ignores junk and server-wide-only keys`.
  - `isFeatureVisibleForPage: env lists the key → true; the hint lists a partner-previewable key → true; the hint lists a key that is not partner-previewable → false; neither → false`.
  - `the store writes the hint with only partner-granted keys after partner previews load`, and `a reset clears the hint cookie`.
  - `a hand-edited hint with no grant: the compare page mounts the not-found panel and DeviceCompare sends no request`.
  - Contract fixture: `page rule: a partner-previewable key's page must use isFeatureVisibleForPage; isFeatureVisibleOnServer alone fails`.
- [ ] **Run:** `cd apps/web && npx vitest run src/lib/previewHintCookie.test.ts src/lib/featureMaturity.server.test.ts src/stores/featuresStore.test.ts src/components/devices/DeviceCompare.test.tsx src/lib/__tests__/featureMaturity.contract.test.ts` → FAIL. **Green** → **Run** → PASS.
- [ ] **Commit:** `feat(web): cookie hint lets the compare page serve a partner preview`.

### Task 18: Session recording link and compare bulk item follow the store

**Files:**
- Modify: `apps/web/src/components/remote/SessionHistoryPage.test.tsx`, the `DeviceList` test that covers the bulk menu (find it with `rg -l "compare" apps/web/src/components/devices/*.test.tsx`)

- [ ] **Red:**
  - `the recording link shows for a partner granted session_recording and not for another partner` (store state set through `partnerPreviews`).
  - `the Compare bulk item shows for a partner granted device_compare and not for another partner`.
- [ ] **Run:** `cd apps/web && npx vitest run src/components/remote/SessionHistoryPage.test.tsx src/components/devices` → PASS without code change. If either fails, the store union from Task 11 is incomplete: fix it there.
- [ ] **Commit:** `test(web): recording link and compare item follow partner previews`.

### Task 19: List the three keys

**Files:**
- Modify: `packages/shared/src/featureMaturity.ts` (`PARTNER_PREVIEWABLE_FEATURE_KEYS = ['asset_circuits', 'device_compare', 'session_recording', 'remote_multi_monitor']`, in registry order), `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` (reclassify `routes/desktopWs.ts` as `tenantAware`; `pages/devices/compare.astro` no longer calls a server-wide helper, so remove its entry)

- [ ] **Red:** list the keys first, then run `cd apps/api && npx vitest run src/__tests__/partnerPreviewableKeys.contract.test.ts` → FAIL on the two stale classifications.
- [ ] **Green:** reclassify.
- [ ] **Run:**
  - The API contract and `src/__tests__/featureMaturityRoutes.contract.test.ts` → PASS.
  - `cd apps/web && npx vitest run src/lib/__tests__/featureMaturity.contract.test.ts` → PASS.
  - `cd packages/shared && npx vitest run src/featureMaturity.test.ts` → PASS.
- [ ] **Commit:** `feat: device comparison, session recording link and display picker can be previewed per partner`.

### W4 execution split and parallelism

- **Parallel groups.** Task 16 (API), Task 17 (web) and Task 18 (web tests) are file-disjoint and run together. Task 19 comes last, because it edits the shared list and the contract.
- **Tier.** Task 18 is lower tier. Tasks 16, 17 and 19 stay on the higher tier.
- **Before the PR:** run the full API and web unit suites, `astro check`, and the browser pass in the next section.

### Browser pass (spec §7)

Do this on a local stack (`worktree-stack` skill) with two partners, A granted and B not:
- every phase-1 surface for each partner, including signed-out `/api/v1/circuits` (404);
- a grant and a revoke while both partners are signed in, in two tabs;
- sign-out then sign-in as B in the same tab;
- a hand-edited `breeze_preview_hint` on `/devices/compare`;
- the viewer display picker for a device of A and a device of B.

Record the result in the PR. Tear the stack down afterwards.

---

## Wave W5: Docs and release notes

### Task 20: Docs

**Files:**
- Modify: `apps/docs/src/content/docs/deploy/beta-and-preview-features.mdx`, `docs/release-notes/next-release-draft.md`

- [ ] **Docs page:** describe both routes.
  - The variable shows a preview on the whole server and needs a restart.
  - The screen shows it for one partner with no restart. It needs a platform administrator (`BREEZE_PLATFORM_ADMINS`, spec §3.3).
  - List which keys can be switched on per partner.
  - Say what switching off does (spec §5, second table).
  - Say that the partner sees its previews under Settings → Plan & features.
- [ ] **Release note:** one entry under the self-hosted section: the new migration, no new variable, `BREEZE_PREVIEW_FEATURES` unchanged.
- [ ] **Run:** `pnpm --filter @breeze/docs check` and `pnpm --filter @breeze/docs build` → PASS.
- [ ] **Commit:** `docs: preview features per partner`.

**Tier:** lower tier, one task.

---

## Later phases

W6 adds `backup_client_encryption`, `backup_vm_restore_new` and `backup_instant_boot`. It needs DR decided by the execution's organization, per-caller AI tool filtering (which relaxes Task 7's no-tools rule), and its own spec addendum for keeping active boots listable and stoppable after switch-off. W7 adds `c2c_backup`: per-organization scheduling, the consent callback resolved from `state`, tools, posture, and the server prerequisite shown in the switch-on dialog. Both start from this plan's resolver (`previewKeysForOrg`), contract (Task 7) and admin page.

---

## Wave order and tiers

| Wave | Scope | Tier | Depends on | Lower-tier (sonnet) tasks |
|---|---|---|---|---|
| W1 | Tasks 1–7 | opus | – | none |
| W2 | Tasks 8–10 | opus | W1 | none |
| W3 | Tasks 11–15 | opus | W1 (parallel with W2) | Task 15 |
| W4 | Tasks 16–19 + browser pass | opus | W2, W3 | Task 18 |
| W5 | Task 20 | sonnet | W2–W4 | Task 20 |

## Version skew (spec §4.6)

| Combination | Result | Pinned by |
|---|---|---|
| Old web, new API | The web reads only `/config` and shows server-wide previews. A granted partner sees no web control until the web is updated. | Task 6, `GET /config still answers the env-only previewFeatures` |
| New web, old API | `/config/preview-features` answers 404. The store settles with no partner previews. | Task 11, `a 404 … (older API) settles with no partner previews` |
| Old viewer | It reads `previewFeatures` from the exchange, as before. | Task 16, plus the unchanged viewer tests |
| Two API processes | A write publishes on the cluster bus after commit. Without Redis, the other process drops it within 60 s. | Task 3, cache tests |
| Web server older than W4 | `compare.astro` ignores the hint, and the page stays 404 for a partner-only grant. | – |

## Deviations from the spec

1. **"Bad credentials" on `/circuits` (spec §4.4, row 2).** The quiet check treats a token as bad when it fails signature, expiry, type, scope or the revocation check, and answers those the same 404. Suppose a token is signed, unexpired and unrevoked, and was issued to a member of a granted partner, but the user was disabled or the membership removed since issue. It passes the quiet check and gets `authMiddleware`'s normal 401 or 403. Making it 404 would mean repeating the user, epoch and membership reads of `auth.ts:691-854` without their side effects. Only the holder of such a token can see the difference, and only for the rest of its 15-minute life (`services/jwt.ts:7`). **Ruled 2026-12-08: accepted.** The holder belonged to a granted partner when the token was issued, so the answer tells them nothing they did not already know, and nobody else can obtain it.

## Plan calls (not in the spec text)

1. `GET /config/preview-features` also returns `partnerPreviews: { key, enabledAt }[]`, so Plan & features needs no second route (Task 6).
2. PUT keeps the first grant's reason and time (`ON CONFLICT DO NOTHING`). Every PUT and DELETE writes an audit row with `previous`, including a repeat.
3. DELETE accepts any hidden key, so rows for keys that left the previewable list can be removed. PUT accepts only partner-previewable keys.
4. System-scope requests to the phase-1 API routes get the server-wide answer. Those routes find the device or organization after the check runs. The viewer exchange uses the device's partner in every scope.
5. The partner picker extends `OrgCombobox`, and `Switch` moves to `components/shared/`. No second picker or switch is written.
6. The spec's "viewer test" (§6, W4) is met by the exchange test in Task 16 and the existing viewer tests. The viewer needs no change.
7. The table has no UPDATE grant. Rows are only inserted and deleted.

## Not verified

- Whether anything in front of hosted deployments caches `/api/v1/config*`. `docker/Caddyfile.prod` has no cache rule; the edge in front of it was not checked.
- Timing differences between the quiet check (JWT verify plus a Redis read) and a plain 404. Not measured.
- That no access token minted before #12246 is still in use. This rests on the 15-minute lifetime and on refresh rebinding.
- That `OrgCombobox` takes server-supplied options without other changes. Read, not run.
- That `fetchWithAuth`'s 401 refresh path behaves for `/config/preview-features` when a session expires mid-read. Read, not run.
- That `translationCoverage.test.ts` accepts the new keys without new duplicate caps.
- That no e2e spec asserts `/devices/compare` answers 404.
- No test, typecheck or `astro check` was run while writing this plan.

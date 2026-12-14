---
title: Preview features per partner
status: approved
date: 2026-12-08
area: api-platform
---

# Preview features per partner

Code read at main `f937606463`. References are `path:line` at that commit. Items marked "not checked" are settled in the implementation plan.

## 1. Problem

Nine features are `hidden` in the feature maturity registry (`packages/shared/src/featureMaturity.ts:15-26`). The only way to show one is the server variable `BREEZE_PREVIEW_FEATURES`, which shows it to every partner on that server and needs a restart of the API and web services.

On a server with more than one partner that makes a preview all-or-nothing: an operator cannot try a preview feature on one tenant, or give one partner early access, without showing it to every partner.

**Goal.** A platform administrator can switch a preview feature on for one partner from a screen, with no restart. Everyone else keeps seeing the feature as absent.

**Not goals.**
- Finishing any preview feature.
- Pricing or plan entitlements. A preview lifts the maturity restriction only; permissions, plan entitlements and operational flags still apply, as today (`featureMaturity.ts:149-151`).
- Organization-level switches. A grant covers every organization of the partner, present and future.
- Beta features. They are visible to everyone already.

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Only a platform administrator switches a preview on or off**, for a named partner, with MFA and a written reason. | Preview features are not finished. A partner switching them on for itself would defeat the registry. Same rule as partner entitlements (`routes/admin/entitlements.ts:51-58,136-140`). |
| D2 | **New table `partner_feature_previews`**, modelled on `partner_entitlements`. Not a column in `partners.settings`, not new keys in the entitlement registry. | `partners.settings` is partner-writable (`db/schema/orgs.ts:178-182`). Entitlements are a commercial switch with a default per plan; a preview is a maturity switch that disappears when the feature graduates. |
| D3 | **The server variable keeps its meaning.** Effective set for a tenant = keys in `BREEZE_PREVIEW_FEATURES` ∪ keys granted to that partner. | No behaviour change for any existing install. The variable stays the lab and whole-server switch. |
| D4 | **A key must be marked partner-previewable in the registry before it can be granted.** Keys are added in phases (section 5). | Each key is checked in different places. A key is added only when every one of them resolves the tenant. |
| D5 | **The tenant is the partner that owns the data, never a value from the client.** Partner- and organization-scope sessions: the session's own partner. System-scope sessions: the target organization's partner where the handler has one, otherwise the server-wide set only. Unknown tenant or a failed lookup: server-wide set only. | Two code comments disagree on whether an organization session carries its partner id (`routes/auth/helpers.ts:1822-1828`, `middleware/entitlement.ts:20-25`). The resolver derives the owning partner from verified context, and the plan settles which source. |
| D6 | **`GET /config` stays unauthenticated and env-only.** A new authenticated read returns the effective set for the signed-in session. | `/config` is fetched before sign-in and has no tenant (`routes/config.ts:21-24`). |
| D7 | **Grants are cached per partner for 60 s and cleared on every API process after commit**, the same way entitlements are. A read failure means "no grants", not an error. | Existing, contract-classified pattern (`services/entitlements.ts:12-21,230-239`). The resolver runs on every AI turn and tool list. |
| D8 | **Switching a preview off never deletes data.** New work stops being admitted; work already running finishes; stored data stays and reappears if the preview is switched back on. | Matches what the registry does today (`featureOwnership/c2c_backup.ts:22-25`, `c2cBackupWorker.ts:93-97`). |
| D9 | **The partner can see which previews are on**, read-only. | An unsupported feature should not appear without an explanation. |
| D10 | **No expiry date on a grant** in the first release. | Not needed to start; the table can gain a column later. |

## 3. The screens

### 3.1 Administration → Preview features (platform administrators)

New page `/admin/preview-features`, in the Administration sidebar section (`platformAdminOnly`, like the existing admin pages, `Sidebar.tsx:534-554`). The page carries its own partner picker.

```
Preview features
Switch an unfinished feature on for one partner. Previews are unsupported.

Partner  [ Search partners…                    ▾ ]        Server: 1 preview on for everyone

┌───────────────────────────┬───────────────┬──────────────┬─────────────────────────────────┐
│ Feature                   │ Everyone      │ This partner │ Switched on                     │
├───────────────────────────┼───────────────┼──────────────┼─────────────────────────────────┤
│ Asset circuits            │ Off           │ [ ●━ ] On    │ A. Admin · 8 Dec · "Lab tenant" │
│ Device comparison         │ Off           │ [ ━○ ] Off   │ –                               │
│ Display picker (viewer)   │ On (server)   │ On for all   │ Set in BREEZE_PREVIEW_FEATURES  │
│ Cloud Backup              │ Off           │ Not yet      │ Server-wide only for now  ⓘ     │
│ …                         │               │              │                                 │
└───────────────────────────┴───────────────┴──────────────┴─────────────────────────────────┘

Where previews are on                                     (shown with or without a partner selected)
Asset circuits · 2 partners     Device comparison · 0     Cloud Backup · server-wide only
```

- **Partner picker.** Search by name. The selected partner id is kept in the URL hash.
- **One row per hidden key**, in registry order. Name and one-line description come from a new shared label map.
- **Everyone column.** Read-only. "On (server)" when the key is in `BREEZE_PREVIEW_FEATURES`.
- **This partner column.** A switch when the key is partner-previewable and not already on for everyone. Otherwise text: "On for all" or "Not yet".
- **Switching on** opens a dialog: what the feature is, any server prerequisite and whether it is met, the line "Unsupported preview: it may not work and may change", and a required reason (10 characters or more). The write needs MFA, as other admin writes do.
- **Switching off** opens a dialog that states what happens: the feature disappears for this partner, its data is kept, running work finishes.
- **Where previews are on.** Per feature, the number of partners and their names. Selecting a name selects that partner.
- **Save pattern.** Switch, then confirm dialog, then a toast through `runAction`.
- **Layout, tables, empty and error states** follow `docs/agents/ui-coherence.md` and `apps/web/DESIGN.md`; the plan names the shared components. The layout above is a sketch.

### 3.2 What the partner sees

- A previewed feature appears in navigation and pages with the **Beta** badge. That already happens for server-wide previews (`featureMaturity.ts:159-161`).
- **Settings → Plan & features** (read-only today, `PlanAndFeaturesPage.tsx:14-25`) gains a "Preview features" section listing what is on for the partner and since when, with the unsupported notice. The reason text is not shown. The section is absent when nothing is on.
- Nothing lets a partner switch a preview on or off.

### 3.3 Self-hosted

Same screen. A self-hosted install has no platform administrator until an address is listed in `BREEZE_PLATFORM_ADMINS` (`services/platformAdminBootstrap.ts:46-80`). The docs page `deploy/beta-and-preview-features` explains both routes: the variable (whole server, restart) and the screen (one partner, no restart).

### 3.4 Settings statement

Home: Administration → Preview features. Level: platform, per partner. Resolver: one (`previewKeysForPartner`). Places the concept is configured: 1 before (server variable), 2 after (server variable for the whole server, the screen for one partner). The two are different levels; the variable is not removed.

## 4. Design

### 4.1 Data

```
partner_feature_previews
  partner_id   uuid  NOT NULL  REFERENCES partners(id) ON DELETE CASCADE
  feature_key  text  NOT NULL
  reason       text  NOT NULL
  enabled_by   uuid  NULL      REFERENCES users(id) ON DELETE SET NULL
  enabled_at   timestamptz NOT NULL DEFAULT now()
  PRIMARY KEY (partner_id, feature_key)
```

- A row means "on". Switching off deletes the row; the history is the audit log.
- Tenancy shape 3 (partner axis). RLS enabled and forced in the creating migration. Read policy: system scope or `breeze_has_partner_access(partner_id)`. Write policy: system scope only, the two-policy form of `partner_entitlements` (`migrations/2027-01-04-100000-partner-entitlements.sql:43-59`). A single `FOR ALL` partner policy is not used, because the partner must not write its own rows.
- Registration: `PARTNER_TENANT_TABLES` only. No `org_id`, so the organization cascade, merge and export lists do not apply (`docs/agents/tenancy-rls.md:78`).
- `feature_key` is plain text, not an enum. A key that has left the registry (the feature graduated) is ignored on read and refused on write.
- The migration name must sort after the newest committed file; check when writing it.

### 4.2 Shared registry

`packages/shared/src/featureMaturity.ts` gains `PARTNER_PREVIEWABLE_FEATURE_KEYS`, a list of hidden keys, and `isPartnerPreviewable(key)`. A contract test fails if a key is listed while any check for it still calls the server-wide helper.

### 4.3 API

Under `/api/v1/admin`, behind `platformAdminMiddleware`; writes add `requireMfa()` and run in system database context outside the request context, as the entitlement routes do (`routes/admin/entitlements.ts:60-62`):

| Route | Does |
|---|---|
| `GET /admin/preview-features` | The hidden keys with label, previewable or not, server-wide state, and partner count and names per key. |
| `GET /admin/partners/:partnerId/preview-features` | State of each key for that partner, with who, when and reason. |
| `PUT /admin/partners/:partnerId/preview-features/:key` `{ reason }` | Switch on. Refuses a key that is not hidden or not partner-previewable. Idempotent. |
| `DELETE /admin/partners/:partnerId/preview-features/:key` `{ reason }` | Switch off. Idempotent. |
| `GET /admin/partners?search=` | Partner picker. Reuse an existing admin partner list if one fits (not checked). |

For signed-in users: `GET /config/preview-features` returns `{ previewFeatures: [...] }`, the effective set for the session's tenant, with `Cache-Control: private, no-store`. It sits beside the existing authenticated sibling `/config/ml-feature-flags` (`routes/config.ts:95-115`).

Audit: `partner.feature_preview.enabled` and `.disabled`, `resourceType: 'partner_feature_preview'`, `orgId: null`, `partnerId` set, details carry key, reason and previous state (pattern: `admin/entitlements.ts:180-197`).

### 4.4 Resolver and checks

One service, `previewKeysForPartner(partnerId | null)`, returns server-wide keys ∪ that partner's granted, still-hidden, partner-previewable keys. Three helpers wrap it: for a request (`auth`), for an organization id (workers, system scope), for a device id (viewer exchange).

| Where the registry is checked | Today | Change |
|---|---|---|
| Inside a shared router, after sign-in | `requireFeature(key)`, env only | Same middleware resolves the caller's tenant. The answer when off stays the plain 404. |
| Router that exists only for the feature, checked before sign-in (`routes/circuits.ts:65`, `c2c/index.ts:18`) | 404 before authentication | Key on for everyone: unchanged. Otherwise the check authenticates quietly: a valid session whose partner has the key continues; no credentials, bad credentials or a partner without the key all get the same 404. The route contract's ordering rule is rewritten to match (`featureMaturityRoutes.contract.test.ts:26-40`). |
| Public callback under a hidden feature (`c2c/m365Auth.ts:162`) | 404 before `state` is read | Resolve the consent session from `state`, then its organization's partner, then decide. Phase 3 only. |
| Viewer connect exchange (`routes/desktopWs.ts:1854`) | Sends the env list | Sends the effective list for the device's partner; the device is already known there (`desktopWs.ts:1818-1821`). |
| Workers and schedulers | Per key (section 5) | Decide per job from the job's organization. A global scheduler tick filters each configuration by its organization's partner. |
| AI and MCP tools | Process-wide tool lists keyed by the env | Caches hold the unfiltered tool set; listing and calling filter per caller. Needed only for keys that own tools. |
| `GET /config` | env list | Unchanged. |

### 4.5 Web

- **Features store.** After sign-in it also loads `/config/preview-features` and uses the union. The result is tied to the signed-in identity and reset on sign-out, sign-in and partner change; today the store loads once per document (`stores/featuresStore.ts:167-171`). An older API without the new route means "no partner previews".
- **Components.** `FeatureGate`, `useFeatureAvailable`, navigation, command palette and badges already read the store, so they follow without change.
- **Pages that answer 404 from the web server.** Two hidden keys own a page (`pages/c2c/index.astro:8`, `pages/devices/compare.astro:8`) and the Astro server decides from its own environment. Page requests carry no access token, so it cannot identify the viewer. Design: after loading its effective set, the web app writes a plain cookie on `/` listing the partner-granted keys. The Astro page serves the shell when the environment or the cookie lists the key, and 404 otherwise. The cookie is a hint, not an authority: the page's own check and every API call still decide against the server, so a cookie that was edited by hand shows the "page not found" panel and no data. The cookie is cleared at sign-out.

### 4.6 Version skew

| Combination | Result |
|---|---|
| Old web, new API | The web shows only server-wide previews. Nothing breaks. |
| New web, old API | The new route answers 404; the store treats that as no partner previews. |
| Old viewer | Reads the list as before. |
| Two API processes | Grant changes reach every process through the cache bus; without Redis, within 60 s. |

## 5. Which features, in what order

| Key | Per partner needs | Phase |
|---|---|---|
| `asset_circuits` | Tenant-aware checks, quiet authentication on `/circuits` | **1** |
| `device_compare` | Store union, cookie hint for the page | **1** |
| `session_recording` | Store union | **1** |
| `remote_multi_monitor` | Effective list at the viewer connect exchange | **1** |
| `backup_client_encryption` | Tenant-aware check on its sub-router | **2** |
| `backup_vm_restore_new`, `backup_instant_boot` | Tenant-aware checks, DR by execution organization, per-caller AI tool filtering, and a switch-off rule that keeps "list and stop active boots" reachable while one is running | **2** |
| `c2c_backup` | All of section 4.4, plus the server prerequisite (Microsoft 365 app credentials) shown in the dialog | **3** |
| `hp_warranty_collection` | Not eligible in this design. Server-wide only. | – |

Phase 1 touches no worker, no AI tool cache and no agent code.

Switching off, per group:

| Group | When a preview is switched off |
|---|---|
| Circuits | Stored circuits and WAN roles stay; the card and routes disappear. |
| Device comparison, session recording link, display picker | Nothing stored. The control disappears on the next page load or viewer connect. |
| Backup keys, VM restore, instant boot | Stored keys and plans stay. New restores and boots are refused. A running boot stays listable and stoppable until it ends. DR plans keep their steps; starts are refused, as today. |
| Cloud Backup | Configurations stay stored and dormant. No new sync is scheduled. Queued and running jobs finish. |

## 6. Waves

| Wave | Scope | Model | Depends on |
|---|---|---|---|
| W1 | Table, migration, RLS, resolver, cache, admin API, audit, `/config/preview-features`, shared previewable list (empty), contract tests | opus | – |
| W2 | Tenant-aware `requireFeature`, quiet authentication for feature-only routers, route contract rule, `asset_circuits` listed | opus | W1 |
| W3 | Web: admin page, Plan & features section, features store (union, identity reset), locales (8) | opus | W1 contract; parallel with W2 |
| W4 | `device_compare` and `session_recording` (cookie hint, page rule), `remote_multi_monitor` (connect exchange, viewer test) | opus | W2, W3 |
| W5 | Docs (`deploy/beta-and-preview-features`), release notes | sonnet | W2–W4 |
| W6 | Phase 2: the three backup keys, DR, per-caller AI tool filtering | opus | W2; own spec addendum for the active-boot rule |
| W7 | Phase 3: Cloud Backup (scheduler, callback, tools, posture) | opus | W6 |

W1–W5 are the first release. W6 and W7 follow when the features they unlock are worth previewing.

## 7. Verification

- Two partners on one API process: partner A granted, partner B not; every phase-1 surface answers differently for each, including signed-out callers on `/circuits` (404).
- A partner-scope session tries to write its own row under real RLS: refused (integration test).
- A platform administrator whose own session belongs to partner A grants a key to partner B: only B changes.
- Grant and revoke seen by a second API process (cache bus), and within the time limit with Redis down.
- Sign out and sign in as a user of another partner in the same tab: the first partner's previews are gone.
- Hand-edited cookie hint: page shell, "page not found" panel, no data.
- Key removed from the registry with rows still stored: rows ignored, no error.
- Existing contracts stay green for server-wide-only keys; the route-order rule changes only for partner-previewable keys.
- Browser pass on a local stack with two partners.

## 8. Alternatives considered

An independent design review agreed on the table, the platform-administrator rule, env ∪ grants, the per-key eligibility list, `/config` unchanged with a separate authenticated read, quiet authentication on feature-only routers, per-caller AI filtering, no organization level, and no data deletion on switch-off. It differed on three points:

| Point | Alternative | This spec | Why |
|---|---|---|---|
| Caching | Read Postgres on every request | 60 s per-partner cache with cross-process clearing | The entitlement cache is an existing, tested pattern for the same shape, and the resolver runs on every AI turn. |
| First set | Asset circuits only | Four keys in phase 1 | The other three are interface switches today and stay interface switches; resolving them per partner changes who sees the control, nothing else. |
| Pages | Defer keys that own a page until the web server can identify the viewer | Cookie hint | Identifying the viewer on the web server is a large authentication change; the hint keeps the 404 for everyone without a grant and grants nothing by itself. |

Also considered and rejected: partner administrators opting in themselves from a list, and a two-step form where the platform allows a preview and the partner switches it on (D1).

## 9. Open items for the plan

- Which source is right for an organization session's partner id (D5).
- Side effects of running authentication quietly on a feature-only router (audit entries, rate counters on failed attempts).
- Whether a system-scope token always has no partner id.
- What each phase-2 and phase-3 key needs from the agent and from stored data before it is listed.
- Caching of `/api/v1/config` in front of the API.
- Whether an existing admin route can serve the partner picker.
- The page layout in 3.1 checked against `docs/agents/ui-coherence.md`.

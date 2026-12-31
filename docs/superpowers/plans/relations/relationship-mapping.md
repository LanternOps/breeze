---
tracking_issue: LanternOps/breeze#15997
parent: LanternOps/breeze#3847
status: draft
waves:
  - W01
  - W02
  - W03
  - W04
  - W05
---

# Relationship mapping — plan

Spec: `workspace/knowledge/breeze-relationship-mapping-design.md` (v1).
Tracking issue: #15997. Parent: #3847 (IT documentation suite).

## W01 — Schema, migration, RLS, entity registry, default kinds

- `apps/api/src/db/schema/relations.ts` — Drizzle schema: `relation_edges`, `relation_kinds`.
- `apps/api/migrations/NNNN_relationship_mapping.sql` — hand-written SQL: RLS enabled + forced, policies on `breeze_current_scope()` / `breeze_has_partner_access()`, partial unique index (dedupe edges on partner/source/type/id/target/type/id/kind), composite FKs DEFERRABLE.
- `apps/api/src/db/schema/index.ts` — register relation tables.
- Cascade/merge/export registration (`CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts`, `CORE_TENANT_EXPORT_POLICY`).
- `packages/shared/src/types/relations.ts` — `RelationEntityType` registry (device, org, site, contact, user, asset, credential, article, topology_node) + `RelationKind` default set (managed_by, assigned_to, credential_of, owns, located_at, documented_by, contact_of, linked_to).
- `apps/api/src/services/relationRegistry.ts` — entity registry + display resolvers (name, icon, link) per type; credential/article resolvers new.
- `apps/api/migrations/NNNN_relation_kinds_seed.sql` — seed default kinds.
- Tests: migration applies clean, RLS enforced, dedupe index, registry resolves all types.

## W02 — Relation service + routes

- `apps/api/src/services/relationService.ts` — CRUD, graph queries (BFS neighbourhood to depth), entity validation (source/target exist in registry + caller has access), dedupe, withdraw-on-delete. Kind-specific constraints: `assigned_to` (device→contact) requires same `org_id` on both ends — cross-org rejected at write time.
- `apps/api/src/routes/relations.ts` — all endpoints: GET/POST/PATCH/DELETE edges, GET graph, GET linked, GET/POST relation-kinds. Audit on create/delete.
- `apps/api/src/routes/index.ts` — mount `/api/v1/relations`.
- `apps/api/src/config/selfManagedDbContextRoutes.ts` — register relation routes.
- Tests: entity validation, dedupe, graph BFS, withdraw-on-delete, audit.

## W03 — Graph UI

- `apps/web/src/components/layout/Sidebar.tsx` — add "Relations" item to the Documentation NavSection (alongside Vault).
- `apps/web/src/locales/en/common.json` + `pt-BR/common.json` — i18n keys.
- `apps/web/src/pages/relations.astro` → `apps/web/src/components/relations/RelationsPage.tsx` — graph view (force-directed/hierarchical), filter by entity type + kind, click edge to edit, click node to open entity.
- `apps/web/src/components/relations/LinkedItemsPanel.tsx` — linked-items panel on every entity page (device, org, credential, article, contact, asset).
- `apps/web/src/components/relations/RelationEditor.tsx` — create/edit/delete edge picker.
- `apps/web/src/components/layout/Sidebar.nav.test.tsx` — update section assertions.
- Tests: nav renders, graph view renders, linked-items panel, editor.

## W04 — Hooks from vault and KB

- Vault (#15987): link-on-create (offer to link a new credential to device/org), linked-items panel on credential pages, fill-context ("this credential is linked to this device").
- KB (#9525): link-on-create (offer to link a new article to device/org), linked-items panel on article pages.
- Tests: link-on-create flow, panel renders, fill-context.

## W05 — AI investigation, templates, cross-suite search

- Reuse `aiToolsTopology*` machinery for the relation graph: AI investigation, graph tools.
- Templates + layouts: saved graph views.
- Cross-suite search: search relations from ticket/device/credential pages.
- Tests: AI tools, templates, search.
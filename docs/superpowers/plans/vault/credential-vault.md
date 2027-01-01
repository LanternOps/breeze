---
tracking_issue: LanternOps/breeze#15987
parent: LanternOps/breeze#3847
status: draft
waves:
  - W01
  - W02
  - W03
  - W04
  - W05
---

# Credential vault — plan

Spec: `workspace/knowledge/breeze-native-vault-design.md` (v4, tags-based).
Tracking issue: #15987. Parent: #3847 (IT documentation suite).

## W01 — Schema, migration, RLS, grants, step-up

- `apps/api/src/db/schema/vault.ts` — Drizzle schema: `credential_vault_items`, `vault_tag_roles`, `vault_audit`.
- `apps/api/migrations/NNNN_credential_vault.sql` — hand-written SQL: RLS enabled + forced, policies on `breeze_current_scope()` / `breeze_has_partner_access()`, partial unique index (item name per partner per org), composite FKs DEFERRABLE INITIALLY IMMEDIATE.
- `apps/api/src/db/schema/index.ts` — register vault tables.
- `apps/api/src/db/encryptedColumnRegistry.ts` — register `credential_vault_items.secret_encrypted` and `otp_secret_encrypted` (strict `enc:v3`, row-bound AAD).
- `apps/api/src/db/migrations/NNNN_vault_permissions.sql` — seed four partner-scope grants: `credentials:view`, `credentials:fill`, `credentials:copy`, `credentials:manage`.
- `apps/api/src/config/permissions.ts` — add the four grants to the partner-scope set.
- `apps/api/src/config/seed.ts` — seed the grants on fresh installs.
- `apps/web/src/lib/permissionsCatalog.ts` — add `credentials` resource action labels (view/fill/copy/manage).
- `apps/api/src/services/mfaStepUpGrant.ts` — add `credential_reveal` operation (TTL 900s, multi-use, bound to `{partnerId}`).
- Cascade/merge/export registration for the three tables.
- Tests: migration applies clean, RLS enforced, grants seeded, step-up operation mintable.

## W02 — Vault service + routes

- `apps/api/src/services/vaultService.ts` — CRUD, reveal (strict decrypt), tag ACL gate (ANY tag in user's visible set, fail-closed untagged), org scoping.
- `apps/api/src/routes/vault.ts` — all endpoints: GET/POST/PATCH/DELETE items, reveal, fill, copy, GET tags, PUT tag roles. Step-up check, audit-before-plaintext, rate limit on reveal.
- `apps/api/src/routes/index.ts` — mount `/api/v1/vault`.
- `apps/api/src/config/selfManagedDbContextRoutes.ts` — register vault routes.
- Tests: ACL gate (tag → role visibility, fail-closed), step-up enforcement, audit write, rate limit.

## W03 — Vault UI

- `apps/web/src/components/layout/Sidebar.tsx` — add `documentation` NavSection after `administration`, before closing `];`.
- `apps/web/src/locales/en/common.json` + `pt-BR/common.json` — i18n keys for the section and Vault item.
- `apps/web/src/pages/vault.astro` → `apps/web/src/components/vault/VaultPage.tsx` — tag filter sidebar, credential list, detail/reveal panel, create/edit forms, search, org filter.
- `apps/web/src/components/layout/Sidebar.nav.test.tsx` — update section order and key parity assertions.
- Tests: structural (nav section renders, permission gate hides), vault page renders list, reveal prompts step-up.

## W04 — Fill into remote desktop sessions

- `packages/remote-desktop-ui/src/components/CredentialsPromptModal.tsx` — add "Fill from vault" button.
- `apps/api/src/routes/vault.ts` — fill endpoint: session check (caller owns session, session targets device, caller has org access), step-up, audit, return secret.
- `packages/remote-desktop-ui/src/pasteText.ts` — inject via `sendPasteText` (`{type:'type_text', text}`).
- Tests: session check rejects wrong session, fill injects secret, audit written.

## W05 — Exposure controls, audit views, docs

- Vault UI: org-scope selector (partner-wide vs org-scoped), tag role editor.
- Audit views: `vault_audit` rows surfaced in the audit log UI.
- Docs: `docs.breezermm.com` vault page, contributing guide mention.
- Tests: org scoping filters correctly, audit views render.
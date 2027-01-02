---
name: update-breeze-docs
description: Use when Breeze RMM technical documentation (apps/docs/) needs updating after code changes, a PR merge, a release, or when docs seem stale. Also use when asked to "update docs," "sync docs," "docs are stale," or "update the [feature] docs."
---

# Update Breeze RMM Technical Documentation

## Overview

Update `apps/docs/src/content/docs/` (Starlight site) to reflect current code. Two entry modes: **diff-driven** (from a PR or version range) and **manual** (targeting a specific doc by topic). Always show a change plan before writing.

**Not this skill:** Marketing site release notes (`breezermm.com`) — use `/update-breeze-release-notes` instead.

## Audience & Writing Style

These docs serve **MSP technicians, IT administrators, and platform evaluators** — not developers building Breeze itself. Write for people who deploy, configure, and operate the product day-to-day.

### Primary audience by section

| Section | Audience | Write for someone who... |
|---------|----------|--------------------------|
| Getting Started | Admins | is evaluating or setting up Breeze for the first time |
| Deployment | DevOps / Sysadmins | is deploying Breeze in production infrastructure |
| Agent | IT Technicians | is installing and enrolling agents across a fleet |
| Features | MSP Technicians | needs to learn how to use a specific product feature |
| Monitoring | Ops Engineers | is setting up alerts, health checks, and observability |
| Reference | API Integrators | is building automations or integrations against the Breeze API |
| Security Architecture | Security Evaluators | is assessing Breeze for compliance or risk review |

### Tone rules

- **Lead with what the user can do**, not how the code works internally. "Patch management lets you approve, schedule, and deploy OS updates across your fleet" — not "The patching service uses BullMQ to enqueue patch jobs."
- **Use product language**, not code language. Say "enrollment key" not "`enrollmentKeys` table"; say "device group" not "`deviceGroups` relation."
- **Keep implementation details out of the main flow.** If architecture context is genuinely useful (e.g., WebRTC flow for troubleshooting remote access), put it in a collapsible "How it works" section or an aside — never as the primary content.
- **Write procedures as numbered steps.** Admins want "1. Go to Settings > Patching. 2. Click Create Policy." not paragraphs explaining the data model.
- **Reference the UI, not the API**, for admin-facing docs. The API reference section is for integrators; feature docs should describe the web UI workflow.
- **Avoid exposing internal names.** Don't reference Drizzle, Hono, BullMQ, or internal service/function names in user-facing sections. These belong in the architecture and API reference docs only.

### When internal details are appropriate

Some sections legitimately need technical depth:

- **Security Architecture** — evaluators expect cryptographic details, auth flows, and compliance mappings
- **Reference > API** — integrators need endpoint signatures, request/response schemas, and auth mechanisms
- **Reference > Schema** — integrators need entity relationships
- **Agent > Building** — contributors need build toolchain details
- **Getting Started > Architecture** — architects need component-level understanding

For these sections, the technical depth is the point. But even here, lead with *what it does and why* before diving into *how*.

## Entry Mode Decision

```dot
digraph mode {
  "User request" [shape=box];
  "Mentions PR, version, or recent changes?" [shape=diamond];
  "Diff Mode" [shape=box];
  "Manual Mode" [shape=box];
  "Show change plan" [shape=box];
  "User approves?" [shape=diamond];
  "Make edits" [shape=box];
  "Update mapping.json" [shape=box];
  "Build verify" [shape=box];
  "Post-release context?" [shape=diamond];
  "Remind about release notes skill" [shape=box];
  "Done" [shape=doublecircle];

  "User request" -> "Mentions PR, version, or recent changes?";
  "Mentions PR, version, or recent changes?" -> "Diff Mode" [label="yes"];
  "Mentions PR, version, or recent changes?" -> "Manual Mode" [label="no"];
  "Diff Mode" -> "Show change plan";
  "Manual Mode" -> "Show change plan";
  "Show change plan" -> "User approves?";
  "User approves?" -> "Show change plan" [label="revise"];
  "User approves?" -> "Make edits" [label="yes"];
  "Make edits" -> "Update mapping.json";
  "Update mapping.json" -> "Update help panel mapping";
  "Update help panel mapping" [shape=box];
  "Update help panel mapping" -> "Build verify";
  "Build verify" -> "Post-release context?";
  "Post-release context?" -> "Remind about release notes skill" [label="yes"];
  "Post-release context?" -> "Done" [label="no"];
  "Remind about release notes skill" -> "Done";
}
```

## Diff Mode

Triggered by: "update docs for PR #285", "update docs since v0.14.0", "what docs changed in the last 5 commits", "update docs since last release", "sync docs"

### Steps

1. **Get the diff:**
   ```bash
   # For a PR
   gh pr diff 285 --repo lanternops/breeze > /tmp/pr.diff

   # For a version range
   git diff v0.14.0..v0.14.5 --name-only

   # For recent commits
   git diff HEAD~5..HEAD --name-only

   # For "since last docs sweep" — read the tracker
   REF=$(jq -r .lastReviewedRef scripts/docs-review/last-reviewed.json)
   git log "$REF"..HEAD --oneline
   git diff "$REF"..HEAD --name-only
   ```

   **Tracker file:** `scripts/docs-review/last-reviewed.json` records the last ref this skill swept. Use it as the lower bound for "since last release" / "what's stale" prompts so we don't keep guessing the window. After a successful sweep, **bump `lastReviewedRef` to the current HEAD's tag (or short SHA if no tag yet) and update `reviewedAt`** before finishing.

2. **Extract changed code files** from the diff output.

3. **Forward-lookup in mapping.json** — find which docs are affected:
   ```bash
   cat scripts/docs-review/mapping.json
   ```
   Match changed files against the `pattern` globs. Each match yields one or more doc paths.

4. **For each affected doc:**
   - Read the doc file in `apps/docs/src/content/docs/`
   - Read the relevant code diff or current source code
   - Identify what's factually wrong, outdated, or missing

5. **Present the change plan** (see format below).

6. **After approval**, make the edits.

7. **Check for unmapped files** — if a changed code file has no mapping but clearly relates to a doc, add it to `mapping.json`.

## Manual Mode

Triggered by: "update the patching docs", "the discovery docs are stale", "check the deployment docs"

### Steps

1. **Resolve topic to doc file(s):**
   - "patching" -> `features/patch-management.mdx`
   - "deployment" -> `deploy/production.mdx`, `deploy/environment.mdx`
   - "agents" -> `agents/*.mdx`
   - If ambiguous, ask which doc.

2. **Read the doc file.**

3. **Reverse-lookup in mapping.json** — find source files this doc covers:
   Scan `mapping.json` for entries whose `docs` array includes this doc path. The `pattern` fields tell you which source files to read.

4. **Read the current source code** (route files, services, agent code, schema).

5. **Compare doc vs code** — identify:
   - Params, fields, or endpoints that changed names or behavior
   - New features in code not mentioned in docs
   - Documented behavior that no longer matches code
   - Missing env vars, config options, or API fields

6. **Present the change plan.**

7. **After approval**, make the edits.

8. **Update mapping.json** if new code-to-doc relationships discovered.

## Change Plan Format

**Always present this before writing.** Never make silent edits.

```
## Proposed Doc Updates

| File | Action | Details |
|------|--------|---------|
| features/patch-management.mdx | Update | Line 45: `installPatch` renamed to `patchIds` |
| features/patch-management.mdx | Add | New section: auto-download before install |
| reference/api.mdx | Update | PATCH /patches endpoint — new `source` field |

### Mapping Updates
+ apps/api/src/routes/patchJobs.ts -> features/patch-management.mdx
- agents/legacy-scanner.mdx (file no longer exists — remove mapping)
```

## Edit Rules

- **Fix** factually wrong content (renamed params, changed behavior, new required fields)
- **Add** new sections for shipped features not yet documented
- **Never delete** or rewrite existing prose that is still correct
- **Preserve** frontmatter, Astro component imports (`import` statements), Starlight components (`<Tabs>`, `<Card>`, etc.)
- **Match** the existing writing style and heading hierarchy of the doc file
- **Show the plan, get approval, then write** — this is non-negotiable

### Filter findings by audience before proposing edits

A common failure mode of this skill is to surface every diff finding from a code review and propose them all as doc edits. **Don't.** Most code-level findings are not admin-visible.

When building the change plan from source-comparison findings (especially from sub-agent reports), explicitly filter each one through the audience rules above:

| Finding type | Belongs in user-facing docs? |
|---|---|
| Internal field renamed (`enrollmentSecret` → `enrollmentKey`) | **No** — integrators get this via OpenAPI spec; admins don't read JSON schemas |
| Schema-internal column added (e.g. `mainAgentSilentSince`) | **No** — but the *user-visible badge* it drives ("Agent silent (watchdog OK)") **yes** |
| Implementation reorder (e.g. "key consumed after device insert") | **No** — admins don't see ordering |
| Error-enum names (e.g. `skipReason: "provider_disabled"`) | **No** in feature doc. Describe the visible effect: "The UI now shows why a launch was skipped instead of falling back silently." |
| Internal service/function names (`lifecycle.ts soft-revoke`) | **No** — never leak filenames into user docs |
| New env var required in production | **Yes** — deploy doc, admins set this in `.env` |
| New UI/feature shipped | **Yes** — admin-facing |
| New endpoint admins call via UI button or API | **Yes** — but describe the UI workflow in features/, save the request/response shape for reference/api.mdx (integrators) |
| Schema/migration adding new tables | **Reference/schema.mdx only** — and only in integrator language |
| Compliance feature (audit-log append-only, MFA-enforce) | **Yes in security/** — evaluators expect this depth |

**Apply the filter twice:** once to drop findings entirely, once to rewrite kept findings in product language. If the proposed edit reads like a changelog of internal field names, it's wrong for a feature/admin doc — rewrite as "what changed for the admin."

## Mapping Management

### File Location

`scripts/docs-review/mapping.json`

### Pattern Convention

Follow existing style:
- Agent code: `agent/internal/<package>/**`
- API routes: `apps/api/src/routes/<file>.ts`
- API services: `apps/api/src/services/<file>.ts`
- API middleware: `apps/api/src/middleware/<file>.ts`
- DB schema: `apps/api/src/db/schema/**`
- Config files: exact filename (`docker-compose*.yml`, `.env.example`)

### Auto-Update Rules

- **New relationship discovered**: Add mapping, include in change plan output
- **Stale mapping** (doc file no longer exists): Flag it, remove after confirmation
- **New doc file created**: Add all relevant source patterns

## Doc Sections Quick Reference

| Section | Path | Covers |
|---------|------|--------|
| agents | `agents/*.mdx` | Installation, enrollment, commands, helper, building |
| deploy | `deploy/*.mdx` | Production, environment, TLS, upgrades, binaries, code-signing |
| features | `features/*.mdx` | AI, patching, scripts, automations, remote access, discovery, etc. |
| getting-started | `getting-started/*.mdx` | Intro, prerequisites, quickstart, architecture |
| monitoring | `monitoring/*.mdx` | Alerts, health, stack, templates, network monitors |
| reference | `reference/*.mdx` | API, schema, audit logs, users/roles, SSO, API keys |
| security | `security/*.mdx` | Overview, secrets, mTLS, backup |

## In-App Help Panel Mapping

The web app has a context-aware help panel (Cmd+Shift+H) that opens the correct docs page based on the current route. When adding or renaming docs pages, update the help panel mapping so the panel opens the right page.

### Files

| File | Purpose |
|------|---------|
| `packages/shared/src/utils/docsMapping.ts` | Route → docs page mapping (source of truth) |
| `packages/shared/src/utils/docsMapping.test.ts` | Tests for the mapping |
| `scripts/build-docs-index.ts` | Build-time index of all docs pages (powers `search_documentation` AI tool) |
| `apps/api/src/data/docsIndex.json` | Output of the index builder |

### When to update

- **New docs page** that has a corresponding web app route → add entry to `docsMapping.ts`
- **Renamed or moved docs page** → update the `docsPath` in existing entries
- **New web app page** that should link to existing docs → add entry to `docsMapping.ts`

### How to update

1. **Edit** `packages/shared/src/utils/docsMapping.ts` — add entry in **most-specific-first** order:
   ```typescript
   { pattern: '/new-route', docsPath: '/features/new-feature/', label: 'New Feature' },
   ```

2. **Add test cases** to `packages/shared/src/utils/docsMapping.test.ts`

3. **Run tests**: `pnpm test --filter=@breeze/shared`

4. **Rebuild the docs index** after editing page content or adding, removing, or renaming a page.
   ```bash
   pnpm exec tsx scripts/build-docs-index.ts
   ```

### Current route count

65+ route → docs page mappings. The mapping is ordered from most-specific to least-specific (e.g., `/settings/users` before `/settings`). The first prefix match wins.

## Build Verification

After making edits:

```bash
cd apps/docs && pnpm exec astro build
```

If the build fails (broken import, frontmatter error), fix it before finishing.

## Bump the Tracker

For diff-mode sweeps that used `scripts/docs-review/last-reviewed.json` as the lower bound, **bump it before signing off**:

```bash
# Use the latest tag if it points to HEAD, otherwise short SHA
REF=$(git describe --tags --exact-match HEAD 2>/dev/null || git rev-parse --short HEAD)
DATE=$(date -u +%Y-%m-%d)
jq --arg ref "$REF" --arg date "$DATE" \
  '.lastReviewedRef = $ref | .reviewedAt = $date' \
  scripts/docs-review/last-reviewed.json > /tmp/lr.json && \
  mv /tmp/lr.json scripts/docs-review/last-reviewed.json
```

Mention the bump in your summary so the user knows the window has closed.

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Rewriting correct prose | Only change what's factually wrong or add what's missing |
| Editing without showing plan | Always present change plan table first |
| Guessing what code does | Read the actual source — never assume behavior from doc text |
| Missing Astro imports | If you add a Starlight component, add its import too |
| Forgetting mapping update | Check if changed files have mappings; add if missing |
| Updating docs for unshipped code | Only document what's in merged code, not PRs in progress |
| Writing developer docs in user sections | Feature and deployment docs are for admins — lead with UI workflows and product language, not code internals |
| Forgetting help panel mapping | When adding/moving docs pages, update `packages/shared/src/utils/docsMapping.ts` and rebuild the docs index |

## Cross-Skill Reminder

After updates in a post-release context (version range, multiple PRs, user mentions "release"):

```
---
Docs updated. You may also want to run:
  /update-breeze-release-notes — to update the marketing site release notes
```

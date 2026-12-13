---
name: update-breeze-release-notes
description: Use when the breeze release notes page needs updating, new versions have shipped, or release content seems incomplete or inaccurate. Covers sourcing accurate content from git history and PRs, mapping commits to version ranges, writing content to the correct schema, and using categories for major releases.
---

# Update Breeze Release Notes from PRs

## Overview

Release note content must come from **merged PRs and git commit history only**. Never use blog posts, design documents, or product documentation as sources — these describe designed or planned features, not shipped ones.

The release pages live in the marketing site repository (breezermm.com), which is separate from this repo and needs maintainer access. Run the `git` and `gh` commands below from the Breeze repo root.

## The Only Reliable Sources

| Source | Use for | Never use |
|--------|---------|-----------|
| `git log vA..vB --oneline` | What commits are in a version | Blog posts |
| `gh pr view N --repo lanternops/breeze` | Full PR title + body | Design docs |
| Squash merge commit body | Feature list when PRs were merged into branch | Product docs |
| GitHub release body | Quick sanity check | Unreleased changelogs |

## Step-by-Step Workflow

### 1. Get all version tags

```bash
git tag --sort=-version:refname
```

### 2. Map commits to each version range

```bash
git log --oneline vX.Y.Z..vA.B.C
```

Run this for every consecutive pair of tags. This tells you exactly what shipped in each version.

**Watch for squash merges** — a single commit like `feat: test/integration — X and 140+ enhancements` means many PRs were squash-merged. Get the full commit body:

```bash
git log --format="%B" -1 <SHA>
```

### 3. Fetch PR details for meaningful commits

```bash
gh pr view 123 --repo lanternops/breeze --json title,body
```

Skip these — they don't belong in user-facing release notes:
- `chore(deps): bump ...` — dependency updates
- `chore: ...` — internal housekeeping
- `fix(ci):` / `ci:` — CI-only changes
- `docs:` — internal documentation (unless it's a user-facing doc feature)
- `refactor:` — internal code restructuring with no user impact

### 4. Write for MSPs and IT admins, not developers

This is a **marketing website** read by MSP owners, IT managers, and technicians — not Go/TypeScript engineers. Every bullet point should answer "what changed for me?" not "what changed in the code?"

**Translation rules:**

| Developer language | User-facing language |
|---|---|
| IDR keyframes, NAL parser, CBR/VBR | video quality, streaming stability |
| atomic pointer, data race, TOCTOU | crash fix, reliability improvement |
| MFT encoder, hardware encoder stall | video encoding, black screen fix |
| launchd plist, systemd unit | agent service, auto-restart |
| encoder swap, fallback encoder | automatic recovery, seamless fallback |
| goroutine, mutex, channel | (omit — pure implementation detail) |
| WebRTC ICE, STUN/TURN | connection stability |

**How to rewrite a commit into a release note:**

```
# Commit message (developer):
fix: detect permanently stalled MFT encoder, swap to OpenH264

# Release note (user):
Fixed remote desktop black screen on certain Windows hardware
by automatically switching to a backup video encoder when the
primary encoder stops responding.
```

**Rules:**
- Lead with the **user-visible symptom** that was fixed or the **capability** that was added
- Mention the technical mechanism only if it helps the user understand (e.g., "software encoder" explains why GPU-less servers now work)
- Never mention function names, variable names, struct names, or internal file paths
- Never mention Go, TypeScript, Drizzle, Hono, or other implementation tech
- "Fixed a crash" is better than "Fixed a nil pointer dereference in the session broker goroutine"
- Body text (below the YAML frontmatter) should read like a short product announcement — 2-3 paragraphs max, conversational tone, explaining why this release matters

**Good examples from existing notes:**
- "copy and paste between your machine and remote devices without the macOS 'Allow Paste' confirmation popping up every time" ✅
- "Fixed remote desktop viewer unable to connect on macOS" ✅
- "one click to switch displays instead of navigating a dropdown" ✅

**Bad examples (too technical):**
- "Fixed H.264 NAL parser missing the last 4 bytes of each frame" ❌
- "Atomic encoder pointer eliminates data race between RTCP, DataChannel, and capture goroutines" ❌
- "Reverted MFT rate control from Quality VBR back to CBR" ❌

### 5. Write the release content file

Files live in the marketing site repo at: `src/content/releases/YYYY-MM-DD-vX-Y-Z.md`

Schema (from `src/content.config.ts`):
```yaml
title: "Release vX.Y.Z"
version: "vX.Y.Z"
summary: "One sentence capturing the release theme."
pubDate: "YYYY-MM-DDTHH:MM:SSZ"
channel: beta | stable | hotfix
breaking: false
added:
  - "Feature description."
improved:
  - "Improvement description."
fixed:
  - "Fix description."
categories:           # optional — use for major releases with 4+ logical groups
  Group Name:
    - "Detailed item."
```

### 5. Use `categories` for major releases

When a release has 4+ logical feature groups (Security, AI, Monitoring, etc.), add the `categories` field. The detail page will render grouped cards instead of a flat list. The index page will show category chips and a "major release" badge.

Group names to consider: Security & Compliance, AI & Automation, Visibility & Monitoring, Remote Management, Platform & Infrastructure, Backup & Recovery.

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Using blog posts as source | Blog posts describe designed features. Use git log. |
| Using product docs as source | Docs describe how things work, not when they shipped. Use PRs. |
| Missing squash merges | Check full commit body: `git log --format="%B" -1 <SHA>` |
| Including deps bumps in notes | Filter `chore(deps):` commits — users don't care |
| Attributing a feature to the wrong version | Always use `git log vPREV..vTHIS` — don't guess by date |
| Listing planned features as shipped | If it's not in a merged PR, it's not in the release |

## Quick Reference: Commands

```bash
# All tags
git tag --sort=-version:refname

# Commits in a version
git log --oneline v0.5.7..v0.9.0

# Full squash merge body
git log --format="%B" -1 <SHA>

# All merged PRs with dates
gh pr list --repo lanternops/breeze --state merged --limit 100 \
  --json number,title,mergedAt | jq -r '.[] | "PR #\(.number) [\(.mergedAt | split("T")[0])] \(.title)"' | sort -k2

# PR detail
gh pr view 137 --repo lanternops/breeze --json title,body
```

## Build and Verify

```bash
cd <marketing-site checkout> && npm run build 2>&1 | tail -5
```

Verify build succeeds with no errors. Page count grows as content is added.

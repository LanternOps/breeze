---
name: github-issues
description: Use when reviewing, triaging, investigating, creating, or responding to GitHub issues. Covers community issue workflow, etiquette, creating issues from feedback, commenting with fix details, and issue lifecycle management.
---

# GitHub Issues Workflow

## Overview

Structured workflow for handling GitHub issues — from community reports through investigation, fix, and verification. Core principle: issues stay open until fixes are confirmed deployed and verified.

## When to Use

- Reviewing a GitHub issue or comment (linked URL or issue number)
- Creating new issues from community feedback or bug reports
- Commenting on issues with investigation results or fix details
- Deciding when to close an issue
- Responding to community contributors

## Quick Reference

| Action | Command |
|--------|---------|
| View issue | `gh issue view NUMBER --repo OWNER/REPO --comments --json title,body,comments` |
| View specific comment | Filter `.comments[]` by `.url` or `.databaseId` in jq |
| Create issue | `gh issue create --repo OWNER/REPO --title "..." --body "$(cat <<'EOF' ... EOF)"` |
| Comment on issue | `gh issue comment NUMBER --repo OWNER/REPO --body "$(cat <<'EOF' ... EOF)"` |
| Close issue | `gh issue close NUMBER --repo OWNER/REPO` |
| Reopen issue | `gh issue reopen NUMBER --repo OWNER/REPO` |
| List recent issues | `gh issue list --repo OWNER/REPO --limit 10 --json number,title,createdAt` |

## Issue Lifecycle

```dot
digraph issue_lifecycle {
  "Community report" -> "Investigate codebase";
  "Investigate codebase" -> "Root cause identified?";
  "Root cause identified?" -> "Create/update issue with findings" [label="yes"];
  "Root cause identified?" -> "Ask reporter for details" [label="no"];
  "Create/update issue with findings" -> "Implement fix";
  "Implement fix" -> "Who filed it?";
  "Who filed it?" -> "PR: Closes #N" [label="internal"];
  "Who filed it?" -> "Comment with fix details + commit SHA" [label="community"];
  "PR: Closes #N" -> "Closes on merge";
  "Comment with fix details + commit SHA" -> "Issue stays OPEN";
  "Issue stays OPEN" -> "Reporter confirms fix" [label="reporter tests"];
  "Issue stays OPEN" -> "Stale (no response)" [label="timeout"];
  "Reporter confirms fix" -> "Reporter or owner closes issue";
  "Stale (no response)" -> "Owner closes with note";
}
```

## Etiquette Rules

### Responding to Community Reports

- **Thank the reporter** — they took time to file it. Mention them by `@username`.
- **Acknowledge quickly** — even if you can't fix immediately, respond with status.
- **Be specific** — reference exact error messages, file paths, and code from their report.
- **Separate concerns** — if a comment contains multiple issues, create separate tickets for each. Ask the reporter if they'd prefer to file them separately.
- **Credit the source** — link back to the original comment/issue in new tickets.

### Writing Issues

**Security vulnerabilities never go in a public issue or comment.** Report and discuss them through the private channel in `SECURITY.md`; the root-cause and affected-files sections below are for ordinary bugs.

**Title format:** `[component] Short description of the problem`
- Use brackets for component: `[Worker]`, `[Agent]`, `[API]`, `[UI]`
- Describe the symptom, not the fix: "enrollment fails to persist config" not "fix viper extension"

**Body structure:**
```markdown
## Description
What's happening and who reported it.

## Root Cause (if known)
Technical analysis with code references.

## Proposed Fix
What needs to change and where.

## Affected Files
- `path/to/file.ts` (primary)
- `path/to/other.ts` (secondary)

## Reported By
@username in #ISSUE_NUMBER or link to comment
```

### Commenting on Issues

**When posting fix details:**
- Include the commit SHA(s)
- Briefly explain the root cause
- Describe what was changed
- Note any related issues or caveats
- Do NOT say "fixed" — say "fix committed" or "patch applied"

**Template:**
```markdown
Root cause identified and fixed: [one-sentence explanation]

**Fix:** [What was changed and why]

Fix: abc1234
```

### Issue Closure Policy

**The rule depends on who filed the issue.** The old blanket "never close anything"
let internally-filed issues pile up for months after their fix shipped.

**Community-reported (an outside reporter is waiting on it) — leave OPEN.**

Only the reporter or the project owner closes these. Close only when:
1. The **reporter** confirms the fix works in their environment, OR
2. The **project owner** explicitly asks to close, OR
3. The issue has gone **stale** (no response after reasonable follow-up)

Never close one because you committed a fix, deployed a fix, or believe it's fixed —
a commit is not a verification, and neither is your opinion. Comment with fix details
+ commit SHA, leave open, let the reporter verify.

An agent-shipped fix is a special case: the reporter cannot verify until the fleet
promote lands. Say so in the comment rather than closing.

**Internally filed (you or a teammate wrote it from your own investigation) — CLOSE
it when the fix merges.** There is no third party to verify; holding it open is
just backlog rot. Use `Closes #N` in the PR body so it closes on merge.

**Partial fixes — `Refs #N`, and say what remains.** If the PR resolves only part of
the issue, use `Refs #N`, and state in the PR body *which half shipped and which
did not*, so the next reader can close it without re-deriving the scope. A bare
`Refs #N` with no explanation is what produces an unshrinkable backlog.

**Closing keyword mechanics:** `Closes #X #Y` auto-closes only `#X`. Repeat the
keyword per issue — `Closes #X, closes #Y` — and grep the merged diff for each
claimed item before trusting it.

**Pattern:** internal → `Closes #N`, closes on merge. Community → fix comment +
SHA, stays open, reporter verifies. Partial → `Refs #N` + what's left.

### Splitting Community Feedback

When a single comment contains multiple requests:
1. Address the reported bug in the existing issue
2. Create separate issues for each feature request or enhancement
3. Link them together
4. Comment on the original with links to the new issues

### Tone

- Professional but friendly
- No corporate jargon or filler
- Direct and technical — the audience is developers and IT admins
- Avoid promising timelines
- Use "we" for the project, "@username" for individuals

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Closing a community report after committing | Leave open — the reporter verifies and closes |
| `Refs #N` on an internal issue your PR fully fixes | `Closes #N` — otherwise it never leaves the backlog |
| `Refs #N` with no note on what's still missing | Say which half shipped, so the next reader can close it |
| Creating one mega-issue for multiple problems | Split into focused issues |
| Forgetting to credit the reporter | Always link to source comment/user |
| Generic "fixed" comment with no details | Include root cause, what changed, commit SHA |
| Filing issues without investigation | Investigate first — include root cause in the issue |
| Ignoring enhancement requests in bug reports | Extract them into separate issues |

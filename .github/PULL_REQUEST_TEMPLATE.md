## Summary

<!-- What does this PR do? Keep it brief (1-3 bullets). -->

-

## Linked Issues

<!--
Use `Closes #1234` when this PR fully resolves the issue — it closes on merge.
Use `Refs #1234` ONLY if this fixes part of it, or a community reporter still has
to verify; in that case say below which half shipped and which did not.
`Closes #1 #2` only closes #1 — repeat the keyword: `Closes #1, closes #2`.
-->

Closes #

## Merge Danger

<!--
Door: two-way (cheap to roll back: revert the PR) or one-way (migration that
drops/rewrites data, shipped agent binary, external side effect, public API
contract). A one-way door says what makes it irreversible.
Blast radius: one word or phrase for who/what breaks if this is wrong
(e.g. "one settings page", "all agents", "org erasure", "partner billing").
-->

**Door:** two-way / one-way

**Blast radius:**

## Type of Change

<!-- Check the one that applies: -->

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other: <!-- describe -->

## Testing

<!-- How did you verify this works? -->

- [ ] Existing tests pass (`pnpm test` / `make test`)
- [ ] Added new tests
- [ ] Manual testing (describe below)

## Checklist

- [ ] My code follows the project's code style
- [ ] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [ ] No secrets, credentials, or personal data included
- [ ] If this PR touches `pages/settings/**` or a `*Settings*` component: states the setting's home, level, resolver, and the count of places it's configured before/after (CLAUDE.md "Settings — one concept, one home", rule 9).
- [ ] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: states the page type, the shared parts it uses, and the count of hand-written tables, overlays, tab strips, search boxes and formatters it adds (`docs/agents/ui-coherence.md`, section 6).
- [ ] If this PR adds a table that tracks an operation on several devices: states why no existing run feature fits (CLAUDE.md "Operations on several devices").

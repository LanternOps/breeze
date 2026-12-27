# Handoff: deployment windows, round 4 (PR #15383, ready for review, head `aac5623079`)

1. Spec and plan hold the one contract of `services/serverFeatures.ts` word for word; the old names and rules are gone. This plan builds nothing of it: wave 1a lost the service, its tests, the instance record, the worker name and the call in the tick.
2. Wave 2b adds `policy_window` and needs A1 of `docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md` merged; wave 3b asks `serverFeatureReady`. The tables of dependencies, meeting files and releases follow. **To do on the other branch:** its plan, as pushed when this was written, still has the older contract (`serverFeatureReady` takes a time) and "whichever feature ships first builds this wave".
3. Your answer is decision D4 in the spec and stands under the decisions of the plan. Nothing is open.
4. `origin/main` merged at `380d885afe`. Docs checks passed, contract tests 290 files and 9585 passed (3 skipped), `pnpm pre-pr` 56 passed, 0 failed. Seen red: nothing. Refused calls: none. I read the changed parts once against the code; no subagent review, as asked.
5. Not verified: nothing is built, CI was not watched, the security bot's answer was not awaited. The private notes of round 3 still stand (previous commit of this file).

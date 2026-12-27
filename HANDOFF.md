# Handoff: approved and denied software titles side by side, spec and plan (round 4)

Pull request #15384, https://github.com/LanternOps/breeze/pull/15384, is out of draft (head `7e1a65bf17`). What changed since round 3:

1. **One contract:** the plan holds the contract for `services/serverFeatures.ts` word for word, and section 5 of the spec matches it: time from Redis, a 3 second deadline, the note's rules, and no function that takes a time.
2. **A1 builds it alone and first, for both features:** it names no feature, registers the queues of both and takes the worker of `jobs/staleCommandReaper.ts` along. So A2 now needs A1, and no wave runs beside A1.
3. **Decisions, no longer open:** A1 builds the check, and a list that goes out of force and back between two passes is accepted. One addition of mine: a feature that this version does not name answers `old_process`, without a read (K7). Nothing is open.
4. **Checks on the head, with `main` at `380d885afe`:** docs automation 6 passed, customer data guard OK, docs check 0 errors, docs build 221 pages, contract tests 9,585 passed and 3 skipped, `pnpm pre-pr` 56 passed. Nothing was seen red.
5. **Not verified:** I read the changed parts against the code myself, with no new subagent review. I did not compare them with the windows plan, did not try the check with real servers of two versions, and did not wait for CI or the security review. One private note for the orchestrator, the same as before: `apps/api/src/services/configPolicyAutomaticUninstall.ts`.

# Handoff: PR 14951, third round

https://github.com/LanternOps/breeze/pull/14951 (branch `fix/14797-14841-approve-and-held-removal`, merged with `main`, pushed once in this round). No migration. Not merged, no issue closed.

## The four points

1. **Right, fixed.** The lock now takes the rows of the replaced commands plus the rows the reset writes (`uninstall_remediation_attempts > 0 OR remediation_status = 'gave_up'`). One condition serves the lock and the update, and the update touches only locked rows. Seen red: with a second connection holding an untouched row of the same title, the removal was still waiting after 5 seconds.
   - What remains: a row that does have attempts to reset can still be held by a compliance pass, and is waited for. That was so before this pull request.
2. **Right, left for the approved plan.** Not a small change, and it would not be enough:
   - the removal locks its devices' commands in chunks of 500 devices, so it follows no single order across chunks;
   - the reaper orders by `created_at` without a tie-breaker, and commands of one transaction share that value;
   - the policy cancel would have to change with it, while section 3.1 of the plan orders by id;
   - two titles of one device share a compliance row, so with the reaper's one long transaction a deadlock stays possible even with equal order.
   One transaction per command removes the cause. Until then, a removal that meets the reaper on the same expired automatic uninstalls can wait or lose a deadlock.
3. **Right, fixed.** Each covering rule now carries `removes`: `evaluateRuleArming` on the list as it is, and never for a protected title. A rule that uninstalls keeps "It can still be removed."; one that only marks says "is still blocked by another rule", for a row and in bulk. All 8 locales and the user docs page. Seen red.
   - Version limits of a rule are still ignored: the answer is about the title, not about the versions installed.
4. **Added.** Both passed on the existing code, so neither was seen red:
   - batched windows against the single resolver: organization, partner, static group, dynamic group on site, dynamic group on a name the device reports, a priority tie, three organizations; in an organization's, a partner's and the system's context. Each window has its own length, so a wrong winner shows;
   - a push refused after the commit (the device is retired in the same transaction): the command, target, run and compliance row settle.

## Checks

| Check | Result |
|---|---|
| Integration, same set as before | 40 files, 843 passed |
| API unit, same set | 87 files, 1547 passed |
| Source-scanning tests | 49 files, 676 passed |
| Web, same set | 99 files, 1547 passed (first run: 1 failed, two message keys lacked the `i18n-dynamic` marker; fixed) |
| Shared | 2 files, 29 passed |
| Suite map | 26 passed |
| `pnpm pre-pr` on the final tree | 60 passed, **1 failed**: API typecheck, out of memory |

The source half of the API typecheck passed on the final tree, and so did the 23 changed test files on their own. The half with all test files is left to CI. The suites above ran before the last merge of `main` (two web changes, no file in common with this branch); `pre-pr` and the type checks ran after it.

## Not verified

- CI of the last push.
- No real Windows agent, no browser, no Playwright run.
- The new translations were not read by a native speaker.

## Decisions for the owner

- Point 2: keep it in the plan's first wave (my choice), or ask for it here.
- A bulk answer can show two warnings, one for titles that can still be removed and one for titles still blocked.

Refused calls: none in this round.

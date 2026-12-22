# Handoff: page review, Monitoring and discovery (#14916)

PR: #15030, https://github.com/LanternOps/breeze/pull/15030 (open, not merged; issue not closed).
Branch: `feature/14905-ui-coherence-page-review/wave-14916`.

## The five findings that matter most

1. `/discovery` F1: saving any edit of a profile that runs only by hand turns on a daily scan at 02:00 UTC.
2. `/devices/network/[id]` F1: for an asset with SNMP on, the Overview says "Nothing is being monitored yet" when the monitoring read failed or is still loading.
3. SF1: on five tabs (Network: Assets, Results, Templates; Discovery: Network changes, Baselines) a failed read is drawn as zeros and an empty list under the error, without Retry in the error.
4. `/discovery` F6: the subnet chips count and filter by the profile's subnets, not by the asset's address.
5. SF2: a printer row has no "Open web UI"; scenario S9 fails.

Close behind: `/discovery` F4 (network changes cut at 200 without saying so) and `/monitoring/printers` F1 (all run-out estimates vanish and the page blames a cut printer list).

## Findings I was unsure about

- `/monitoring/printers` F5: the state cell does say the printer stopped reporting, so the undimmed level may be enough for some.
- `/monitoring/printers` F1 and F3: need a very large fleet or a very long history to show; not seen.
- `/discovery` F3: needs a profile made through the API; the form cannot make one.
- `/devices/network/[id]` F14: needs a site with more than 500 devices.
- SF4 (three hand-written lists of network assets): the size L and "needs a spec" are my judgement.
- Left out of the documents: `?asset=` on `/discovery` opens nothing on the default tab, and no link in the app uses it; the organization totals of the printer usage report count only the kept rows when the report is cut, but a notice is shown.

## Scenarios

- S2: passes for this area, in code. S9: fails, in code (SF2).

## Review summary

Review run: in-session reviewer subagent. 74 items checked: 61 confirmed, 13 imprecise, 0 wrong. The 13 were reworded and three findings were added (68 findings in all, plus 9 shared faults). Four small misses it named were not added; they are in the PR comment. The orchestrator's full review is still to come.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` (once) | 55 passed, 0 failed, 0 skipped. Run on the first commit, before the review fixes and the merge of `main`; not run again |
| Citation script (prints every cited line) | no missing file, no line out of range |
| Generator check: each Partial or Fail has a finding or shared fault of that rule, with the same mark | no difference |
| Index's missing-page check | no difference |

Seen red: nothing in a repository check. The generator check first named rule 7 on two pages; SF4 now carries rules 1 and 7.

Refused calls: none for the push, the PR or the comments.

## Not verified

- Nothing was run in the app or a browser; no role was tried.
- The API and web unit suites, typechecks and integration suites were left to CI. CI's result on the PR was not read.
- The marks are from `d841adae48`. `main` was merged afterwards and the pages were not marked again. Rule 15 in `docs/agents/ui-coherence.md` gained `StateRegion` and `MissingValue` guidance in that merge; the fixes named here fit it, but do not name `StateRegion`.
- The network map explorer, the proxy session, a real SNMP poll.

## Decisions for the owner

- Is the shared device list to carry network assets for Discovery, Network and Printers (SF4)? I marked it "needs a spec".
- Discovery and Network for all organizations at once (SF5): "needs a spec".
- `/discovery` and `/monitoring` are hubs of tabs; I typed them List, after the tab they open on.
- Missing parts of the network asset record (organization, alerts, tickets, history) are given to C1.
- "Checklist issue" in the area README stays "not opened yet", since the brief files nothing.

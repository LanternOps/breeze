# Handoff: alert pages say more, round 2

- Pull request: 15477, https://github.com/LanternOps/breeze/pull/15477
- Branch: `fix/alert-pages-say-more`, round 2 is commit `0987fb8470`. Not merged.
- `apps/api` is unchanged. `main` had not moved when this was pushed.

## Changes

| # | Point | Result |
|---|---|---|
| 1 | PagerDuty key | fixed: a stored key counts under either name; a new key replaces the one in use (`routingKey` first, as the sender does). Table below |
| 2 | Back closes an open form | fixed for channel, rule and escalation: unsaved text stays and a question is asked. The preview adds no step to the history. Back to another page asks too |
| 3 | Stored list address | fixed: cleared at sign-out, kept per user. The file moved to `lib/alertsListAddress.ts`, because `stores/auth.ts` imports it |
| 4 | Source policy of a device | fixed: "Open policy"; the mock has the fields of the real answer |
| 5 | Deploy dialog | fixed: "Servers (Acme)", "Servers (All organizations)"; the refusal is a translated text |
| 6 | "Not listed because …" | fixed: "Not listed here: 1" |
| 7 | Unknown id in the address | fixed for channel, rule and escalation. The text also covers a record that is there but cannot be edited here, such as one of the partner |
| 8 | Group link during the first load | fixed: the group opens; a failed read shows the error with Retry |
| 9 | Resolve on one finished alert | fixed: the question for several, without a note, then "1 skipped". Also for a dismissed alert |
| 10 | Related alerts | fixed: "Paired directly with this alert"; nothing is read or shown while correlation is off for the organization of the alert |
| 11 | Detach | fixed: the device list is read again |

## Channel types

| Type | The API requires | The form requires |
|---|---|---|
| Email | one or more valid addresses, under `recipients` or `to`, as text or as a list | one or more, all valid. **Changed:** all stored shapes are read; before, only a list under `recipients`. Its address pattern is stricter than the API's |
| Slack, Teams | `webhookUrl`: a valid HTTPS address that is not local | an address. Its shape is left to the server, which names the fault |
| PagerDuty | `routingKey` or `integrationKey` | **changed:** a key under either name |
| Webhook | `url` as for Slack; valid header names | an address |
| Webhook, Bearer | also a token | **changed:** a token; before nothing |
| Webhook, Basic | also a user name and a password | **changed:** both; before nothing |
| Webhook, API key | also a header name and a value | **changed:** such a channel can be saved and keeps its key; before, the form refused it without a message. A new one still cannot be made in the form |
| SMS | one or more E.164 numbers; a sender in E.164 when given | the same |
| Pushover | token and user key, from the channel or from the partner; at most 30 characters each, device 25 | the lengths only. A missing key is left to the server, because the form does not know the partner's defaults |

## Needs the API

- 4: the name of the source policy in `GET /monitor-definitions/:id/devices`. It returns `sourcePolicyId` only.
- From round 1, unchanged: a note for a bulk resolve; paging and a total for the groups; the recorded grouping feedback; codes instead of English sentences in the analysis; filters for verdict and organization.

## Seen, not changed

- Escape and Cancel in the rule and escalation drawers still close without a question; only the channel drawer asks there. The point named Back.
- Saving a channel in the form drops settings that the form does not have, such as a timeout, retries or a payload template set through the API. This was so before this branch.

## Checks

| Check | Result |
|---|---|
| `src/components/alerts` | 76 files, 827 tests passed |
| `src/components/monitoring` | 56 files, 815 tests passed |
| `src/stores/auth*` | 11 files, 257 tests passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `DeviceGroupsPage` (locale and mutation guards, a user of the deploy dialog) | 122 files, 2035 tests passed, 1 todo |
| `pnpm pre-pr` | 59 passed, 0 failed, 0 skipped |

All on the pushed commit.

## Seen red

Every point was seen failing before its fix, 33 tests in all, except:

- "opens that group and only that one" (8) passed before; it guards the fix. The failed read was red.
- The second user on the same tab (3) was seen red by taking the user check out of the new code.
- Written after the code: the address of the list leaves out the open alert.

## Not verified

- Nothing was looked at in a browser. Back was tested with real history steps in jsdom, for all three drawers.
- No Playwright spec was run.
- The whole web and API suites and the integration suites are left to CI.
- The translations were not read by native speakers.

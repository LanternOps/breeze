# Round 2

Pull request: https://github.com/LanternOps/breeze/pull/15490 (branch `test/device-run-ledger-guard`, not merged). `main` was merged once in this round.

## Changes

- **Detector:** the state can also be `outcome`, or end in `_state` or `_outcome`. The parent words also include `operation`, `action`, `task`, `campaign`, `rollout` and `bulk`, by column name and by foreign key.
- **Words left out:** none. Together the words add nine tables. `campaign` and `rollout` match nothing today, `operation` matches no table with a device and a state, `bulk` matches one, `action` two, `task` one.
- **Header:** lists the known tables that track an operation on devices and are still not found, by cause:
  - no link: `backup_jobs`, `sensitive_data_scans`, `playbook_executions`, `recovery_tokens`, `device_reattach_intents`, `tunnel_sessions`, `support_sessions`;
  - latest state on the row of something else: `software_compliance_status`, `local_vaults`, `peripheral_policy_device_states`, columns of `devices`;
  - no state: `device_filesystem_scan_state`;
  - device under another name: `caller_verifications`, `discovery_jobs`;
  - results in JSON: `dr_executions`;
  - extension tables.
- **Untrue reason:** `endpoint_message_deliveries` now ends with "dismissed or retracted".
- **Failure message:** names fleet remediation (`createRemediationRun`) and software removal (`createRemovalRuns`), with what each does, checked in the code. It now says that such a table "usually" tracks an operation, because some listed tables do not.
- **Tests:** 59 in the unit file, 35 before. One also checks that the two files named in the message exist.

## New entries

43 tables in total: 3 `may share later`, 12 `separate`, 28 `one device`.

| Table | Class | Reason |
|---|---|---|
| `ai_operator_task_targets` | separate | A target can be a ticket or a contact as well as a device, and one task can hold more than one kind. |
| `device_wake_attempts` | separate | The command goes to another device as relay, and the attempt stays open until the target is online or a deadline passes. |
| `edr_actions` | separate | Sent to the EDR vendor's API, each endpoint on its own; no row names the request. |
| `s1_actions` | separate | One row for each SentinelOne agent or threat, sent to the vendor's API in one call. |
| `device_oem_update_status` | one device | One row for each device with its last vendor update run and the takeover of vendor updates. |
| `monitor_episodes` | one device | One period in which one monitor was in breach on one device. |
| `pam_actuations` | one device | One elevation of one program on one device and its cleanup. |
| `patch_install_outcomes` | one device | History of what one command did to one package; it starts and stops nothing. |
| `peripheral_policy_delivery_events` | one device | Log of one policy command to one device. |

The full sentences are in `REVIEWED_LEDGERS`. `monitor_episodes`, `pam_actuations` and `device_oem_update_status` were not all on your expected list; all nine matched and were read with their writers.

## Checks

| Command | Result |
|---|---|
| Unit test file | 59 passed, again after the merge of `main` |
| Database test file (Postgres 16) | 2 passed |
| `npx vitest run contract` | 291 files, 9644 passed, 3 skipped |
| `pnpm test:agents-md` | 7 passed, again after the merge of `main` |
| `pnpm pre-pr` | 57 steps passed, 1 failed: `typecheck @breeze/api`, killed for lack of memory |
| `tsc` on the three files alone, and `eslint` on the unit test and the helper | clean |

## Seen red

- New cases against the old detector: 20 of 59 failed.
  - state: `outcome`, `takeover_state`, `last_outcome`;
  - column: `operation_id`, `action_id`, `task_id`, `campaign_id`, `rollout_id`, `bulk_id`, `vendor_action_id`;
  - foreign key: `x_operations`, `x_actions`, `x_tasks`, `x_campaigns`, `x_rollouts`, `x_bulks`, `operations`;
  - `bulk_operation_devices`; `bulk_id` with `outcome`; the message with run features.
- New detector against the old list: the unit test named exactly the nine new tables.
- `device_wake_attempts` deleted from the list: the unit test and the database test both failed by name. Restored.
- Not seen red, because they must stay green: the wider "does not find" cases, and one new case (`transaction_id` is not `action_id`).

## Not verified

- The full API typecheck; left to CI.
- CI on the last push, and the answer to `@strix-security review`: not awaited.
- The database test, the contract run and `pre-pr` ran before the merge of `main`; that merge changed no schema and no migration.
- Postgres 17 and 18.
- The header names the tables found by a search of the Drizzle schema by column names and a read of the likely ones. A table with unusual names could still be missing from it.

## Decisions for the owner

- `edr_actions` and `s1_actions` are `separate` because a vendor does the work. Move them if you want one shared run view for vendor actions too.

## Release note

None; test and text only.

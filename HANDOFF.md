# Handoff: Cove customer names (#15062)

- PR: #15068, https://github.com/LanternOps/breeze/pull/15068
- Branch `fix/15062-cove-customer-names`, last commit `0448e79816`, up to date with `main` when the PR was opened. Not merged, issue not closed. CI was not watched.

## Release note

Cove backup customers now show their name instead of their numeric ID. Existing customers are corrected on the next sync.

## What changed (API only, three files under `cove/`)

1. `EnumeratePartners` sends `fields: [0, 1, 18]` from the constant `COVE_PARTNER_FIELDS`.
2. The ID is still the fallback name, with one warning per call: `[cove] EnumeratePartners returned X of Y customer records without a name; using the vendor ID instead`. The root is in neither count.
3. **Beyond the brief:** a record without an `Id` (or one that is not an object) now fails the call with `malformed_response`. It used to be skipped. The sync deletes customers missing from the list, with their mappings, and naming the fields we want makes us depend on `Id` arriving unrequested. The sync now aborts before any write.
4. The fixture says that it is hand written and what it assumes. `State` was removed, because it is not requested.

## What follows once names and codes arrive (traced by reading; no change needed)

- `persist.ts`: name, level, parent and external code are overwritten on every sync. Proven by the existing test "a partial customer failure preserves its customer and device rows while updating the other customer" in `backupProviderSync.integration.test.ts`; no test was added. If a name later goes missing, the ID overwrites the good name, and the warning reports it.
- `mapping.ts`: an undecided customer whose external code is the UUID of a Breeze organization of the same partner is mapped on the next sync. Any other code maps nothing. Expect some customers to become mapped on their own if such codes were entered in Cove.
- Customers mapped or left unmapped by a person stay as they are: the upsert does not write the organization or mapping source, and automatic mapping requires `mapping_source IS NULL` in its read and its write.
- `customerSuggestions.ts`: matching names now give suggestions that a person must accept. `manual_unmapped` customers get none.
- Alerts: matched by device, organization and condition, so new names neither duplicate nor resolve any. New alerts use the name. Alerts already open keep the ID in their stored title and message until they resolve; the subject is read live.

## Review summary (in-session reviewer subagent)

- High: a record without an `Id` could lead to deleted customers and mappings. Fixed, see point 3 above.
- Low: wording of a comment about N-able's documentation. Fixed.
- Medium: automatic mapping by external code ignores organizations that another customer already holds. Not changed, see the decisions below.

## Checks

| Check | Result |
|---|---|
| `src/services/backupProviders` and `src/jobs/backupProviderSync` | 19 files, 476 passed |
| integration `backupProviderSync` | 6 passed |
| integration `backupProviderSuggestions` | 7 passed |
| integration `backupProviderRls` | 28 passed |
| `npx vitest run contract` | 284 files, 9466 passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 1 failed: API typecheck killed for lack of memory, no result |
| `tsc` on the two changed TypeScript files and their imports | no errors |

The integration files ran before the `Id` check and before the last merge of `main`. They mock the Cove client. The other checks ran on the final code, except that the 476-test run was before the merge of `main`.

Seen red: request parameters; missing-name warning; three cases of a record without an `Id`. The "does not warn" test was turned red by making the warning unconditional.

## Refused calls

None.

## Not verified

- A live Cove account: the response with these fields, and the response without `fields`. That the default lacks `Name` is inferred.
- That `Id` and `ParentId` arrive with these fields. This comes from N-able's sample response. If `Id` did not arrive, every sync and connection test would fail with "Cove EnumeratePartners returned a record without an Id", and nothing would be deleted.
- The full API typecheck, the full API unit suite, the web suite and the other integration files: left to CI.

## Decisions for the owner

1. Is failing the whole sync right when a single record has no `Id`? I chose this because the alternative deletes that customer and its mapping.
2. Should automatic mapping by external code skip an organization another customer of the connection already holds? Today both customers end up on it, while name suggestions exclude it. This was so before, but codes arriving make it more likely. Suggested as a separate issue.

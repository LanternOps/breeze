# Handoff: wave A2, three rule lists that every reader and every save knows

PR: #16034, https://github.com/LanternOps/breeze/pull/16034 (ready, to `main`, not merged)
Branch: `feature/15430-software-approve-and-deny/wave-15432`

## Round 2 (after the independent review)

All four changes are made, each with a test that was red first (10 new cases failed, 240 others passed).

1. `softwareRuleIdentity` folds the name with `foldRuleName`, new in `softwareRuleNameMatch.ts`, which is the matcher's own folding. **The vendor keeps `trim().toLowerCase()`**, because `matchesSoftwareRule` compares vendors that way. The evaluator takes a vendor with the letter K and one with the Kelvin sign as equal, so the identity does too. A test holds both against the matcher.
2. The required-and-denied check runs only when the resulting mode is `allowlist`.
3. An update through `manage_software_policy` counts the executable rules it keeps. As with the PATCH, this also lets it clear `software` on a policy that has executable rules. The refusals for an empty allowlist are unchanged. A create without a software rule is refused as before.
4. `manage_software_policies` leaves `ruleLists` out of the audit details when it is empty.

`allowUnknown` left out beside new software rules, and the scope of the readers contract, are unchanged.

## Contract

No fixed name, type or text was changed. Points for the other waves:

- `ERROR_CODES` has only the codes that this wave answers with: `SOFTWARE_ANSWER_NOT_STORABLE`, `SOFTWARE_TITLE_REQUIRED`, `SOFTWARE_LIST_REQUIRED_FOR_MODE`. Each wave adds its own other codes, and the text for each in the eight `apps/web/src/locales/*/errors.json` files (a repository test asks for them).
- A request schema for a rule in `approved` or `denied` uses `oppositeListRuleSchema` from `@breeze/shared` (same as `softwarePolicyRuleSchema`, but a blank name is refused).

## For A3 and A4

New in round 2 (no export was renamed or removed, no signature changed):

- `export function foldRuleName(name: string): string` in `services/softwareRuleNameMatch.ts`. Two names give the same text exactly when `matchesRuleName(a, b, { literal: true })` is true. It does not trim.
- `softwareRuleIdentity` returns another text than before (names fold to upper case, and by the matcher's rule). Compare identities only with each other, never with a stored or hand-written text. A3: replace `removalRuleKey` with it on both sides of a comparison.
- `ruleListSaveRefusal` answers `SOFTWARE_TITLE_REQUIRED` only for mode `allowlist`. `requiredAndDenied` itself has no mode: ask it only for an allowlist.

Exports of `apps/api/src/services/softwarePolicyRuleLists.ts` (pure, no database):

```ts
export type StoredRule = Record<string, unknown>;
export type StoredRules = {
  software: StoredRule[];
  approved?: StoredRule[];
  denied?: StoredRule[];
  allowUnknown?: boolean;
  executable?: unknown[];
};

export function readRuleList(rules: unknown, list: SoftwareRuleList): StoredRule[];
export function softwareRuleIdentity(rule: StoredRule): string;
export function mergeRuleLists(stored: unknown, requested: Record<string, unknown>, mode: SoftwarePolicyRuleMode): StoredRules;
export function stampDenialsSince(stored: unknown, next: StoredRules, mode: SoftwarePolicyRuleMode, now: Date): StoredRules;
export function addsListEntries(stored: unknown, next: StoredRules): boolean;
export function rulesCanMeet(a: StoredRule, b: StoredRule): boolean;
export function requiredAndDenied(rules: StoredRules): { denied: StoredRule; required: StoredRule } | null;

// Beyond the contract, used by the three saves:
export function givenRuleLists(
  given: Partial<Record<SoftwareRuleList, unknown>>,
  normalized: Partial<Record<SoftwareRuleList, unknown[]>>,
): Partial<Record<SoftwareRuleList, unknown[]>>;
/** Merge and stamp. `stored` is null for a new policy; a change of mode makes every denial new. */
export function rulesToStore(
  stored: { mode: string; rules: unknown } | null,
  requested: Record<string, unknown>,
  mode: SoftwarePolicyRuleMode,
  now?: Date,
): StoredRules;
export const SOFTWARE_ANSWER_NOT_STORABLE_MESSAGE: string;
export type RuleListRefusal = {
  status: 400 | 409;
  body: {
    error: string;
    code: 'SOFTWARE_RULE_KEY_MODE_MISMATCH' | 'SOFTWARE_ANSWER_NOT_STORABLE' | 'SOFTWARE_TITLE_REQUIRED';
    issues?: Array<{ index: number; key: string; list?: SoftwareRuleList }>;
    lists?: SoftwareRuleList[];
  };
};
export function ruleListSaveRefusal(
  stored: { mode: string; rules: unknown } | null,
  next: StoredRules,
  mode: SoftwarePolicyRuleMode,
): RuleListRefusal | null;
/** For audit entries. Counts only. */
export function ruleListChanges(
  stored: unknown,
  requested: Record<string, unknown> | undefined,
  next: unknown,
): Partial<Record<SoftwareRuleList, { before: number; after: number }>>;
```

- `normalizeSoftwarePolicyRules` returns `approved` and `denied` only when they have a rule.
- `softwarePolicyRemovalArming.ts` has a new export `carriedRuleListsRefusal(stored, mode, given)`. The third parameter of `carriedSoftwareListRefusal` is now the lists that the request gave, not a boolean. `removalRuleKey` is untouched: A3 replaces it with `softwareRuleIdentity`.
- `softwareRuleReaders.contract.test.ts`: a wave that makes a file read all lists changes that file's entry in `READERS` to `ALL`. A new reader needs an entry.
- Integration fixture: `__tests__/integration/softwareListAnswers.fixtures.ts`, with `seedListAnswersWorld(rolePermissions?)`, `insertListPolicy(owner, { mode, rules })`, `toolAuth(person)`, `inToolContext(person, run)`, `LIST_EDITOR`.
- A10 lifts the "new entry" refusal in one place: `ruleListSaveRefusal`.

## What the plan asked for

1. Schema: done.
2. Pure functions: done.
3. Saves (route and both tools): done, every named test exists for each of the three.
4. Every reader is known: done.
5. Real rows and the proof of the scope table: done.

`SERVER_FEATURES` is empty. No migration. The evaluator, the inventory writes and what a save needs a permission for are untouched.

## Deviations

- "A change of mode needs every list" holds only for a policy that has `approved` or `denied`. Existing tests accept a change of mode alone for the other policies, and the plan names none of them as changing.
- A list that the mode does not have is answered with the existing code `SOFTWARE_RULE_KEY_MODE_MISMATCH` and `lists: [...]`.
- A list left behind under a wrong mode by an older server does not block a save that keeps the mode and adds nothing to it.
- `rulesCanMeet`: two different catalog items do not keep rules apart, because installed software without a catalog item matches either.
- A change of mode alone now also writes the rules, because `since` starts again or goes. The audit entry names `rules`.
- `rules must include …` in the route's 400 now names `approved` and `denied`.
- Extra files: the eight `errors.json` files (see "Contract").

## Review

Round 1: in-session reviewer subagent, no blocking finding. Fixed: a blank name cleared a list; a pair stored under another mode counted as old; the audit entry did not name `rules`; a missing case (blocklist to audit alone). Left: see "Decisions for the owner".

## Checks, round 2 (on the last commit)

| Check | Result |
|---|---|
| API: software policy routes, services and jobs, inventory services, both tools, schemas, budget, readers | 84 files, 2318 passed |
| API, all contract tests | 293 files, 9668 passed, 3 skipped |
| Integration: `softwarePolic*`, `softwareKeepRemoving*`, `softwareInventory*`, `softwareCompliance*` | 21 files, 197 passed |
| The 59 repository script contracts of `pre-pr` | passed |
| eslint on the changed files | passed |
| API typecheck: source half; the 12 changed test files alone | no errors in either |

`pnpm pre-pr` as one command was not completed in round 2: its parts ran one by one, as listed. The shared and web suites were not run again, because nothing in them changed. No second reviewer subagent ran.

## Checks, round 1

| Check | Result |
|---|---|
| shared, whole suite | 10082 passed, 1 skipped |
| API, all contract tests | 293 files, 9668 passed, 3 skipped |
| API, software policy routes and services, tools, schemas, budget, readers | 1821 passed |
| API, wider run before the review fixes (also `jobs/software*`, inventory) | 4675 passed, 1 skipped, 1 failed: a new test written before its fix, green since |
| Integration: `softwarePolic*`, `softwareKeepRemoving*`, `softwareInventory*`, `softwareCompliance*` | 21 files, 197 passed |
| Web: i18n, locales, `components/software`, `lib/__tests__` | 3206 passed, 1 todo |
| `pnpm pre-pr` | 62 passed, 1 failed: API typecheck out of memory in its test half |
| API typecheck: source half; the 12 changed test files alone | no errors in either |

Seen red: shared validators 10; pure functions (module missing); saves against the previous sources 35 and 11; integration against the previous sources 10 of 16; readers contract with an empty list; the review fixes taken out 6. The description budget contract was red and is green now.

## Refused calls

None.

## Not verified

- Full API typecheck of the test files, whole API and web unit suites, remaining integration suites: left to CI. Its result was not read.
- Nothing was looked at in a browser.
- No integration case for a change of mode with arrays, or for two saves of one array at once. Unit tests cover the first; the second uses the same row lock that an existing suite proves for `executable`.

## What a person should look at in a browser

Nothing new is visible in this wave. To see that a save loses nothing:

1. On a local stack, make an allowlist policy with one title and one blocklist policy with one title.
2. In the database, add `"denied": [{"name": "Example Toolbar"}]` to the rules of the first and `"approved": [{"name": "Example Notes"}]` to the second.
3. Open each policy in the editor, change its name, add a title, save.
4. Read the rows: both arrays are still there, and the new title of the blocklist has `since`.
5. Change the mode of one of them in the editor. The save is refused with a text that names the missing list.

## Decisions for the owner

- Should a change of mode need every list for every policy, also one without `approved` and `denied`? Taken: no.
- Should `manage_software_policies` refuse to leave a policy without any rule, as the route and the other tool do? Taken: unchanged. It works that way for `software` today.
- The web editor does not send the arrays, so a person cannot change the mode of a policy that has one until W1 or W4 handles it. No policy has one before release N+1.

One private note for the orchestrator: `apps/api/src/services/softwarePolicyRemovalArming.ts`.

## Release note

None.

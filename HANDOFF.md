| Point | Result |
|---|---|
| 1. All specs on one stack, red ones sorted into page or spec | **fixed now.** All 84 spec files ran. Three were red in the first full run, later runs, also on fresh stacks, turned up more that depend on chance. All are repaired. One of the causes is a fault of the page: it has a test of its own with `test.fail()` and is left for its owner (below). |
| 2. Two full runs in a row without a red test | **done.** At `2c2398fc48`, one stack (fresh at the start of the first run), two workers, retries off: 230 passed, 7 skipped, 22.1 min; then the same again, 22.1 min. |
| 3. The set for every pull request, on a fresh stack | **done.** The exact command of `ci.yml` at `2c2398fc48`: 53 passed, no retry, **5.1 minutes** (the whole step 306 s). Bringing up the stack took 138 s with cached images, the WebAuthn step after it 30 s. On an earlier commit the same command was red once; the cause is repaired (hourly job, below). |
| 4. The nightly file, its steps one by one in a copy | **run; 5 points to repair, left (not my file).** Every browser step is green as written. The lines and repairs are below; the repaired file ran once completely in the copy as well: every step exit 0, one test green only at its second attempt (the search palette, repaired since), nothing left behind. Both nightly runs took place before the last three commits. |

Finished. Branch `fix/browser-tests-follow-the-newest-state` at `2c2398fc48`, 10 commits, only files in `e2e-tests/`. No pull request is open.

## Before this can go to `main`
Two contract tests in the Lint job of the base branch are red, without my commits too. Each blocks a pull request, and each needs one line in a file of others (see "Lines for files of others", 1 and 2).

## What was red, and which side was right

| Spec | Cause | Right side | What changed |
|---|---|---|---|
| `ai-move-conversation` | The page moved the room for the docked chat to `<main>` (`7753e7e5b4`); the spec looked for a CSS class | page | The spec measures that the page content ends left of the chat |
| `manual-assets` | The page asks about one manual asset by its name (`721b6c313f`) | page | The spec confirms in that dialog |
| `sites-reachability` | It counted devices of a site where other specs add devices | neither, a race | A site of its own, with exact counts. Five seeds that took "any site" now take the oldest |
| `ai-agents` | It opened the next page before the first page after the sign-in had finished | spec | `submitSignIn` in `auth-state.ts` waits for that; every spec that fills the sign-in form uses it, except `ai-agents`, which waits with the same helper |
| `intent-self-approve` | It signed in to `/dashboard`, which is the 404 page | spec | It signs in to the start page |
| `topology-ai`, first test | It clicked a citation before the turn had ended | **page is wrong** | See "Page fault". The main test waits for the end of the turn |
| `topology-ai`, second test | The product's own connection check was counted as a model call of the investigation | spec | `MockLlm.turns()` leaves out exactly the two check prompts. `byo-openai-compatible` reads the same list |
| `devices-list`, `devices-list-v2` | The list saves its last order for the user, whom all specs share | spec | They open the list with another order in the address |
| `vulnerabilities` | It counted rows while the list was loading | spec | It waits for the accepted finding, and for it to leave after the reopen |
| `command-palette-phone-keyboard` | It pressed the shortcut a moment before the palette listened | spec | It presses again while the palette is closed |
| `tickets` | On a fresh stack the development server bundled `elkjs` when another worker opened the map, and reloaded every open page; the ticket form was emptied | neither, the development server | `global-setup.ts` asks for the two files before any test has a page open. See also line 9 |
| `devices-list` and five others that delete their own devices | The hourly security posture job had written a row for the device, so the delete failed | spec | `deleteDevices()` in `helpers/devicesListPreview.ts`, for all seven specs that do this |

## Page fault
`apps/web/src/components/topology/useTopologyInvestigation.ts:101-102`. The explanation and its citations show as soon as the answer arrives, but the hook counts the turn as running until the `done` event. A click on a citation in between throws the complete answer away and sends an interrupt. The header of the same file (lines 21-22) says that a completed answer stays. Normally the gap is a few milliseconds; the full suite met it once in the 4 full runs before the change. (The message of commit `e9edd4008d` says "once in six"; 4 is right.)

Repair, tried in the running page and then taken back:

```ts
    if ((running && !explanation) || startError) forget();
```

With it, the test "a citation followed before the turn has ended keeps the complete answer" reports "Expected to fail, but passed". Whoever repairs the page deletes the line `test.fail()` and its comment in `e2e-tests/tests/topology-ai.spec.ts`.

## Lines for files of others
1. **`.github/workflows/e2e-nightly.yml`**, step "Create .env for the dev stack": replace the line `ANTHROPIC_API_KEY=sk-ant-placeholder-e2e-not-a-key`. `.github/scripts/docs-automation-retirement.test.mjs` forbids that name in every workflow and is red. Deleting it alone is not enough: without any platform credential `ai-chat-model-picker` and `ai-providers-models` are red (tried). With this line, a placeholder that the product accepts in the same place, the contract test and the complete run are green:
   ```
   ANTHROPIC_AUTH_TOKEN=placeholder-e2e-not-a-token
   ```
   The contract test wants to keep the repository's real key out of the workflows, and a placeholder does not touch that.
2. **`.github/scripts/queue-selection.test.mjs:97`**: `ci.yml` now names `document-renderer.spec.ts`, so it is no longer an example of a spec that no job runs. With this line the file is green (124 of 124):
   ```js
   const path = 'e2e-tests/tests/agreement-standalone-signing.spec.ts';
   ```
3. **`e2e-nightly.yml`**, step "Add the mock model": the last line does not restart the API. `docker-compose.yml` already maps the `MCP_LLM_*` settings, so nothing changed and compose answers `Running`. The API had started before the mock and has no chat model until its own retry, 60 seconds later. The night is green only because of that retry. Repair:
   ```
   bash /tmp/compose.sh up -d --no-deps --force-recreate --wait api
   ```
4. **`e2e-nightly.yml`**, before "Run the tunnel origin spec": Playwright empties its folders at each start, so a red operations run loses its report. At the end the report held only the tunnel origin spec. Add:
   ```yaml
      - name: Keep the report of the operations run
        if: failure()
        run: |
          mkdir -p nightly-report/operations
          cp -r e2e-tests/playwright-report e2e-tests/test-results nightly-report/operations/ || true
   ```
5. **`e2e-nightly.yml`**, step "Teardown": `wt-stack down` does not know the mock container. It and the network stay behind, and the step is green all the same. Harmless on a throwaway runner. As the first line inside the `if`, before `wt-stack down`, which deletes the file that the command reads:
   ```
   bash /tmp/compose.sh down -v --remove-orphans || true
   ```
6. **`docker-compose.override.yml.topology-ai-e2e`**, header: "docker-compose.yml maps none of them" is no longer true, and the `api:` block repeats what the base file does. Correct the comment.
7. **`apps/web/src/locales/humanizedKeyBaseline.json:1837`**: delete `"patches.updateRingForm.placeholders.noDeadline",`. The test is red on the base.
8. **`apps/web/src/lib/__tests__/baselines/controls-have-names.txt:41` and `:45`**: delete `…/SecurityTab.tsx ToggleRow control 1` and `…/WarrantyTab.tsx WarrantyTab control 2`. The test is red on the base.
9. **`apps/web/astro.config.mjs:139`**, `optimizeDeps.include`: add `'elkjs/lib/elk-api', 'elkjs/lib/elk-worker.min.js'`, so that the development server prepares them at its start and does not reload open pages later. **Not tried.** The specs no longer depend on it.

Documentation of the product: no line needed.

## The nightly steps, one by one

| Step | As written |
|---|---|
| Record the commit, Create .env, Install e2e-tests dependencies | works; for the `.env` see line 1 above |
| Install Chromium | **not proven.** The download host is not reachable from my environment; I used an installed Chromium that is older than the one Playwright asks for. The step is the same as in `tenant-isolation-e2e.yml` |
| Bring up the dev-mode stack | works, 179 s |
| Add the mock model | exit 0, but does not do its job (line 3) |
| Run all browser tests | 230 passed, 7 skipped, 22.1 min |
| Keep the report of the first run | works |
| Topology operations without a second factor | 4 passed, 94 s |
| Tunnel origin | 6 passed, 124 s |
| Upload Playwright report | not run, needs GitHub |
| Container logs on failure | works |
| Teardown | leaves one container and the network (line 5) |

Against `tenant-isolation-e2e.yml`: the same set-up; the only additions to the `.env` are the settings for the mock model, OAuth, two operator recipes, and the key of line 1. All steps together took about 30 minutes here, of 75 allowed.

## Deviations
- The brief asks for one reviewer round. It took place after the first two commits and found one risk (seeds without an order), which is repaired. **The eight later commits were not seen by a reviewer.**
- No red run was simply repeated: each red test was explained and repaired first, and then the closing runs started again from the first one. Six full runs turned red after the first green one.
- Specs that sign in now wait a little longer after the sign-in (about half a second each).
- One private note for the orchestrator: `apps/web/src/stores/auth.ts`.

## Checks

| Check | Result |
|---|---|
| Browser specs, default config | 80 of 80 files, 237 tests: 230 passed, 7 skipped, twice |
| `topology-worker`, `topology-baseline`, built web server | 14 of 14 passed |
| `network-proxy-tunnel-origin` | 6 of 6 passed, again on the last commit |
| `topology-performance` | 4 of 4 in record mode with 2 samples instead of 30. This shows that the spec still follows the page; its times are no evidence. It is a manual gate for a reference machine. Here 2 layouts of the largest map fell back to the grid |
| Unit tests of `e2e-tests` | 8 of 8 files, 76 tests |
| Web tests that read the source from disk | 240 of 242 files, 5593 tests passed, 2 failed (lines 7 and 8; `apps/web` is the base commit) |
| `npx astro check` | 0 errors, 7290 files |
| API contract tests that read `e2e-tests` or the workflows | 2 of 2 files, 15 tests. No API code changed, so no integration tests |
| `pnpm test:dev-scripts` | 14 of 14 files, 164 tests |
| `pnpm pre-pr`, on the last commit | 77 passed, 3 failed: lines 1 and 2, and `golangci-lint`, which lacks the system header `pcap.h` here |
| `scripts/qa/tests/sweep-lib.test.sh` | 509 passed, 3 failed, 5 skipped; the same three fail on the base commit here |
| `npx tsc -p .` in `e2e-tests` | 2 errors in files I did not touch (`topologyFixtures.ts:1`, `topologyWorkerFixture.ts:34`); no job runs this |

Skipped in every run: 2 arming tests of `topology-operations` (the nightly runs them, green), the SNMP printer of `network-device-truth` (needs a fixture), one test of `operator-recipe-library` (needs a real provider account), and 3 tests of `wisp-home` and `wisp-working-set` (need a hosted Wisp stack). **The last five were not run by anyone here.** Their test IDs still exist in the source.

## Seen red
- `submitSignIn`: the new unit test fails without the wait ("refreshed" is missing).
- Device lists: with "hostname, ascending" saved for the user, both specs fail exactly as in the full run; after the change they pass with either saved order.
- Model calls: on the recorded traffic of the red run, the old count is 7 and the new one 1.
- Vulnerabilities: with a slow answer the old spec was **green and had reopened nothing** (the finding stayed "accepted" in the database); the new one leaves it "open".
- Page fault: fails today, passes with the repair.
- Search palette: with the wait for the page removed, the old spec fails with the error of the nightly run; the new one passes.
- Reload by the development server: on a server without prepared files the log shows the reload in the middle of the tests before the change, and before the first page after it.
- Cleanup of devices: with a temporary trigger that writes a posture row for each new device, 6 of 7 specs are red with the old cleanup and 0 of 7 with the new one.
- The others: red in the full run, with the cause read from the trace or the commit.

## To look at in a browser
1. Discovery, Topology, a connection with recorded evidence, a chat model set up: press "Explain this" and click a citation the moment the answer appears. Today the answer can vanish.
2. The five tests that no stack here can run: a hosted stack with Wisp on, an SNMP printer, a real provider account.

## Decisions for the owner
1. The page fault: repair it before this goes to `main`? **Recommended: yes**, it is one line with a test that is waiting for it.
2. `monitor-clears-when.spec.ts` takes 5 to 6 of the 22 minutes. **Recommended:** leave it; it waits for real times, and the nightly has room.

## Release note
None. Only tests changed.

## Pull request text
**test(e2e): the browser tests follow the newest state**

The browser specs follow the pages as they are today. Two pages had changed on purpose: the room for the docked chat, and the question before a manual asset is deleted. The other red tests came from the specs themselves: they shared a site, a saved list order or a model counter with other specs, or went on before the page was ready.

- Specs that sign in wait until the first page has finished (`submitSignIn` in `e2e-tests/auth-state.ts`).
- The device list specs start from an order that they name, and the sites spec has a site of its own.
- The topology spec does not count the product's own connection checks as model calls.
- Specs that delete their own devices also delete what the hourly jobs wrote for them.
- The global setup lets the development server prepare the map's layout engine, so that it does not reload pages during the tests.
- The vulnerability triage spec proves that the finding was reopened; before, it could pass without that.
- One test is marked with `test.fail()`: a click on a citation before the turn has ended discards the answer (`useTopologyInvestigation.ts`).

Tested: two full runs in a row with two workers and no retries, 230 passed and 7 skipped each. The pull request set on a fresh stack: 53 passed in 5.1 minutes, no retry.

Refs #14905

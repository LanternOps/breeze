# Handoff: the browser tests as one branch

Branch `fix/e2e-specs-follow-the-pages`, from `origin/fix/shared-parts-joined-37`. Only files under `e2e-tests/` are changed. No pull request opened.

**All 84 specs in `e2e-tests/tests/` were run.** Two full runs in a row with two workers on one stack: 229 tests as expected and 0 red, twice (17 and 18 minutes). Two of the 229 are red on purpose. What these runs skip for a missing setting was run on its own, except one printer test and one recipe test. One step, which needs a live model, stays red.

| Point | Result |
|---|---|
| 1. Merge the three branches | **Fixed now.** One merge commit each, one more for `policies-and-ai`, which got a last commit while I worked |
| 2. One way to switch the product tour off | **Fixed now.** `helpers/skipProductTour.ts`, called in `fixtures.ts`. The two other helpers and the lines in 64 specs are gone. Also one way each for the sign-in form, the organization of a trust page, the platform admin flag and a spec's own signed-in context |
| 3. `pages/DevicesPage.ts` and its callers | **Fixed now.** What belonged to the removed list is out, `ManualAssetsPage.ts` is part of it |
| 3. `pages/AuthPage.ts` | **Fixed now.** Waits with `waitForLoginFormReady` |
| 3. The shared file `byo-openai-compatible` needs | **Fixed now.** The mock model skips `DeferredToolPlaceholder`; 7 of 7 green |
| 3. `trust-center-frameworks` waits for Save | **Fixed now.** |
| 3. `sites-reachability`: reasons against a move, exact text | **Fixed now.** The page still shows both |
| 3. The focus after a page load | **Was fixed already:** `DockShell.tsx:93`, `if (lastShownId.current && (inDock \|\| nowhere))` |
| 4. All 75 on one stack, each third, then twice together | **Fixed now.** Table below |
| 4. `device-reattach`, `network-device-truth` | **Fixed now** as `test.fail()`, each in a small test of its own. Everything around the two faults is tested and green. Both faults are still in the pages |
| 5. The specs nobody looked at | **Fixed now.** Nine, marked * below. Three were red: `topology-ai`, `topology-operations`, `topology-performance` |
| 6. Which could run for every PR | **Proposed below.** 18 specs, 53 tests, 5.0 minutes measured |
| `wisp-working-set`, last step | **Left.** It asks a live model to read a device |

## The specs

"Last full run" is the second of the two. Seconds are the sum of the spec's tests with two workers on a warm stack. "Tour line gone" means the spec only lost its own line for the product tour. What the three earlier branches changed in each spec is in their handoffs. * = in none of the three reports.

| Spec | What this branch changes | Last full run | Seconds | Runs |
|---|---|---|---|---|
| `agreement-standalone-signing` | tour line gone | 3 green | 28 | nightly, proposed |
| `ai-agents` | deletes the agent it makes. A switched-off agent keeps its kind, so later runs found none free | 3 green | 12 | PR today |
| `ai-budget-alerts` | follows the move of the budget editor | 1 green | 11 | nightly, proposed |
| `ai-chat-model-picker` | finds the default and the context size anywhere in the list, not in the first entry | 1 green | 5 | nightly, proposed |
| `ai-move-conversation` | the sign-out test has a user of its own | 8 green | 60 | nightly, proposed |
| `ai-operator-approve-after-browser-close` | tour line gone | 1 green | 18 | PR today (WebAuthn step) |
| `ai-providers-models` | signed-in context from the shared function; holds the lock on the mock model | 8 green | 35 | nightly, proposed |
| `ai-script-proposals` | signed-in context from the shared function; seed in the own partner | 6 green | 23 | nightly, proposed |
| `ai-script-unattended-lane` | signed-in context from the shared function; follows the error beside its own Save | 4 green | 22 | nightly, proposed |
| `ai-usage-quality` | tour line gone | 1 green | 5 | nightly, proposed |
| `alerts-filter` | tour line gone | 1 green | 9 | **PR, proposed** |
| `auth` | waits with `waitForLoginFormReady`; the consent test needs `MCP_OAUTH_ENABLED=true` | 4 green | 12 | nightly, proposed |
| `autopay-enrollment` | follows the question before sending and the stop page | 5 green | 22 | nightly, proposed |
| `autopay-processing-fees` | tour line gone | 1 green | 5 | nightly, proposed |
| `autopay-reminders` | partner and admin of its own, with a passkey | 1 green | 13 | nightly, proposed |
| `business-reports` | tour line gone | 4 green | 63 | nightly, proposed |
| `byo-openai-compatible` | green since the mock skips the placeholder tool; signed-in context from the shared function | 7 green | 40 | nightly, proposed |
| `command-palette-phone-keyboard` | waits until the header works | 1 green | 7 | nightly, proposed |
| `config-policy-applies-to` | tour line gone | 1 green | 22 | **PR, proposed** |
| `config-policy-create` | tour line gone | 5 green | 39 | **PR, proposed** |
| `config-policy-unsaved-guard` | tour line gone | 3 green | 29 | nightly, proposed |
| `custom-field-import` | follows the address of the list | 1 green | 12 | nightly, proposed |
| `dashboard` | tour line gone | 3 green | 6 | nightly, proposed |
| `dashboard-clickthrough` | tour line gone | 5 green | 32 | nightly, proposed |
| `device-hardware-health` | shared SQL helper | 6 green | 41 | **PR, proposed** |
| `device-reattach` | the flow is green in a window 1100 px high; the fault in a 720 px window is a test of its own, `test.fail` | 2 green, 1 red on purpose | 35 | nightly, proposed |
| `device-record-groups` | tour line gone | 1 green | 8 | **PR, proposed** |
| `devices-list` | tour line gone | 7 green | 48 | **PR, proposed** |
| `devices-list-v2` | tour line gone | 1 green | 13 | nightly, proposed |
| `document-renderer` | the density check repeats its pair of pictures until the page is still | 5 green | 39 | **PR, proposed** |
| `document-renderer-matrix` * | was green. Tour line gone | 1 green | 129 | nightly, proposed |
| `flows-editor` | names its organization | 5 green | 61 | nightly, proposed |
| `i18n-language-switch` | tour line gone | 1 green | 9 | nightly, proposed |
| `intent-self-approve` | seed of its own organization | 1 green | 6 | PR today (WebAuthn step) |
| `login` | tour line gone | 3 green | 9 | **PR, proposed** |
| `manual-assets` | uses `DevicesPage.ts`, `ManualAssetsPage.ts` is gone | 1 green | 7 | nightly, proposed |
| `manual-network-asset` | the same | 1 green | 7 | nightly, proposed |
| `monitor-clears-when` | shared SQL helper | 1 green | 328 | nightly, proposed |
| `multi-currency` | tour line gone | 2 green | 35 | PR today |
| `network-device-truth` | the rest of the Monitoring tab is tested again; the OIDs section is a test of its own, `test.fail`. Printer test skipped: needs `E2E_SNMP_FIXTURE` | 6 green, 1 red on purpose, 1 skipped | 58 | nightly, proposed |
| `network-proxy-tunnel-origin` * | green, nothing changed in the spec. Own config, stack with `BREEZE_DOMAIN` | 6 green | 130 | nightly, proposed |
| `operator-recipe-library` | 1 skipped by the spec: needs a real provider account | 6 green, 1 skipped | 20 | nightly, proposed |
| `org-subject-alerts` | tour line gone | 2 green | 6 | **PR, proposed** |
| `organization-record` | follows the page | 1 green | 16 | **PR, proposed** |
| `organization-record-users` | follows the page | 1 green | 15 | nightly, proposed |
| `organizations-board` | follows the page | 1 green | 10 | nightly, proposed |
| `pam` | tour no longer covers the tab | 1 green | 6 | nightly, proposed |
| `partner-sending-domains` | clears its used-up daily limit (5 new domains) | 3 green | 19 | PR today |
| `partner-settings-save-model` | signed-in context from the shared function | 6 green | 23 | **PR, proposed** |
| `patch-advisories-admin` | one helper for the platform admin flag, with a lock | 3 green | 8 | nightly, proposed |
| `patch-broken-install` | seed removes what an earlier run left | 4 green | 15 | nightly, proposed |
| `patch-held-versions` | tour line gone | 2 green | 10 | nightly, proposed |
| `portal-lifecycle` * | was green, nothing changed | 3 green | 10 | nightly, proposed |
| `portal-visibility` | nothing | 3 green | 7 | PR today |
| `printer-supplies` | shared SQL helper | 1 green | 4 | nightly, proposed |
| `quote-contract-proposal` | follows the page | 1 green | 25 | **PR, proposed** |
| `remote-desktop-browser` | mocked routes also match with `?orgId=` | 4 green | 10 | nightly, proposed |
| `report-series` | tour line gone | 1 green | 7 | nightly, proposed |
| `schedule-script` | tour line gone | 4 green | 46 | nightly, proposed |
| `script-cancel` | names its organization | 1 green | 9 | nightly, proposed |
| `sites-reachability` | finds its devices by search; the check for reasons against a move and the exact text are back | 11 green | 38 | nightly, proposed |
| `software-inventory-bulk` | organization set before the page loads | 1 green | 16 | nightly, proposed |
| `software_deploy_ui` | tour line gone | 1 green | 5 | **PR, proposed** |
| `software_inventory_remove` | shared SQL helper, organization set before the page loads | 4 green | 31 | nightly, proposed |
| `suggested-fixes` | seed fits a partner with several organizations | 5 green | 19 | nightly, proposed |
| `tenant-isolation` | hands its worker's session on | 6 green | 44 | nightly today |
| `third_party_catalog` | one helper for the platform admin flag, with a lock | 3 green | 14 | nightly, proposed |
| `ticket-import` | tour line gone | 2 green | 43 | nightly, proposed |
| `ticket-merge` | tour line gone | 1 green | 18 | nightly, proposed |
| `tickets` | follows the page | 2 green | 24 | **PR, proposed** |
| `topology-ai` * | was red. Tools are offered without their prefix now; a provider failure ends as "Partial answer"; clears its hourly limit; holds the lock on the mock model | 4 green | 39 | nightly, proposed |
| `topology-baseline` * | was green, nothing changed. Own config, built web server | 6 green | 14 | PR today (own job) |
| `topology-operations` * | was red. 2 tests skip where the server asks for a second factor; green in a run of their own with `ENABLE_2FA=false` (4 of 4) | 2 green, 2 skipped | 28 | nightly, proposed |
| `topology-performance` * | was red: the map was never drawn, the run waited until its time was over. Own config, built web server, recorded only, no budgets checked here | 4 green | 190 | by hand, reference host |
| `topology-physical` * | was green, nothing changed | 3 green | 21 | nightly, proposed |
| `topology-worker` * | was green, nothing changed. Own config, built web server | 8 green | 20 | PR today (own job) |
| `trust-center` | own organization | 1 green | 11 | nightly, proposed |
| `trust-center-embed` | own organization | 1 green | 8 | nightly, proposed |
| `trust-center-frameworks` | waits until Save is switched off again | 1 green | 11 | nightly, proposed |
| `trust-center-gated` | own organization | 1 green | 25 | nightly, proposed |
| `trust-center-portal-edit` | own organization | 1 green | 22 | nightly, proposed |
| `vulnerabilities` | opens its finding again before each test | 4 green | 21 | nightly, proposed |
| `wisp-home` | 2 need Wisp: green in a run of their own with Wisp on (5 of 5) | 3 green, 2 skipped | 7 | nightly, proposed |
| `wisp-working-set` | needs Wisp. With Wisp on: **red at the last step**, which needs a live model; all steps before it pass | 1 skipped | 0 | by hand, live model |

## Lines for the workflow

### For every pull request: `.github/workflows/ci.yml`, job `portal-dev-e2e`

Measured on a fresh stack that nobody had opened, with the settings of CI and only that job's own `.env`: **53 of 53 tests green, no retry, 5.0 minutes.** It needs nothing the job does not have. The four specs that run there today are in the list.

| Covers | Specs |
|---|---|
| sign-in | `login` |
| devices list | `devices-list` |
| device record | `device-record-groups`, `device-hardware-health` |
| tickets | `tickets` |
| invoice, proposal | `document-renderer`, `quote-contract-proposal` |
| organization | `organization-record` |
| policy | `config-policy-create`, `config-policy-applies-to` |
| alert | `alerts-filter`, `org-subject-alerts` |
| deployment | `software_deploy_ui` |
| settings | `partner-settings-save-model` |
| there today | `multi-currency`, `portal-visibility`, `ai-agents`, `partner-sending-domains` |

1. Step "Run the portal hydration specs" (line 6010). Keep the name, a contract test reads it. Replace `run:` by:

```yaml
        run: ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts test -- tests/login.spec.ts tests/devices-list.spec.ts tests/device-record-groups.spec.ts tests/device-hardware-health.spec.ts tests/tickets.spec.ts tests/document-renderer.spec.ts tests/quote-contract-proposal.spec.ts tests/organization-record.spec.ts tests/config-policy-create.spec.ts tests/config-policy-applies-to.spec.ts tests/alerts-filter.spec.ts tests/org-subject-alerts.spec.ts tests/software_deploy_ui.spec.ts tests/partner-settings-save-model.spec.ts tests/multi-currency.spec.ts tests/portal-visibility.spec.ts tests/ai-agents.spec.ts tests/partner-sending-domains.spec.ts --workers=2
```

   `--workers=2` matters. With four workers and the shorter time limits of before, 6 of these tests were red and 3 passed only at a second try, because the dev server builds each page at its first visit.

2. The comment above it says that `quote-contract-proposal.spec.ts` is left out because of a known failure. It passes now. Replace these six lines

```yaml
      # `quote-contract-proposal.spec.ts` is the only other `waitForHydration`
      # caller and is EXCLUDED on purpose: it has a known, unrelated
      # pre-existing failure earlier in the WEB flow (AuthOverlay /
      # session-expired on the contracts tab) and never gets as far as its
      # portal step. Add it here once that is fixed.
```

   by

```yaml
      # The other specs are the pull request set: one or two for each main page.
      # All specs run at night (e2e-nightly.yml). Two workers: the dev server
      # builds each page at its first visit, and four workers wait for it too long.
```

3. Step "Run the WebAuthn approval specs" (line 6046): no change.

### Every night: a new file `.github/workflows/e2e-nightly.yml`

Modelled on `tenant-isolation-e2e.yml`. **Checked:** it parses, and its commands ran here one by one. **Not checked:** the file as a workflow, on a runner. All specs took 17 to 18 minutes here; a runner may be slower, so the limit is 75 minutes.

```yaml
# Every browser test, once a night on main, or on demand:
#   gh workflow run e2e-nightly.yml -f ref=<branch>
# Not a part of the PR merge gate. The pull request set runs in ci.yml (portal-dev-e2e).
name: Browser Tests Nightly

on:
  schedule:
    - cron: '23 2 * * *'
  workflow_dispatch:
    inputs:
      ref:
        description: Commit, tag or branch to test
        required: true
        default: main

concurrency:
  group: ${{ github.workflow }}-${{ github.event.inputs.ref || github.ref }}
  cancel-in-progress: true

env:
  PNPM_VERSION: '10.34.5'

permissions:
  contents: read

jobs:
  browser-tests:
    name: Browser Tests Nightly
    runs-on: ubuntu-latest
    timeout-minutes: 75
    steps:
      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          ref: ${{ github.event.inputs.ref || github.sha }}
          persist-credentials: false

      - name: Record the commit under test
        run: echo "### Browser tests at $(git rev-parse HEAD)" >> "$GITHUB_STEP_SUMMARY"

      - name: Setup pnpm
        uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
        with:
          version: ${{ env.PNPM_VERSION }}

      - name: Setup Node.js
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
        with:
          node-version-file: .node-version

      # Throwaway values for an ephemeral CI stack; same shape as ci.yml's
      # portal-dev-e2e job. No real credentials.
      - name: Create .env for the dev stack
        run: |
          cat > .env <<'ENVEOF'
          BREEZE_VERSION=ci-e2e-nightly
          POSTGRES_USER=breeze
          POSTGRES_PASSWORD=breeze
          POSTGRES_DB=breeze
          REDIS_PASSWORD=ci-e2e-nightly-redis-pw
          JWT_SECRET=ci-e2e-nightly-k7x9Qm4pR2vL8nW5jT3yF6hB0cA1dE4gI7
          PARTNER_API_CURSOR_SIGNING_KEY=nJ4B7uS2xielQGyxLoBLcPCPey5FyilPeVQbGL10CDo=
          AGENT_ENROLLMENT_SECRET=ci-e2e-nightly-agent-enrollment-Hy4Bz9Mp2Wq6
          APP_ENCRYPTION_KEY=e9367714341ea19491ff7cd095d1a97e15ae3f7962416723ecfb29a89ed71eb9
          MFA_ENCRYPTION_KEY=e86f8b88f2c058d428de55c4abec1b50a3cd960a7205dffdb65be8130abbb777
          ENROLLMENT_KEY_PEPPER=ci-e2e-nightly-enrollment-pepper-Hy4Bz9Mp2W
          MFA_RECOVERY_CODE_PEPPER=ci-e2e-nightly-mfa-recovery-pepper-Nq8Zx2
          TURN_SECRET=ci-e2e-nightly-turn-secret
          EVENT_PERMISSION_EPOCH_MODE=compat
          REMOTE_ACCESS_ADMISSION_MODE=open
          REMOTE_WS_AUTH_MODE=post_upgrade
          REMOTE_WS_REDIS_TOPOLOGY=standalone-single-primary
          FORCE_HTTPS=false
          BREEZE_WORKSPACE_ENABLED=false
          BREEZE_AI_AGENTS_ENABLED=true
          AI_OPERATOR_TASKS_ENABLED=true
          AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED=true
          MFA_FORCE_FOR_PARTNER_ADMIN=false
          EMAIL_DOMAINS_PROVIDER=fake
          E2E_MODE=true
          AI_OPERATOR_RECIPE_IDENTITY_OFFBOARDING_ENABLED=true
          AI_OPERATOR_RECIPE_IDENTITY_ONBOARDING_ENABLED=true
          MCP_OAUTH_ENABLED=true
          ANTHROPIC_API_KEY=sk-ant-placeholder-e2e-not-a-key
          MCP_LLM_PROVIDER=openai-compatible
          MCP_LLM_BASE_URL=http://mock-llm:8080/v1
          MCP_LLM_API_KEY=e2e-mock-key
          MCP_LLM_MODEL=e2e-mock-model
          MCP_LLM_PRICE_INPUT_PER_M_USD=0
          MCP_LLM_PRICE_OUTPUT_PER_M_USD=0
          BREEZE_API_IMAGE_REF=ghcr.io/lanternops/breeze/api:latest
          BREEZE_WEB_IMAGE_REF=ghcr.io/lanternops/breeze/web:latest
          BREEZE_PORTAL_IMAGE_REF=ghcr.io/lanternops/breeze/portal:latest
          BREEZE_BINARIES_IMAGE_REF=ghcr.io/lanternops/breeze/binaries:latest
          CADDY_IMAGE_REF=caddy:2-alpine
          POSTGRES_IMAGE_REF=pgvector/pgvector:pg16
          REDIS_IMAGE_REF=redis:8-alpine
          COTURN_IMAGE_REF=coturn/coturn:4-alpine
          ENVEOF

      - name: Install e2e-tests dependencies
        working-directory: e2e-tests
        run: npm ci

      - name: Install Chromium
        uses: ./.github/actions/install-chromium
        with:
          working-directory: e2e-tests

      - name: Bring up the dev-mode stack
        run: ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts up --rebuild

      # The mock model first: an API that cannot reach it at its start has no chat model.
      - name: Add the mock model
        run: |
          cat > /tmp/compose.sh <<'EOF'
          exec docker compose -p "$(jq -er .project .breeze-stack.json)" --env-file .env --env-file .env.stack \
            -f docker-compose.yml -f docker-compose.override.yml.dev -f docker-compose.override.yml.worktree \
            -f docker-compose.override.yml.topology-ai-e2e "$@"
          EOF
          bash /tmp/compose.sh up -d --no-deps mock-llm
          bash /tmp/compose.sh up -d --no-deps --wait api

      - name: Run all browser tests
        env:
          E2E_MACOS_DEVICE_ID: 42fc7de0-48f5-48f2-846b-6dd95924baf9
        run: ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts test -- --workers=2

      # Playwright empties its output folders at each start.
      - name: Keep the report of the first run
        if: failure()
        run: |
          mkdir -p nightly-report
          cp -r e2e-tests/playwright-report e2e-tests/test-results nightly-report/ || true

      # Two of its tests arm a measurement. With a second factor on, the server asks the admin for one they do not have.
      - name: Run the topology operations spec without a second factor
        if: ${{ !cancelled() }}
        run: |
          ENABLE_2FA=false bash /tmp/compose.sh up -d --no-deps --wait api
          ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts test -- tests/topology-operations.spec.ts --workers=1

      # Last, because it starts the API and the proxy again. Without a domain the API refuses the tunnel origin.
      - name: Run the tunnel origin spec
        if: ${{ !cancelled() }}
        run: |
          echo 'BREEZE_DOMAIN=breeze.example.com' >> .env
          ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts test -- -c playwright.tunnel-origin.config.ts --project=chromium

      - name: Upload Playwright report
        if: failure()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7
        with:
          name: e2e-nightly-playwright-report
          path: |
            nightly-report
            e2e-tests/playwright-report
            e2e-tests/test-results
          retention-days: 7
          if-no-files-found: ignore

      - name: Container logs on failure
        if: failure()
        run: |
          for c in $(docker ps -aq); do
            echo "===== $(docker inspect -f '{{ .Name }}' "${c}") ====="
            docker logs --tail 200 "${c}" 2>&1 || true
          done

      - name: Teardown
        if: always()
        run: |
          if [ -f .env.stack ]; then
            ./e2e-tests/node_modules/.bin/tsx scripts/dev/wt-stack/cli.ts down || true
          fi
```

What the nightly run does not cover: the Wisp specs (they need `IS_HOSTED=true`, `BREEZE_WISP_ENABLED=true`, a grant made with `e2e-tests/wisp-eval/sh/setup.sh`, and for the last step a live model), the printer test (`E2E_SNMP_FIXTURE`) and `topology-performance` (a reference host). `tenant-isolation` then runs in both nightly files; its own workflow also runs for pull requests that touch its files, so keep it.

## The pages are wrong, the specs are right (nothing changed)

All looked up again in the code of this base.

1. **The reattach dialog cannot be sent in a window 720 px high.** `ReattachDeviceDialog.tsx:42` and `AssignParkedDeviceDialog.tsx:324` have no scrolling: heading and buttons lie outside the window. `device-reattach`, `test.fail`.
2. **A network device without SNMP shows the heading "OIDs" with nothing under it.** `OidTable.tsx` says "not configured" only when `collection` is null; `apps/api/src/routes/monitoring.ts:350` never sends null. `network-device-truth`, `test.fail`.
3. **A manual asset has no Edit button in the Devices list.** `DevicesPage.tsx:2022` gives no handler for it, though `deviceActions.ts` defines the button.
4. **The Source column of the Devices list is not translated** (`deviceColumns.tsx:246`).
5. **After an error of the model provider, "Explain" on the map looks busy for minutes.** With HTTP 500 the Agent SDK tried about 11 times in about 3 minutes, and the panel showed only "Stop". Seen with the mock model.
6. **Deleting a device can meet a deadlock.** Twice a test that deleted or wrote a device in the database met the background job for the map (`breeze_detach_topology_inventory_binding`). Postgres ended one of the two. Our tests try again; whether the API does for a person's delete, I did not check.
7. Smaller: Delete on one manual asset asks the question for several, without its name. The message with an invite link covers the row's open menu (`Toast.tsx`). The address of a trust page is shown before it is published (`TrustStatusCard.tsx:186`).

## Deviations

1. **A change in how tests share a session.** A test used to hand its whole browser storage to the next one of its worker, also the organization in view and the language. It now hands on only the cookies. A lost session is noticed and replaced (`auth-state.ts`, `fixtures.ts`). Without both, two full runs in a row were not possible.
2. Specs that share one thing on the stack (the platform admin flag, the mock model) wait for each other through a lock file (`helpers/specLock.ts`).
3. Two specs clear their own used-up limits in Redis (10 investigations an hour, 5 new sending domains a day). Otherwise a second run on the same stack is refused.
4. In CI a test has 60 seconds instead of 30, an expectation and a click 20 instead of 10. A fresh dev server needs them.
5. The two full runs were made before the last two commits. Those touch the session check (only for a host that Node cannot find) and the performance run. After them: 32 of 32 tests of six normal specs, 6 of 6 tunnel tests, 4 of 4 performance tests.
6. About 13 specs still have a small SQL helper of their own. They write no devices, so I left them.
7. The tunnel spec ran in Chromium, not in Firefox, which was not installed. Node was 22.24.0, the pin is 22.23.4. The API image was built from a changed copy of its Dockerfile, outside the repository.

## Checks

| Check | Result |
|---|---|
| Each third alone, then the nine others | all green after repair |
| All together, two workers, twice in a row on one stack | 229 as expected and 7 skipped, both times, 0 red |
| `topology-operations` with `ENABLE_2FA=false` | 4 of 4 |
| `wisp-home` and `wisp-working-set` with Wisp on | 5 of 6, the last step needs a live model |
| `network-proxy-tunnel-origin` | 6 of 6 |
| `topology-baseline`, `topology-worker` against the built web server | 14 of 14 |
| `topology-performance`, 2 samples per size, recorded only | 4 of 4 |
| The proposed set for pull requests, fresh stack | 53 of 53 in 5.0 minutes |
| Unit tests in `e2e-tests` | 8 of 8 files, 75 tests |
| Web tests that read files from disk | 224 of 225 files. The red one is red on the base too, see "Lines for files of others" |
| API tests that read `e2e-tests` from disk | 3 of 3 files, 21 tests |
| Tests of the workflow scripts that name `e2e-tests` | 8 of 8 files, 900 tests |
| `npx astro check` in `apps/web` | 7,165 files, 0 errors |
| `tsc` in `e2e-tests` | 2 errors, both there before (`topologyFixtures.ts` of `apps/web`, `topologyWorkerFixture.ts:34`) |
| `pnpm pre-pr` | 78 of 79. The Go linter could not run without `pcap.h`; with that header installed and run alone it reports 0 issues |
| API, contract and integration tests of changed routes | not run, no route or service is changed |

One reviewer read the finished difference: 11 points, 9 fixed. One was ruled out by the runs. One stays on purpose: two tests of `topology-operations` skip on a normal stack, and the nightly run covers them.

## What was seen red

- **First full run:** `ai-chat-model-picker` (expected its model first in the list), `flows-editor` (signed out: a page load had cut off the renewal of the session), `sites-reachability` (its device was on the second page), `topology-ai` (hourly limit).
- **Second full run on the same stack:** `ai-agents` (no kind of agent left), `device-record-groups` (deadlock), `partner-sending-domains` (daily limit), `trust-center-frameworks` and `vulnerabilities` (organization in view left by another test).
- **On a fresh stack:** `document-renderer`, the density check: the page was still loading between the two pictures. The new check was seen red with a paper that does follow the density.
- `topology-ai`: tool names have no prefix now, and a provider failure ends as "Partial answer".
- `topology-operations`: 403, a second factor is asked.
- `topology-performance`: no map, "Could not load this site". Then its health read was counted as a write.
- `network-proxy-tunnel-origin`: my new session check could not reach `app.localhost`. Repaired.
- Session repair: a test with a used-up session is red without it and green with it.
- Both `test.fail()` tests: each fails at the line of its fault.

## To look at in a browser

1. Window 1280 × 720. Data: a device with a reinstall candidate (banner "possible replacement"). Open Reattach: heading and buttons are cut off. The same from "Assign" on a parked device with a candidate; that one is only read, not seen.
2. Data: a switch without SNMP. Monitoring tab: the "OIDs" section is empty.
3. Data: one manual asset. Devices, segment Manual: no Edit in the row or its menu.
4. Data: one manual and one scanned asset. Language German, Source column on: the words are not translated.
5. Data: an organization without members, a server without mail. Organization > Users > Invite user, then open the menu of the new row at 1280 × 720: the message covers it.
6. Data: Wisp on with a live model, an active grant, a ticket, a device not linked yet. Ask Wisp to read the device: it appears under "Recent".

## Decisions for the owner

1. **Should the pull request set block a merge?** The job `portal-dev-e2e` has `continue-on-error: true`, so a red test stops nobody today. Recommendation: add the specs now, watch them for two weeks, then remove that line.
2. **Who hears of a red night?** Recommendation: whoever reads the other nightly runs. If nobody does, these specs grow old again.
3. **Repair the reattach dialog and the OIDs section before the release?** Recommendation: the dialog yes, it is one line in two files. The OIDs section can wait.
4. **Should `DeferredToolPlaceholder` reach customers' own models?** The gateway still passes it on. Recommendation: drop it there. The mock called it and the connection test failed; I have not seen a real model do so.

## Lines for files of others

**Red on the base, blocks a pull request**

- `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`: `keyUsage.test.ts` wants a marker before a key that is chosen at run time: `t(/* i18n-dynamic */ stillOpen ? …)`. Not tried.

**Pages and API**

- `ReattachDeviceDialog.tsx:42`, `AssignParkedDeviceDialog.tsx:324`: `className="p-6 max-h-[90vh] overflow-y-auto"`. Then remove `test.fail` in `device-reattach.spec.ts`; the test goes red by itself when the page is right.
- `OidTable.tsx`: show "not configured" also when there is no SNMP device. Then remove `test.fail` in `network-device-truth.spec.ts`.
- `DevicesPage.tsx`, after the loop at 2022: `listV2Handlers.edit = async ([row]) => handleSelectDevice(deviceRowToLegacyDevice(row));`
- `TopologyExplanationPanel.tsx:101`: the test id `topology-explain-partial` stands for two states, "Partial answer" and "evidence changed". Give the second one its own.
- `apps/api/src/db/seedE2eFixtures.ts:119`: add `.orderBy(organizations.createdAt)` before `.limit(1)`. After `tenant-isolation` it can take another partner's organization.
- `devicesDialogHash.ts:4`: the comment still names `list=classic`.
- `docker-compose.override.yml.topology-ai-e2e`: let `api` depend on `mock-llm`. An API that starts first has no chat model, and a later start does not repair it.

**Missing test ids.** The specs use the nearest thing there is.

- `ProfilePage.tsx`, password for a passkey: `passkey-password`. `Toast.tsx`, close button: `toast-dismiss`.
- `TicketFocusHeader.tsx:247`, option: `data-core-status={coreStatus}`.
- `CommandPalette.tsx`: `palette-input`, `palette-row`, `palette-dialog`.
- `FeatureTabShell.tsx`, Save: `feature-tab-save`. `BreezeDefaultsPage.tsx:173`: ``breeze-defaults-create-${f.featureType}``.
- `InheritanceDrilldown.tsx:143`: ``partner-settings-drilldown-link-${row.orgId}``.
- Without a proposed name: head of the "Origin" column of the script list, the Source cell of the Devices list, "Add package" and "Bulk deploy" in `SoftwareCatalog.tsx`, the fields of `AddPackageModal.tsx`, `VariableInput.tsx`, the checkbox in `DeviceGroupsPage.tsx`, the parameter fields of a script.

**Documentation**

- `docs/agents/testing.md`: one line that the browser tests run at night, once the workflow exists. `e2e-tests/README.md` is up to date. `apps/docs`: nothing.

## Release note

None. Only tests are changed.

## Pull request text

test(e2e): the browser tests follow the pages and run together on one stack

Refs #14905

Most browser tests run in no pull request, so many had turned red without anybody seeing it. They follow the pages of today again, and they can run together and repeatedly on one stack.

- **One way for each shared thing.** The fixtures switch the product tour off for every spec. The sign-in form, a spec's own signed-in context, the platform admin flag and the organization of a trust page each have one helper.
- **No spec depends on the one before it.** A test hands on its session, but no longer the organization in view or the language. Specs remove what they make, clear the limits they use up and wait for each other where they share the mock model.
- **Nine more specs checked.** Three were red: `topology-ai`, `topology-operations` and `topology-performance`.
- **Two tests are expected to fail** until their pages are right: the reattach dialog has no scrolling in a low window, and a network device without SNMP shows an empty "OIDs" section. Each turns red by itself when its page is repaired.

Tested on a seeded stack with two workers, twice in a row: 229 tests as expected, 7 skipped for missing settings, none red. Only files under `e2e-tests/` change.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjiKnGBirArxgzde1S

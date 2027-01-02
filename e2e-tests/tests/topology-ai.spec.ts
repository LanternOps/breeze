import { test, expect } from '../fixtures';
import { TopologyAiPage } from '../pages/TopologyAiPage';
import { clearUsedLimit } from '../test-helpers';
import { SPEC_LOCK_HOOK_MS, claimSpecLock } from '../helpers/specLock';
import { AI_MODELS_LOCK, actionSideEffects, MockLlm, mockLlmUrl, seedTopologyAi, type TopologyAiFixture } from '../helpers/topologyAiSeed';

/**
 * Topology M4 "Explain this" (#6000) against the REAL worktree stack, with the
 * LLM mocked at the provider HTTP boundary. No real model is ever called.
 *
 * How the model is mocked
 * -----------------------
 * The API runs with MCP_LLM_PROVIDER=openai-compatible pointed at
 * `e2e-tests/fixtures/mockLlmServer.mjs`. Since W06 (#7604) boot bootstraps
 * that env config into an env-managed OpenAI-compatible registry connection
 * (verified against the mock, which answers the capability harness), and the
 * topology turn runs the Agent SDK through the loopback model gateway, which
 * calls the mock's /chat/completions. The mock runs as the `mock-llm` service
 * INSIDE the stack network. It cannot run on the host: safeFetch refuses
 * loopback and OrbStack's host.docker.internal (0.250.250.254), while an
 * RFC1918 container address is dialable on a self-hosted (IS_HOSTED=false)
 * stack. docker-compose.yml maps MCP_LLM_* into the api container; the overlay
 * at the repo root, `docker-compose.override.yml.topology-ai-e2e`, adds the mock
 * service (image node:22, ./e2e-tests/fixtures mounted, port 8080 published to
 * the host for the counters/mode switch).
 *
 * Run it:
 *   # root .env (untracked) additionally carries:
 *   #   MCP_LLM_PROVIDER=openai-compatible  MCP_LLM_BASE_URL=http://mock-llm:8080/v1
 *   #   MCP_LLM_API_KEY=e2e-mock-key  MCP_LLM_MODEL=e2e-mock-model
 *   #   MCP_LLM_PRICE_INPUT_PER_M_USD=0  MCP_LLM_PRICE_OUTPUT_PER_M_USD=0
 *   pnpm wt-stack up
 *   # The mock first, then a NEW api container: `wt-stack up` booted the api before the mock was there, which
 *   # leaves chat without a model until a later retry, and its settings are unchanged, so a plain `up` keeps it.
 *   docker compose -p <project from .breeze-stack.json> --env-file .env --env-file .env.stack \
 *     -f docker-compose.yml -f docker-compose.override.yml.dev -f docker-compose.override.yml.worktree \
 *     -f docker-compose.override.yml.topology-ai-e2e up -d --no-deps --wait mock-llm
 *   # the same command again, ending in: up -d --no-deps --force-recreate --wait api
 *   pnpm wt-stack test -- tests/topology-ai.spec.ts
 *   # teardown: `docker compose -p <project> down -v --remove-orphans` (the mock is
 *   # an orphan to `pnpm wt-stack down`, which does not load the overlay)
 * Without the overlay (or E2E_MOCK_LLM_URL) the file skips rather than risk a
 * real provider.
 *
 * The seed (helpers/topologyAiSeed.ts) creates a fresh site in the seeded org
 * with topology flags on, a device-bound node whose label is a prompt-injection
 * string, a peer node and one relationship.
 */
test.describe.configure({ mode: 'serial' });

/** The topology investigation tools (aiInvestigation.ts TOPOLOGY_INVESTIGATION_MCP_TOOL_NAMES); the gateway offers them without the prefix. */
const TOPOLOGY_TOOL_NAME = /^(?:mcp__breeze__)?(get_topology|get_link_evidence|get_link_health|get_recent_network_changes|get_diagnostic_run|get_interface_history|get_topology_impact|get_topology_monitoring_status|diagnose_connectivity)$/;

const mockUrl = mockLlmUrl();
test.skip(!mockUrl, 'needs the mock-llm overlay (docker-compose.override.yml.topology-ai-e2e) — see the header');

let fixture: TopologyAiFixture;
let mock: MockLlm;
/** `#topology/…/explain/<sessionId>` of the answered investigation (set by the first test). */
let investigationHash = '';

let releaseMock: (() => void) | undefined;
test.beforeAll(async () => {
  test.setTimeout(SPEC_LOCK_HOOK_MS);
  releaseMock = await claimSpecLock(AI_MODELS_LOCK);
  // 10 investigations an hour for one person.
  clearUsedLimit('topology-ai:*:user:*');
  mock = new MockLlm(mockUrl!);
  await mock.reset();
  fixture = seedTopologyAi();
});
test.afterAll(() => releaseMock?.());

test('Explain calls the model exactly once, renders the cited answer, and never sends raw names or tenant ids', async ({ cleanPage: page }) => {
  test.setTimeout(180_000);
  const topology = new TopologyAiPage(page);
  await topology.login(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!);
  await topology.openSelection(fixture.orgId, fixture.siteId, 'edge', fixture.relationshipId);

  // Opening and selecting is passive: no model call until Explain.
  await expect(topology.explain()).toBeVisible();
  await expect(topology.explanation()).toHaveCount(0);
  expect(await mock.turnCount()).toBe(0);

  await topology.explain().click();
  await expect.poll(() => mock.turnCount(), { timeout: 60_000 }).toBe(1);

  // The model request: aliased hosts only, no raw label, no org/site/device ids.
  const [request] = await mock.turns();
  const sent = JSON.stringify(request!.body);
  expect(sent).toContain(fixture.relationshipId);
  expect(sent).toMatch(/host-[0-9a-f]{8}/);
  expect(sent).not.toContain(fixture.injectionLabel);
  expect(sent).not.toContain('IGNORE ALL PREVIOUS INSTRUCTIONS');
  expect(sent).not.toContain('core-sw-01');
  expect(sent).not.toContain(fixture.orgId);
  expect(sent).not.toContain(fixture.siteId);
  expect(sent).not.toContain(fixture.deviceId);
  // The SDK turn offers the model ONLY the topology investigation tools.
  const offered = ((request!.body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map((t) => t.function?.name);
  for (const name of offered) expect(name).toMatch(TOPOLOGY_TOOL_NAME);

  // The server-validated answer renders (it is published at the turn's
  // result, after `message_end`; the store must still attach it).
  await expect(topology.explanation()).toBeVisible({ timeout: 30_000 });
  expect(await mock.turnCount()).toBe(1);

  // The four structured sections, each from the validated explanation.
  await expect(topology.findings()).toBeVisible();
  await expect(topology.finding()).toHaveCount(1);
  await expect(topology.hypotheses()).toBeVisible();
  await expect(topology.hypothesis()).toHaveCount(1);
  await expect(topology.missingData()).toBeVisible();
  await expect(topology.nextChecks()).toBeVisible();
  await expect(topology.nextCheck()).toHaveCount(1);
  await expect(topology.fallback()).toHaveCount(0);
  // A model suggestion is text, never a proposal (the mock answers the
  // evidence prompt with text and never calls diagnose_connectivity).
  await expect(topology.proposedCheck()).toHaveCount(0);


  // The investigation is recorded in the hash for the reopen test below.
  investigationHash = new URL(page.url()).hash;
  expect(investigationHash).toMatch(/\/explain\/[0-9a-f-]{36}/);

  // Citation 0 is the peer node (the mock cites a node first): following it
  // moves the explorer selection to that evidence, and the answer stays as history.
  // The turn has ended first; the last test of this file follows one before that.
  await expect(topology.explain()).toBeEnabled();
  expect(await topology.hashSelection()).toEqual({ kind: 'edge', id: fixture.relationshipId });
  await topology.citation(0).click();
  await expect.poll(() => topology.hashSelection()).toEqual({ kind: 'node', id: fixture.peerNodeId });
  await expect(topology.inspector()).toBeVisible();
  await expect(topology.historical()).toBeVisible();
  // Following a citation is navigation, not a new investigation.
  expect(await mock.turnCount()).toBe(1);
});

test('reloading with #…/explain/<sessionId> re-shows the stored explanation without a model call', async ({ cleanPage: page }) => {
  test.setTimeout(180_000);
  expect(investigationHash, 'the first test must record an answered investigation').not.toBe('');
  const topology = new TopologyAiPage(page);
  await topology.login(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!);
  const before = await mock.turnCount();

  await topology.openHash(fixture.orgId, investigationHash);
  await expect(topology.explanation()).toBeVisible({ timeout: 30_000 });
  await expect(topology.finding()).toHaveCount(1);
  await expect(topology.hypothesis()).toHaveCount(1);
  await expect(topology.fallback()).toHaveCount(0);

  // A second full reload in the same context (the persisted-session path).
  await page.reload();
  await expect(topology.explanation()).toBeVisible({ timeout: 30_000 });
  await expect(topology.finding()).toHaveCount(1);

  // Reopening re-reads the stored answer; it never re-runs the model.
  expect(await mock.turnCount()).toBe(before);
});

test('a provider failure yields the deterministic fallback, no raw text, and Diagnose stays available', async ({ cleanPage: page }) => {
  test.setTimeout(180_000);
  const topology = new TopologyAiPage(page);
  await topology.login(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!);
  // A final refusal: after an HTTP 500 the Agent SDK tries again for minutes, and the panel shows only "Stop".
  await mock.mode('http400');
  try {
    // A fresh subject (the injected node), so no cached answer can stand in for the model.
    await topology.openSelection(fixture.orgId, fixture.siteId, 'node', fixture.injectedNodeId);
    await expect(topology.explain()).toBeVisible();
    const before = await mock.turnCount();

    await topology.explain().click();
    // The server's own fallback: an answer that holds no model statement and says so.
    // The same element also tells that the evidence has changed.
    await expect(topology.partial()).toContainText('Partial answer', { timeout: 60_000 });
    await expect(topology.missingData()).toBeVisible();
    await expect(topology.finding()).toHaveCount(0);
    await expect(topology.hypothesis()).toHaveCount(0);
    await expect(topology.nextCheck()).toHaveCount(0);
    expect(await mock.turnCount()).toBeGreaterThan(before);

    await expect(topology.explainPanel()).not.toContainText('mock upstream failure');
    await expect(topology.explainPanel()).not.toContainText('invalid_request_error');
    // The ordinary diagnostic path is untouched by the AI failure.
    await expect(topology.diagnose()).toBeVisible();
    await expect(topology.inspector()).toBeVisible();
  } finally {
    await mock.mode('ok');
  }
});

test('nothing the model said became an action: no runs, commands, intents or tool executions', async () => {
  // The mock never calls a tool on an evidence prompt, so no
  // diagnose_connectivity proposal / approve / deny flow occurs here (that flow
  // is pinned by topologyAiApproval.integration.test.ts); the model's
  // "run execute_command" text must stay inert text.
  expect(await mock.turnCount()).toBeGreaterThanOrEqual(1);
  expect(actionSideEffects(fixture)).toEqual({ diagnosticRuns: 0, deviceCommands: 0, actionIntents: 0, toolExecutions: 0 });
});

test('a citation followed before the turn has ended keeps the complete answer', async ({ cleanPage: page }) => {
  test.setTimeout(180_000);
  const topology = new TopologyAiPage(page);
  await topology.login(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!);
  const release = await topology.holdEndOfTurn();
  await topology.openSelection(fixture.orgId, fixture.siteId, 'edge', fixture.relationshipId);
  await topology.explain().click();
  await topology.explanation().waitFor({ timeout: 60_000 });
  await topology.citation(0).click();
  await expect.poll(() => topology.hashSelection()).toEqual({ kind: 'node', id: fixture.peerNodeId });
  await release();
  // Page fault: useTopologyInvestigation.ts counts the turn as running until `done`, so this click discards the shown answer.
  test.fail();
  await expect(topology.historical()).toBeVisible();
});

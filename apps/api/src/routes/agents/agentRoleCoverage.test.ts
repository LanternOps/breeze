import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const MAIN_AGENT_ONLY_TELEMETRY_ROUTES = [
  new URL('./isolationVerify.ts', import.meta.url),
  new URL('./changes.ts', import.meta.url),
  new URL('./connections.ts', import.meta.url),
  new URL('./oemUpdates.ts', import.meta.url),
  // Main-agent-only by their own guard, not by being mounted after a router
  // that registers one (routes/agents/index.ts).
  new URL('./logs.ts', import.meta.url),
  new URL('./wingetBootstrap.ts', import.meta.url),
];

describe('main-agent-only telemetry route invariant', () => {
  it.each(MAIN_AGENT_ONLY_TELEMETRY_ROUTES)('%s mounts requireAgentRole at router scope', (file) => {
    const source = readFileSync(file, 'utf8');

    expect(source).toMatch(/import\s+\{\s*requireAgentRole\s*\}/);
    expect(source).toMatch(/\.use\(\s*['"]\*['"]\s*,\s*requireAgentRole\s*\)/);
  });
});

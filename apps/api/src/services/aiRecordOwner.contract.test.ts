/**
 * Contract: an audit row an AI surface writes names its owner through `aiRecordOwner.ts`.
 *
 * The organization a chat or a partner-wide connection sits in is not whose data a call touched,
 * so a writer in these files either spreads an owner or is listed below with the reason its
 * organization is known. A new writer fails here until it does one of the two.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const FILES = [
  'services/aiAgentSdk.ts', 'services/aiAgentSdkTools.ts', 'services/scriptBuilderTools.ts', 'services/mcpTier3Lifecycle.ts',
  'services/toolSources/execute.ts', 'routes/mcpServer.ts', 'modules/mcpInvites/tools/configureDefaults.ts',
];

/** `file#action` of a writer whose organization is known without the helper. */
const KNOWN_ORG: Readonly<Record<string, string>> = {
  'services/aiAgentSdk.ts#action_intent.executed': 'the organization of the intent row',
  'services/mcpTier3Lifecycle.ts#(computed)': 'the organization of the intent row (writeMcpIntentOutcomeAudit)',
  'routes/mcpServer.ts#mcp.transport.http_sse.open': 'the key\'s own organization, else the partner',
  'modules/mcpInvites/tools/configureDefaults.ts#bootstrap.configure_defaults': 'partner-wide by definition: the partner\'s trail',
};
const OWNER = /\.\.\.(owner\b|event\.owner\b|aiSessionRecordOwner\(|\(apiKey\.orgId \? \{ orgId: apiKey\.orgId \} : aiSessionRecordOwner\(|\(flowRunId && opts\.orgId)/;

function writers(file: string): Array<{ key: string; owned: boolean }> {
  const source = readFileSync(path.join(SRC, file), 'utf8');
  return [...source.matchAll(/\b(?:writeAuditEvent|writeAuditEventAsync|writeRouteAudit|createAuditLog(?:Async)?|systemAuditSink|audit)\((?:[^{}\n]|\{\})*\{\n([\s\S]*?)\baction(?::([^\n]*)|,)/g)]
    .map(([, head, action]) => ({
      key: `${file}#${/^\s*'([^']+)'/.exec(action ?? '')?.[1] ?? '(computed)'}`,
      owned: OWNER.test(head!),
    }));
}

describe('AI audit writers name their owner', () => {
  const found = FILES.flatMap(writers);

  it('finds the writers (a broken pattern would pass everything below)', () => {
    expect(found.length).toBeGreaterThanOrEqual(11);
    expect(found.filter((writer) => writer.owned).length).toBeGreaterThanOrEqual(8);
  });

  it('every writer spreads an owner or has a stated reason', () => {
    expect(found.filter((writer) => !writer.owned && !(writer.key in KNOWN_ORG)).map((writer) => writer.key)).toEqual([]);
  });

  it('no reason outlives its writer', () => {
    const keys = new Set(found.filter((writer) => !writer.owned).map((writer) => writer.key));
    expect(Object.keys(KNOWN_ORG).filter((key) => !keys.has(key))).toEqual([]);
  });
});

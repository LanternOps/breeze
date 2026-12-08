import { describe, it, expect } from 'vitest';
import { buildHelperSystemPrompt } from './helperAiAgent';

const BASE = {
  hostname: 'host-1',
  deviceId: 'device-1',
  orgId: 'org-1',
  permissionLevel: 'basic' as const,
  osType: 'linux',
  osVersion: '6.8',
  agentVersion: '1.0.0',
};

describe('buildHelperSystemPrompt — device capabilities vs client tools', () => {
  it('introduces the assistant as Breeze Assist', () => {
    const prompt = buildHelperSystemPrompt({ ...BASE, hasClientTools: false });
    expect(prompt).toContain('You are Breeze Assist, an AI assistant');
    expect(prompt).not.toContain('Breeze Helper');
  });

  it('advertises the device-capability section for a normal (no client-tools) session', () => {
    const prompt = buildHelperSystemPrompt({ ...BASE, hasClientTools: false });
    expect(prompt).toContain('## Your Capabilities');
    // basic permission includes get_device_details → its capability line.
    expect(prompt).toContain('detailed hardware, software, and network information');
    expect(prompt).not.toContain('## Client Tools');
  });

  it('suppresses the device-capability section when the session declared client tools', () => {
    const prompt = buildHelperSystemPrompt({ ...BASE, hasClientTools: true });
    // The device toolset is unavailable to a client-tools session, so its
    // capability advertisement must be gone — no "what can you do?" mismatch.
    expect(prompt).not.toContain('## Your Capabilities');
    expect(prompt).not.toContain('detailed hardware, software, and network information');
    // The generic client-tools paragraph is still present.
    expect(prompt).toContain('## Client Tools');
    expect(prompt).toContain('client-provided tools');
    // Core rules survive.
    expect(prompt).toContain('## Important Rules');
  });
});

it('the helper prompt names the partner and forbids claiming a request was sent', () => {
  const prompt = buildHelperSystemPrompt({ ...BASE, partnerName: 'Example MSP', requestsAvailable: true });
  for (const phrase of [
    'Example MSP', 'propose_request', 'real attempt', 'asks for a person', 'wantsPerson',
    'technician', "person’s language", 'passwords', 'keys', 'codes',
  ]) expect(prompt).toContain(phrase);
  expect(prompt).toMatch(/never (say|claim) (that )?a request (was sent or exists|exists or was sent)/i);
});

it('omits proposal instructions when requests are unavailable', () => {
  const prompt = buildHelperSystemPrompt({ ...BASE, partnerName: 'Example MSP', requestsAvailable: false });
  expect(prompt).toContain('Example MSP');
  expect(prompt).not.toContain('propose_request');
  expect(prompt).not.toContain('wantsPerson');
});

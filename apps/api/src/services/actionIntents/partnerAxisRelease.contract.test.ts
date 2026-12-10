import { describe, expect, it, vi } from 'vitest';

// Contract: an approved intent whose handler needs partner-wide authority must be rebuilt
// on the requester's partner axis when the durable worker releases it
// (`PARTNER_AXIS_RELEASE_ACTIONS`). Otherwise the release rebuilds an organization-scoped
// actor with no partner org access, the handler refuses, and the approval is spent.
//
//  1. Every action that needs a partner-axis approver (`PARTNER_WIDE_EFFECT_ACTIONS`) is
//     released on the partner axis.
//  2. Every action that files an intent (tier 3) on a tool that refuses every caller without
//     full partner access (`PARTNER_WIDE_ONLY_TOOLS`) is released on the partner axis, or is
//     named in ORG_AXIS_RELEASE_KNOWN below. That list may only shrink.
//  3. Every release-list entry names a registered tool and real actions.

vi.mock('../redis', () => ({ getRedis: () => null, getRedisConnection: () => null }));

import { aiTools } from '../aiTools';
import { TIER3_ACTIONS } from '../aiGuardrails';
import { PARTNER_WIDE_ONLY_TOOLS } from '../partnerWideAccess';
import { EVERY_CALL, PARTNER_WIDE_EFFECT_ACTIONS } from './partnerWideEffect';
import { PARTNER_AXIS_RELEASE_ACTIONS, releaseActionTakesPartnerAxis } from './actorContext';

/**
 * Tier-3 actions of partner-wide-only tools that a worker release still rebuilds on the
 * organization axis. Each one fails closed at a worker release (the handler's partner-wide
 * gate refuses); an inline release under the live session succeeds. Moving one to
 * PARTNER_AXIS_RELEASE_ACTIONS needs its handler read for a partner-scope branch first.
 */
const ORG_AXIS_RELEASE_KNOWN: ReadonlyMap<string, readonly string[]> = new Map([
  ['manage_pax8_subscriptions', ['sync', 'link', 'unlink']],
  ['manage_accounting_sync', ['link_mapping', 'unlink_mapping', 'sync_mapping', 'push', 'push_bulk']],
  ['manage_ticket_inbox', ['convert', 'dismiss']],
  ['manage_ticket_response_templates', ['create', 'update', 'delete']],
  ['manage_access_reviews', ['create']],
]);

function declaredActions(toolName: string): string[] | undefined {
  const schema = aiTools.get(toolName)?.definition.input_schema as { properties?: { action?: { enum?: string[] } } } | undefined;
  return schema?.properties?.action?.enum;
}

/** The (tool, action) pairs that file an intent; `undefined` action = every call (tool tier 3). */
function intentFilingActions(toolName: string): Array<string | undefined> {
  const tool = aiTools.get(toolName);
  if (!tool) return [];
  if (tool.tier === 3) return [undefined];
  return TIER3_ACTIONS[toolName] ?? [];
}

const takesAxis = (toolName: string, action: string | undefined) =>
  releaseActionTakesPartnerAxis(toolName, action === undefined ? {} : { action });

describe('partner-axis release covers every partner-wide intent', () => {
  it('every partner-axis-approver action is released on the partner axis', () => {
    const missing: string[] = [];
    for (const [toolName, entry] of PARTNER_WIDE_EFFECT_ACTIONS) {
      if (entry === EVERY_CALL) {
        if (PARTNER_AXIS_RELEASE_ACTIONS.get(toolName) !== EVERY_CALL) missing.push(`${toolName}:*`);
        continue;
      }
      for (const action of entry) if (!takesAxis(toolName, action)) missing.push(`${toolName}:${action}`);
    }
    expect(missing).toEqual([]);
  });

  it('every intent-filing action of a partner-wide-only tool is released on the partner axis or listed as known', () => {
    const unlisted: string[] = [];
    for (const toolName of PARTNER_WIDE_ONLY_TOOLS.keys()) {
      for (const action of intentFilingActions(toolName)) {
        if (takesAxis(toolName, action)) continue;
        if (action !== undefined && ORG_AXIS_RELEASE_KNOWN.get(toolName)?.includes(action)) continue;
        unlisted.push(`${toolName}:${action ?? '*'}`);
      }
    }
    expect(unlisted).toEqual([]);
  });

  it('the known list holds only live gaps (remove an entry once it is released on the partner axis)', () => {
    const stale: string[] = [];
    for (const [toolName, actions] of ORG_AXIS_RELEASE_KNOWN) {
      const filing = intentFilingActions(toolName);
      for (const action of actions) {
        if (!PARTNER_WIDE_ONLY_TOOLS.has(toolName) || !filing.includes(action) || takesAxis(toolName, action)) {
          stale.push(`${toolName}:${action}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  it('every release-list entry names a registered tool and its declared actions', () => {
    const bad: string[] = [];
    for (const [toolName, actions] of PARTNER_AXIS_RELEASE_ACTIONS) {
      if (!aiTools.has(toolName)) { bad.push(`${toolName}: not registered`); continue; }
      if (actions === EVERY_CALL) {
        if (declaredActions(toolName)) bad.push(`${toolName}: has actions, list them`);
        continue;
      }
      const declared = declaredActions(toolName) ?? [];
      for (const action of actions) if (!declared.includes(action)) bad.push(`${toolName}:${action}: not declared`);
    }
    expect(bad).toEqual([]);
  });
});

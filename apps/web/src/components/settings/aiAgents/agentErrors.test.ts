import { describe, expect, it } from 'vitest';
import { AI_AGENT_TOOL_ALLOWLIST_MAX } from '@breeze/shared';
import { ActionError } from '@/lib/runAction';
import { agentFriendlyError, agentSaveIssuesFromError } from './agentErrors';

const t = (key: string, options?: Record<string, unknown>) =>
  options ? `${key}(${JSON.stringify(options)})` : key;

function actPrereq(missing: string[]): ActionError {
  return new ActionError('act_prerequisites_not_met', 422, 'act_prerequisites_not_met', { missing });
}

describe('agentSaveIssuesFromError', () => {
  it('names each allowlist entry the server refused (#13197)', () => {
    const err = new ActionError('unknown_tool_allowlist_entry', 400, 'unknown_tool_allowlist_entry', { unknown: ['restart_spooler', 7] });
    const seen = agentSaveIssuesFromError(err, (key, options) => `${key} ${String(options?.entry)}`);
    expect(seen).toEqual(['settings:aiAgentsPage.errors.allowlistEntryRejected restart_spooler']);
  });

  it('renders one line per rejected script id with its translated reason, keeping an unknown reason verbatim and dropping a malformed entry (#5065, #5089 review)', () => {
    const err = new ActionError('invalid_script_ids', 422, 'invalid_script_ids', {
      rejected: [
        { id: 's-1', reason: 'not_in_partner_baseline' },
        { id: 's-2', reason: 'something_new' },
        { id: 's-3' },
        'garbage',
      ],
    });
    expect(agentSaveIssuesFromError(err, t)).toEqual([
      'settings:aiAgentsPage.errors.scriptRejected({"id":"s-1","reason":"settings:aiAgentsPage.errors.scriptReject.not_in_partner_baseline"})',
      'settings:aiAgentsPage.errors.scriptRejected({"id":"s-2","reason":"something_new"})',
    ]);
  });

  it('returns null for anything that is not an ActionError with a structured body', () => {
    expect(agentSaveIssuesFromError(new Error('boom'), t)).toBeNull();
    expect(agentSaveIssuesFromError(new ActionError('other_code', 400, 'other_code', {}), t)).toBeNull();
  });

  it('maps a missing recipient to "add one" when nothing was selected', () => {
    expect(agentSaveIssuesFromError(actPrereq(['recipient']), t)).toEqual([
      'settings:aiAgentsPage.errors.actMissingRecipient',
    ]);
    expect(agentSaveIssuesFromError(actPrereq(['recipient']), t, { recipientsSelected: false })).toEqual([
      'settings:aiAgentsPage.errors.actMissingRecipient',
    ]);
  });

  it('maps a missing recipient to "the selected roles have no members" when roles WERE selected (#5048 QA)', () => {
    // The server (recipients.ts hasResolvableAgentRecipient) only counts a
    // role with at least one active member — telling the operator to "add a
    // recipient" when they already picked one sent them in circles.
    expect(agentSaveIssuesFromError(actPrereq(['recipient']), t, { recipientsSelected: true })).toEqual([
      'settings:aiAgentsPage.errors.actRecipientsUnreachable',
    ]);
  });

  it('keeps the act-eligible-tool prerequisite and unknown tokens verbatim', () => {
    expect(agentSaveIssuesFromError(actPrereq(['act_eligible_tool', 'something_new']), t, { recipientsSelected: true })).toEqual([
      'settings:aiAgentsPage.errors.actMissingTool',
      'something_new',
    ]);
  });
});

// #13113 — the API's shared zValidator 400 for a toolAllowlist over the cap:
// the array-level issue lands on the field path `toolAllowlist` itself. The
// English message is zod's and is deliberately never matched on.
const MAX = AI_AGENT_TOOL_ALLOWLIST_MAX;
const OVER = MAX + 1;
const ZOD_TOO_BIG = `Too big: expected array to have <=${MAX} items`;

function allowlistTooLong(fieldErrors: Record<string, string[]> = { toolAllowlist: [ZOD_TOO_BIG] }): ActionError {
  const body = {
    error: Object.entries(fieldErrors).map(([f, m]) => `${f}: ${m.join('; ')}`).join('; '),
    details: { formErrors: [], fieldErrors },
  };
  return new ActionError(`Tool allowlist: ${ZOD_TOO_BIG}`, 400, undefined, body);
}

const CAP_SENTENCE = `settings:aiAgentsPage.errors.toolAllowlistTooLong({"max":${MAX},"selected":${OVER}})`;

describe('toolAllowlist cap refusal (#13113)', () => {
  it('maps the 400 on the toolAllowlist field to the cap sentence with what was sent', () => {
    expect(agentSaveIssuesFromError(allowlistTooLong(), t, { toolAllowlistCount: OVER })).toEqual([CAP_SENTENCE]);
  });

  it('maps by field and count, whatever words the server used', () => {
    const err = allowlistTooLong({ toolAllowlist: ['Liste zu lang'] });
    expect(agentSaveIssuesFromError(err, t, { toolAllowlistCount: OVER })).toEqual([CAP_SENTENCE]);
  });

  it('leaves an entry-level failure (toolAllowlist.3) and an in-cap count alone', () => {
    expect(agentSaveIssuesFromError(allowlistTooLong({ 'toolAllowlist.3': ['Invalid format'] }), t, { toolAllowlistCount: OVER })).toBeNull();
    expect(agentSaveIssuesFromError(allowlistTooLong(), t, { toolAllowlistCount: MAX })).toBeNull();
    expect(agentSaveIssuesFromError(allowlistTooLong(), t)).toBeNull();
  });

  it('keeps every other field the same 400 refused, in the issues and the toast', () => {
    const err = allowlistTooLong({
      toolAllowlist: [ZOD_TOO_BIG],
      'limits.maxDevicesPerRun': ['Too small: expected number to be >=1'],
    });
    const ctx = { toolAllowlistCount: OVER };
    expect(agentSaveIssuesFromError(err, t, ctx)).toEqual([
      CAP_SENTENCE,
      'Max devices per run: Too small: expected number to be >=1',
    ]);
    expect(agentFriendlyError(t, ctx)('x', err.message, err.body)).toBe(
      `${CAP_SENTENCE} Max devices per run: Too small: expected number to be >=1`,
    );
  });

  it('gives runAction the same sentence for the toast, and keeps the code map first', () => {
    const friendly = agentFriendlyError(t, { toolAllowlistCount: OVER });
    const err = allowlistTooLong();
    expect(friendly(String((err.body as { error: string }).error), err.message, err.body)).toBe(CAP_SENTENCE);
    expect(friendly('agent_kind_exists', 'agent_kind_exists: triage', {})).toBe('settings:aiAgentsPage.errors.kindExists');
    expect(friendly('something_else', 'x', { details: { formErrors: [], fieldErrors: { name: ['Required'] } } })).toBeUndefined();
  });
});

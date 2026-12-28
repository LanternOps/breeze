/**
 * Tool Catalog W4 (#5219) Task B1 — flow run API client + locale key lists.
 *
 * Every mutation must go through `runAction` (so outcomes are toasted and
 * `{success:false}` bodies are failures), and `enableFlow` must hand the 422
 * body (validation / missing / stepId / reason) to the caller on the thrown
 * ActionError. The locale key lists are pinned to the shared const arrays,
 * because locale parity alone cannot catch a key that EVERY locale lacks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FLOW_ADMISSION_REFUSALS,
  FLOW_LIMIT_KEYS,
  FLOW_PAUSED_REASONS,
  FLOW_WEBHOOK_AUTH_FAILURES,
  FLOW_WEBHOOK_AUTH_MODES,
  FLOW_WEBHOOK_DELIVERY_STATUSES,
  FLOW_RUN_ERROR_CODES,
  FLOW_RUN_STATUSES,
  FLOW_RUN_STEP_STATUSES,
  FLOW_TRIGGER_KINDS,
  FLOW_TRIGGERED_VIA,
} from '@breeze/shared';
import en from '../../locales/en/flows.json';

const mocks = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: mocks.fetchWithAuth }));
vi.mock('../shared/Toast', () => ({ showToast: mocks.showToast }));
vi.mock('../../lib/trustProbation', () => ({ dispatchTrustDenied: vi.fn(), isTrustDenial: () => false }));

import { ActionError } from '../../lib/runAction';
import {
  cancelFlowRun,
  createFlowDraft,
  deleteFlowDraft,
  disableFlow,
  enableFlow,
  getFlowLimits,
  getFlowRun,
  getFlowRunStep,
  listFlowRuns,
  listWebhookDeliveries,
  rotateWebhookSecret,
  saveFlowLimits,
  startFlowRun,
  updateFlowDraft,
  validateFlowDraftDocument,
} from './api';
import { loadErrorFromThrown } from '../shared/states/loadError';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function lookup(path: string): unknown {
  return path.split('.').reduce<unknown>((acc, k) => (acc as Record<string, unknown>)[k], en);
}

beforeEach(() => {
  mocks.fetchWithAuth.mockReset();
  mocks.showToast.mockReset();
});

describe('flow run reads', () => {
  it('listFlowRuns pages by cursor and can leave the header organization out', async () => {
    const page = { runs: [], total: 7, newer: 2, startCursor: 'a', nextCursor: 'b' };
    mocks.fetchWithAuth.mockImplementation(async () => json(200, page));
    expect(await listFlowRuns('f1', { limit: 50, cursor: 'c' })).toEqual(page);
    expect(mocks.fetchWithAuth).toHaveBeenLastCalledWith('/flows/f1/runs?limit=50&cursor=c');
    mocks.fetchWithAuth.mockImplementation(async () => json(200, { runs: [], total: null, newer: null, startCursor: null, nextCursor: null }));
    expect(await listFlowRuns('f1', { cursor: 'c', skipCount: true })).toMatchObject({ total: null, newer: null });
    expect(mocks.fetchWithAuth).toHaveBeenLastCalledWith('/flows/f1/runs?cursor=c&skipCount=true');
    await listFlowRuns('f1', { allOrgs: true });
    expect(mocks.fetchWithAuth).toHaveBeenLastCalledWith('/flows/f1/runs', { orgIdOverride: null });
  });

  it('listFlowRuns builds the query string against /flows/:id/runs', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { runs: [], total: 0 }));
    await listFlowRuns('f1', { status: 'running', orgId: 'o1', limit: 25, offset: 50 });
    expect(mocks.fetchWithAuth).toHaveBeenCalledWith('/flows/f1/runs?status=running&orgId=o1&limit=25&offset=50');
  });

  it('getFlowRun is a body-less GET on /flows/runs/:runId', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { id: 'r1' }));
    await getFlowRun('r1');
    expect(mocks.fetchWithAuth).toHaveBeenCalledWith('/flows/runs/r1');
  });

  it('getFlowRunStep fetches one step row', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { id: 's1' }));
    await getFlowRunStep('r1', 's1');
    expect(mocks.fetchWithAuth).toHaveBeenCalledWith('/flows/runs/r1/steps/s1');
  });

  it('a failed read throws an ActionError carrying the status', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(404, { error: 'not found' }));
    await expect(getFlowRun('missing')).rejects.toMatchObject({ name: 'ActionError', status: 404 });
  });

  it('a failed read keeps the answer, so the page can show its message and tell a timeout from a fault', async () => {
    const body = { error: 'The query took too long', code: 'DB_STATEMENT_TIMEOUT' };
    mocks.fetchWithAuth.mockResolvedValue(json(503, body));
    const failed = await getFlowRun('r1').catch((err: unknown) => err);
    expect(loadErrorFromThrown(failed)).toEqual({ kind: 'timeout', message: 'The query took too long', retryable: true });
  });
});

describe('flow mutations go through runAction', () => {
  it.each([
    ['enableFlow', () => enableFlow('f1', { expectedVersion: 2, preApprovedStepIds: ['a'] }), '/flows/f1/enable', 200, { ok: true }, 'toast.enabled'],
    ['disableFlow', () => disableFlow('f1'), '/flows/f1/disable', 200, { ok: true, cancelledRuns: 0 }, 'toast.disabled'],
    ['startFlowRun', () => startFlowRun('f1', { inputs: {} }), '/flows/f1/runs', 202, { runId: 'r1', duplicate: false }, 'toast.runStarted'],
    ['cancelFlowRun', () => cancelFlowRun('r1'), '/flows/runs/r1/cancel', 200, { status: 'cancelled' }, 'toast.runCancelled'],
  ] as const)('%s', async (_name, call, url, status, body, toastKey) => {
    mocks.fetchWithAuth.mockResolvedValue(json(status, body));
    await call();
    const [calledUrl, init] = mocks.fetchWithAuth.mock.calls[0]!;
    expect(calledUrl).toBe(url);
    expect(init.method).toBe('POST');
    // The success toast is the runAction signature.
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup(toastKey), type: 'success' });
  });

  it.each(['running', 'awaiting_approval'])('a cancel answered with "%s" is announced as a request, not as done', async (status) => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { status }));
    await cancelFlowRun('r1');
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('toast.cancelRequested'), type: 'success' });
  });

  it('a 200 {success:false} body is a failure, not a green toast (runAction rule)', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { success: false, error: 'nope' }));
    await expect(disableFlow('f1')).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(mocks.showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('sends the JSON body for enable', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { ok: true }));
    await enableFlow('f1', { expectedVersion: 3, preApprovedStepIds: ['s1'] });
    expect(JSON.parse(mocks.fetchWithAuth.mock.calls[0]![1].body)).toEqual({ expectedVersion: 3, preApprovedStepIds: ['s1'] });
  });

  it('enableFlow rethrows a 422 ActionError carrying the structured body', async () => {
    const body = {
      error: 'permission_missing',
      validation: { issues: [] },
      missing: ['devices.execute'],
      stepId: 'restart',
      reason: 'four_eyes',
    };
    mocks.fetchWithAuth.mockResolvedValue(json(422, body));
    const err = await enableFlow('f1', { expectedVersion: 1, preApprovedStepIds: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.status).toBe(422);
    expect(err.body).toMatchObject({ missing: ['devices.execute'], stepId: 'restart', reason: 'four_eyes', validation: { issues: [] } });
  });
});

describe('error toasts: friendly copy and no double-reporting', () => {
  it('409 already_terminal on cancel toasts localized copy, never the raw token', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(409, { error: 'already_terminal' }));
    await expect(cancelFlowRun('r1')).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('runDetail.alreadyTerminal'), type: 'error' });
  });

  it.each([
    [403, 'delegation_scope_restricted'],
    [403, 'partner_wide_forbidden'],
    [403, 'interactive_session_required'],
    [404, 'flow_not_found'],
    [409, 'version_conflict'],
    [409, 'already_enabled'],
    [409, 'slug_unavailable'],
    [409, 'flow_conversion_not_switched'],
    [422, 'permission_missing'],
    [422, 'invalid'],
    [422, 'pre_approval_not_eligible'],
    [422, 'event_dispatch_not_durable'],
    [422, 'foreach_concurrency_not_available'],
  ])('enable %s %s is rendered inline by the dialog, so it is not toasted', async (status, code) => {
    mocks.fetchWithAuth.mockResolvedValue(json(status, { error: code }));
    await expect(enableFlow('f1', { expectedVersion: 1, preApprovedStepIds: [] })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('delete MFA_REQUIRED toasts the localized MFA sentence, never the raw code (#12498 follow-up)', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    await expect(deleteFlowDraft('f1', 1)).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
    const arg = mocks.showToast.mock.calls[0]![0] as { message: string };
    expect(arg.message).not.toContain('MFA_REQUIRED');
    expect(arg.message.toLowerCase()).toContain('multi-factor');
  });

  it('enable MFA_REQUIRED (rides code) is not toasted; an unmapped enable error still is', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    await expect(enableFlow('f1', { expectedVersion: 1, preApprovedStepIds: [] })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).not.toHaveBeenCalled();
    mocks.fetchWithAuth.mockResolvedValue(json(500, { error: 'boom_unknown' }));
    await expect(enableFlow('f1', { expectedVersion: 1, preApprovedStepIds: [] })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    [422, 'inputs_invalid'],
    [403, 'permission_missing'],
    [429, 'flow_queue_full'],
    [409, 'not_enabled'],
    [422, 'org_required'],
    [403, 'delegation_scope_restricted'],
    [403, 'interactive_user_required'],
    [403, 'org_forbidden'],
  ])('run %s %s is rendered inline by the dialog, so it is not toasted', async (status, code) => {
    mocks.fetchWithAuth.mockResolvedValue(json(status, { error: code }));
    await expect(startFlowRun('f1', { inputs: {} })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('run MFA_REQUIRED is not toasted; unknown run errors still toast', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    await expect(startFlowRun('f1', { inputs: {} })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).not.toHaveBeenCalled();
    mocks.fetchWithAuth.mockResolvedValue(json(500, { error: 'boom_unknown' }));
    await expect(startFlowRun('f1', { inputs: {} })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
  });

  it('disable and cancel failures are still toasted (no inline surface)', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(403, { error: 'delegation_scope_restricted' }));
    await expect(disableFlow('f1')).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
  });
});

describe('locale key lists match the shared const arrays', () => {
  const keys = (o: unknown) => Object.keys(o as object).sort();
  const sorted = (a: readonly string[]) => [...a].sort();

  it('runDetail.error.* covers every FLOW_RUN_ERROR_CODES', () => {
    expect(keys(en.runDetail.error)).toEqual(sorted(FLOW_RUN_ERROR_CODES));
  });
  it('runs.status.* covers every FLOW_RUN_STATUSES', () => {
    expect(keys(en.runs.status)).toEqual(sorted(FLOW_RUN_STATUSES));
  });
  it('runs.via.* covers every FLOW_TRIGGERED_VIA', () => {
    expect(keys(en.runs.via)).toEqual(sorted(FLOW_TRIGGERED_VIA));
  });
  it('runs.trigger.* covers every FLOW_TRIGGER_KINDS', () => {
    expect(keys(en.runs.trigger)).toEqual(sorted(FLOW_TRIGGER_KINDS));
  });
  it('runDetail.step.status.* covers every FLOW_RUN_STEP_STATUSES', () => {
    expect(keys(en.runDetail.step.status)).toEqual(sorted(FLOW_RUN_STEP_STATUSES));
  });
  it('status.pausedReason.* covers every FLOW_PAUSED_REASONS', () => {
    expect(keys(en.status.pausedReason)).toEqual(sorted(FLOW_PAUSED_REASONS));
  });
  it('the intent approval badge does not claim an approval happened (it shows while the step still waits)', () => {
    expect(en.runDetail.step.approval.intent).not.toMatch(/approved/i);
  });

  it('previewNotice is gone', () => {
    expect('previewNotice' in en).toBe(false);
  });
});

describe('W05 (#5220): webhook, deliveries and limits client', () => {
  it('listWebhookDeliveries builds /flows/:id/webhook-deliveries with limit and before', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { deliveries: [], identifiersHidden: true }));
    await expect(listWebhookDeliveries('f1', { limit: 50, before: '2026-10-01T00:00:00.000Z' })).resolves.toEqual({ deliveries: [], identifiersHidden: true });
    expect(mocks.fetchWithAuth).toHaveBeenCalledWith('/flows/f1/webhook-deliveries?limit=50&before=2026-10-01T00%3A00%3A00.000Z');
  });

  it('getFlowLimits reads the partner level, or one org with ?orgId=', async () => {
    // The level is explicit: the switcher's org is never injected (#5220 live
    // check: a partner admin otherwise never reached the partner default).
    mocks.fetchWithAuth.mockResolvedValue(json(200, { level: 'partner', limits: {} }));
    await getFlowLimits();
    expect(mocks.fetchWithAuth).toHaveBeenLastCalledWith('/flows/limits', { orgIdOverride: null });
    mocks.fetchWithAuth.mockResolvedValue(json(200, { level: 'org', limits: {} }));
    await getFlowLimits('o1');
    expect(mocks.fetchWithAuth).toHaveBeenLastCalledWith('/flows/limits?orgId=o1', { orgIdOverride: null });
  });

  it('rotateWebhookSecret goes through runAction and returns the secret without ever toasting it', async () => {
    const reveal = { secret: 'bwh_SECRET_VALUE', fingerprint: 'fp', rotatedAt: '2026-10-26T00:00:00.000Z', warning: 'w' };
    mocks.fetchWithAuth.mockResolvedValue(json(200, reveal));
    await expect(rotateWebhookSecret('f1')).resolves.toEqual(reveal);
    const [url, init] = mocks.fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/flows/f1/webhook-secret');
    expect(init.method).toBe('POST');
    expect(JSON.stringify(mocks.showToast.mock.calls)).not.toContain('bwh_SECRET_VALUE');
  });

  it('rotateWebhookSecret failures toast localized copy', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(409, { error: 'draft_unresolvable' }));
    await expect(rotateWebhookSecret('f1')).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('webhook.secret.draftUnresolvable'), type: 'error' });
  });

  it('saveFlowLimits PUTs /flows/limits through runAction with a success toast', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(200, { level: 'org' }));
    await saveFlowLimits({ orgId: 'o1', limits: { monthlyRunsPerFlow: 5, aiTokensPerRun: null } });
    const [url, init] = mocks.fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/flows/limits');
    expect(init.method).toBe('PUT');
    expect(init.orgIdOverride).toBeNull();
    expect(JSON.parse(init.body)).toEqual({ orgId: 'o1', limits: { monthlyRunsPerFlow: 5, aiTokensPerRun: null } });
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('limits.saved'), type: 'success' });
  });

  it('saveFlowLimits: a ceiling refusal is rendered inline (not toasted); partner_wide_forbidden toasts localized copy', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(422, { error: 'limit_above_partner_ceiling', field: 'monthlyRunsPerFlow', ceiling: 5 }));
    const err = await saveFlowLimits({ orgId: 'o1', limits: { monthlyRunsPerFlow: 6 } }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.body).toMatchObject({ field: 'monthlyRunsPerFlow', ceiling: 5 });
    expect(mocks.showToast).not.toHaveBeenCalled();
    mocks.fetchWithAuth.mockResolvedValue(json(403, { error: 'partner_wide_forbidden' }));
    await expect(saveFlowLimits({ limits: { monthlyRunsPerFlow: 6 } })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('limits.partnerWideForbidden'), type: 'error' });
  });

  it('saveFlowLimits: org_not_found toasts the organization-not-found copy, not the load-failed copy', async () => {
    mocks.fetchWithAuth.mockResolvedValue(json(404, { error: 'org_not_found' }));
    await expect(saveFlowLimits({ orgId: 'o1', limits: { monthlyRunsPerFlow: 6 } })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledWith({ message: lookup('limits.orgNotFound'), type: 'error' });
  });

  it.each([[422, 'webhook_secret_missing'], [422, 'ai_budget_unavailable']])(
    'enable %s %s is rendered inline by the dialog', async (status, code) => {
      mocks.fetchWithAuth.mockResolvedValue(json(status, { error: code }));
      await expect(enableFlow('f1', { expectedVersion: 1, preApprovedStepIds: [] })).rejects.toBeInstanceOf(ActionError);
      expect(mocks.showToast).not.toHaveBeenCalled();
    },
  );
});

describe('W05 locale key lists match the shared const arrays', () => {
  const keys = (o: unknown) => Object.keys(o as object).sort();
  const sorted = (a: readonly string[]) => [...a].sort();
  const w = en as unknown as Record<string, any>;

  it('webhook.lastFailure.* covers every FLOW_WEBHOOK_AUTH_FAILURES (+ label, none)', () => {
    expect(keys(w.webhook.lastFailure)).toEqual(sorted([...FLOW_WEBHOOK_AUTH_FAILURES, 'label', 'none']));
  });
  it('webhook.authMode.* covers every FLOW_WEBHOOK_AUTH_MODES (+ label)', () => {
    expect(keys(w.webhook.authMode)).toEqual(sorted([...FLOW_WEBHOOK_AUTH_MODES, 'label']));
  });
  it('deliveries.status.* covers every FLOW_WEBHOOK_DELIVERY_STATUSES', () => {
    expect(keys(w.deliveries.status)).toEqual(sorted(FLOW_WEBHOOK_DELIVERY_STATUSES));
  });
  it('usage.refused.* covers every FLOW_ADMISSION_REFUSALS', () => {
    expect(keys(w.usage.refused)).toEqual(sorted(FLOW_ADMISSION_REFUSALS));
  });
  it('limits.fields.* covers every FLOW_LIMIT_KEYS', () => {
    expect(keys(w.limits.fields)).toEqual(sorted(FLOW_LIMIT_KEYS));
  });
  it('step.builtin.* covers the W05 built-ins and the three W06 conversion built-ins (#5221)', () => {
    expect(keys(w.step.builtin)).toEqual([
      'ai', 'create_alert', 'http_request', 'notify', 'resolve_targets', 'run_script_on_targets',
    ]);
  });
});

describe('flows completion W01e: draft create, update, delete and validate client', () => {
  const doc = { version: 1, name: 'n', trigger: { type: 'manual' }, steps: [] };
  const validation = { valid: false, effectiveTier: null, steps: [], issues: [{ code: 'schema', severity: 'error', message: 'bad' }] };

  it('create, update and delete go through runAction', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(201, { flow: { id: 'f1' }, validation }));
    const created = await createFlowDraft({ document: doc, ownerScope: 'partner' });
    expect(created.flow.id).toBe('f1');
    const [url, init] = mocks.fetchWithAuth.mock.calls[0];
    expect(url).toBe('/flows');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ document: doc, ownerScope: 'partner' });
    expect(init.orgIdOverride).toBeNull();

    mocks.fetchWithAuth.mockResolvedValueOnce(json(200, { flow: { id: 'f1' }, validation }));
    await updateFlowDraft('f1', { document: doc, expectedVersion: 3 });
    const [url2, init2] = mocks.fetchWithAuth.mock.calls[1];
    expect(url2).toBe('/flows/f1');
    expect(init2.method).toBe('PUT');
    expect(JSON.parse(init2.body)).toEqual({ document: doc, expectedVersion: 3 });

    mocks.fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(deleteFlowDraft('f1', 4)).resolves.toBeUndefined();
    const [url3, init3] = mocks.fetchWithAuth.mock.calls[2];
    expect(url3).toBe('/flows/f1');
    expect(init3.method).toBe('DELETE');
    expect(JSON.parse(init3.body)).toEqual({ expectedVersion: 4 });

    // A transport failure is toasted (runAction), proving the wrapper is in the path.
    mocks.fetchWithAuth.mockRejectedValueOnce(new Error('offline'));
    await expect(createFlowDraft({ document: doc })).rejects.toBeInstanceOf(ActionError);
    // Three success toasts and one error toast: every outcome reported by runAction.
    expect(mocks.showToast.mock.calls.map(([arg]) => arg.type)).toEqual(['success', 'success', 'success', 'error']);
  });

  it('a 422 is not toasted and carries validation', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(422, { error: 'invalid', validation }));
    const err = await createFlowDraft({ document: doc }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).status).toBe(422);
    expect((err as ActionError).body).toEqual({ error: 'invalid', validation });
    // 409 version_conflict and 403 partner_wide_forbidden are rendered inline too.
    mocks.fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'version_conflict' }));
    await expect(updateFlowDraft('f1', { document: doc, expectedVersion: 1 })).rejects.toBeInstanceOf(ActionError);
    mocks.fetchWithAuth.mockResolvedValueOnce(json(403, { error: 'partner_wide_forbidden' }));
    await expect(createFlowDraft({ document: doc, ownerScope: 'partner' })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('validate sends flowId and returns the validation', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(200, { validation }));
    const result = await validateFlowDraftDocument({ document: doc, flowId: 'f1' });
    expect(result).toEqual(validation);
    const [url, init] = mocks.fetchWithAuth.mock.calls[0];
    expect(url).toBe('/flows/validate');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ document: doc, flowId: 'f1' });
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('a validate 404 or owner_invalid throws with the status and body', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(404, { error: 'flow_not_found' }));
    const notFound = await validateFlowDraftDocument({ document: doc, flowId: 'x' }).catch((e: unknown) => e);
    expect(notFound).toBeInstanceOf(ActionError);
    expect((notFound as ActionError).status).toBe(404);
    expect((notFound as ActionError).body).toEqual({ error: 'flow_not_found' });

    const ownerBody = { error: 'owner_invalid', message: 'Organization context required' };
    mocks.fetchWithAuth.mockResolvedValueOnce(json(400, ownerBody));
    const owner = await validateFlowDraftDocument({ document: doc }).catch((e: unknown) => e);
    expect((owner as ActionError).status).toBe(400);
    expect((owner as ActionError).body).toEqual(ownerBody);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });

  it('every other delete refusal is toasted, a stale version included', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'version_conflict' }));
    await expect(deleteFlowDraft('f1', 1)).rejects.toBeInstanceOf(ActionError);
    mocks.fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'flow_not_draft' }));
    await expect(deleteFlowDraft('f1', 1)).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast.mock.calls.map(([arg]) => arg.type)).toEqual(['error', 'error']);
    // Its own words: "before enabling" is no advice for a delete.
    expect(lookup('detail.deleteVersionConflict')).toEqual(expect.any(String));
    expect(mocks.showToast.mock.calls[0][0].message).toBe(lookup('detail.deleteVersionConflict'));
  });

  it('an unmapped save failure is toasted', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(json(500, { error: 'boom' }));
    await expect(updateFlowDraft('f1', { document: doc, expectedVersion: 1 })).rejects.toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledTimes(1);
  });

  it('a delete 409 flow_has_history carries automationId', async () => {
    const body = { error: 'flow_has_history', conversionId: 'c1', automationId: 'a1' };
    mocks.fetchWithAuth.mockResolvedValueOnce(json(409, body));
    const err = await deleteFlowDraft('f1', 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).status).toBe(409);
    expect((err as ActionError).body).toEqual(body);
    expect(mocks.showToast).not.toHaveBeenCalled();
  });
});

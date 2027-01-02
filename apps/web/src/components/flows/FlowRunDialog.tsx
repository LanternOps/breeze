import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowDetailDto } from '@breeze/shared';
import { ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { Dialog } from '../shared/Dialog';
import { OrgChoice } from '../shared/OrgChoice';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { startFlowRun } from './api';
import { permissionWords } from './flowRunFormat';
import { FlowTargetCount } from './FlowTargetCount';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SELECTABLE_ORG_STATUSES = new Set(['active', 'trial']);

/** Route error codes rendered as one localized sentence. Value = locale key (flows ns). */
const CODE_MESSAGES: Record<string, string> = {
  delegation_scope_restricted: 'run.delegationScopeRestricted',
  interactive_user_required: 'run.interactiveUserRequired',
  org_forbidden: 'run.orgForbidden',
  org_required: 'run.orgRequired',
  not_manual: 'run.notManual',
  flow_not_found: 'errors.notFound',
  MFA_REQUIRED: 'errors:MFA_REQUIRED',
  flow_monthly_cap_reached: 'usage.refused.flow_monthly_cap_reached',
  owner_monthly_cap_reached: 'usage.refused.owner_monthly_cap_reached',
};

export function FlowRunDialog({
  open,
  flow,
  earlierOrgId,
  onClose,
  closesOnHash,
  onSendingChange,
}: {
  open: boolean;
  flow: FlowDetailDto;
  /** For a run that is started again: the organization it was for, proposed in place of the one in the header. */
  earlierOrgId?: string;
  onClose: () => void;
  /** False where the dialog stays over another tab of its page: Back then does not ask about its text. */
  closesOnHash?: false;
  /** True from Start until a refusal, or until the page of the new run is there. */
  onSendingChange?: (sending: boolean) => void;
}) {
  const { t } = useTranslation('flows');
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const organizationsLoaded = useOrgStore((s) => s.organizationsLoaded);
  const organizationsReading = useOrgStore((s) => s.organizationsLoaded === false && !s.organizationsFailure);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const partnerWide = flow.ownerScope === 'partner' || flow.orgId === null;
  const inputs = flow.definition.inputs;

  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [chosenOrgId, setOrgId] = useState<string>(earlierOrgId ?? currentOrgId ?? '');
  const [proposedOrgId] = useState(chosenOrgId);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [queueFull, setQueueFull] = useState(false);
  const [permissionMissing, setPermissionMissing] = useState<string | null>(null);
  const [serverIssues, setServerIssues] = useState<string[]>([]);
  const [notEnabled, setNotEnabled] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** What a press reads: the state above is only there at the next render. */
  const sending = useRef(false);
  const setSending = (next: boolean) => {
    sending.current = next;
    setSubmitting(next);
    onSendingChange?.(next);
  };
  // Closed while the request is under way, it could be opened again and start a second run, and a refusal is only said here.
  const { requestClose, discardDialog, release } = useDiscardGuard({
    dirty: open && (chosenOrgId !== proposedOrgId || Object.values(values).some((v) => (typeof v === 'string' ? v.trim() !== '' : v))),
    busy: submitting,
    onClose,
    closesOnHash,
  });
  const ownOrg = partnerWide ? undefined : organizations.find((o) => o.id === flow.orgId)?.name;

  const orgOptions = organizations
    .filter((o) => SELECTABLE_ORG_STATUSES.has(o.status))
    .sort((a, b) => a.name.localeCompare(b.name));
  // Only a selectable (active / trial) org may be submitted: a current org that is
  // hidden from the picker must not ride along invisibly.
  const orgId = orgOptions.some((o) => o.id === chosenOrgId) ? chosenOrgId : '';
  const earlierOrgGone = partnerWide && earlierOrgId !== undefined && organizationsLoaded && orgId === ''
    && !orgOptions.some((o) => o.id === earlierOrgId);

  // It goes with the choice, also when that comes from a list that arrives late.
  const orgMissing = Boolean(errors.org) && !orgId;

  const submit = async () => {
    if (sending.current) return;
    const nextErrors: Record<string, string> = {};
    const payload: Record<string, unknown> = {};
    if (partnerWide && !orgId) nextErrors.org = t('run.orgRequired');
    for (const input of inputs) {
      const raw = values[input.name];
      if (input.type === 'boolean') {
        payload[input.name] = raw === true;
        continue;
      }
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (text === '') {
        if (input.required) nextErrors[input.name] = t('run.requiredInput', { name: input.name });
        continue;
      }
      if (input.type === 'number') {
        const n = Number(text);
        if (!Number.isFinite(n)) nextErrors[input.name] = t('run.invalidNumber', { name: input.name });
        else payload[input.name] = n;
      } else if (input.type === 'uuid') {
        if (!UUID_RE.test(text)) nextErrors[input.name] = t('run.invalidUuid', { name: input.name });
        else payload[input.name] = text;
      } else {
        payload[input.name] = text;
      }
    }
    setErrors(nextErrors);
    setQueueFull(false);
    setPermissionMissing(null);
    setServerIssues([]);
    setNotEnabled(false);
    setCodeError(null);
    if (Object.keys(nextErrors).length > 0) return;

    setSending(true);
    let leaving = false;
    try {
      const { runId } = await startFlowRun(flow.id, { ...(partnerWide ? { orgId } : {}), inputs: payload });
      // Still locked on the way to the new run. A full page load goes on after this has answered.
      leaving = true;
      release();
      if (await navigateTo(`/flows/runs/${runId}`) === 'hard') return;
      setSending(false);
      onClose();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (err instanceof ActionError) {
        const body = (err.body && typeof err.body === 'object' ? err.body : {}) as {
          error?: string;
          issues?: Array<{ name?: string; message?: string }>;
          missing?: Array<string | { permission?: string }>;
          permissions?: string[];
        };
        // MFA_REQUIRED rides `code`; its `error` is prose ("MFA required").
        const code = err.code === 'MFA_REQUIRED' ? 'MFA_REQUIRED' : (body.error ?? err.code);
        if (code === 'flow_queue_full' || (err.status === 429 && !(code && CODE_MESSAGES[code]))) setQueueFull(true);
        else if (code === 'permission_missing') {
          const list = (body.permissions ?? body.missing ?? []).map((m) => (typeof m === 'string' ? m : m.permission ?? ''));
          setPermissionMissing(list.filter(Boolean).map(permissionWords).join(', '));
        } else if (code === 'inputs_invalid') {
          setServerIssues((body.issues ?? []).map((i) => (i.name ? `${i.name}: ${i.message ?? ''}` : (i.message ?? ''))));
        } else if (code === 'not_enabled') setNotEnabled(true);
        else if (code && CODE_MESSAGES[code]) setCodeError(code);
      } else {
        showToast({ type: 'error', message: t('errors.runFailed') });
      }
    } finally {
      if (!leaving) setSending(false);
    }
  };

  const setValue = (name: string, v: string | boolean) => setValues((prev) => ({ ...prev, [name]: v }));

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={t('run.title')} maxWidth="md" className="p-6">
      <div className="space-y-4" data-testid="flow-run-dialog">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">{t('run.title')}</h2>
          <p className="break-words text-sm text-muted-foreground" data-testid="flow-run-name">{flow.name}</p>
          {ownOrg && <p className="break-words text-sm text-muted-foreground" data-testid="flow-run-own-org"><span className="font-medium">{t('run.org')}</span> {ownOrg}</p>}
        </div>

        {partnerWide && (
          <div className="space-y-1">
            <OrgChoice
              id="flow-run-org"
              label={t('run.org')}
              labelClassName="text-sm font-medium"
              options={orgOptions}
              first={{ id: '', name: t('run.selectOrg') }}
              // The header or the earlier run chooses before the list is read.
              value={orgId || (organizationsReading ? chosenOrgId : '')}
              chosenName={organizationsReading ? t('common:states.loading') : undefined}
              busy={organizationsReading}
              onChange={setOrgId}
              invalid={orgMissing}
              describedBy={orgMissing ? 'flow-run-org-error' : undefined}
              className="w-full rounded border bg-background p-2 text-sm"
            />
            {earlierOrgGone && <p className="text-xs text-muted-foreground" data-testid="flow-run-org-unavailable">{t('runDetail.again.orgUnavailable')}</p>}
            {orgMissing && <p id="flow-run-org-error" className="text-xs text-destructive" data-testid="flow-run-error-org">{errors.org}</p>}
          </div>
        )}

        {/* A manual run is for one organization, also of a flow that belongs to all of them. */}
        {(partnerWide ? orgId : flow.orgId) && <FlowTargetCount flow={flow} orgId={(partnerWide ? orgId : flow.orgId) ?? undefined} />}

        {inputs.length > 0 && (
          <section className="space-y-3">
            <h3 className="text-sm font-semibold">{t('run.inputs')}</h3>
            {inputs.map((input) => (
              <div key={input.name} className="space-y-1">
                <label className="text-sm" htmlFor={`flow-run-input-${input.name}`}>
                  <span className="font-mono">{input.name}</span>
                  {input.required && <span aria-hidden="true"> *</span>}
                </label>
                {input.type === 'boolean' ? (
                  <input
                    id={`flow-run-input-${input.name}`}
                    type="checkbox"
                    data-testid={`flow-run-input-${input.name}`}
                    checked={values[input.name] === true}
                    onChange={(e) => setValue(input.name, e.target.checked)}
                  />
                ) : (
                  <input
                    id={`flow-run-input-${input.name}`}
                    type={input.type === 'number' ? 'number' : 'text'}
                    step={input.type === 'number' ? 'any' : undefined}
                    data-testid={`flow-run-input-${input.name}`}
                    className="w-full rounded border bg-background p-2 text-sm"
                    value={typeof values[input.name] === 'string' ? (values[input.name] as string) : ''}
                    onChange={(e) => setValue(input.name, e.target.value)}
                  />
                )}
                {input.description && <p className="text-xs text-muted-foreground">{input.description}</p>}
                {errors[input.name] && (
                  <p className="text-xs text-destructive" data-testid={`flow-run-error-${input.name}`}>{errors[input.name]}</p>
                )}
              </div>
            ))}
          </section>
        )}

        {queueFull && <p role="alert" className="text-sm text-destructive" data-testid="flow-run-queue-full">{t('run.queueFull')}</p>}
        {permissionMissing !== null && (
          <p role="alert" className="text-sm text-destructive" data-testid="flow-run-permission-missing">
            {t('run.permissionMissing', { permissions: permissionMissing })}
          </p>
        )}
        {codeError && (
          <p role="alert" className="text-sm text-destructive" data-testid={`flow-run-error-code-${codeError}`}>
            {t(/* i18n-dynamic */ CODE_MESSAGES[codeError])}
          </p>
        )}
        {notEnabled && <p role="alert" className="text-sm text-destructive" data-testid="flow-run-not-enabled">{t('run.notEnabled')}</p>}
        {serverIssues.length > 0 && (
          <div role="alert" className="text-sm text-destructive" data-testid="flow-run-inputs-invalid">
            <p>{t('run.inputsInvalid')}</p>
            <ul className="list-disc pl-5">
              {serverIssues.map((m, i) => <li key={i}>{m}</li>)}
            </ul>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" className="rounded border px-3 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50" data-testid="flow-run-cancel" aria-disabled={submitting} onClick={requestClose}>
            {t('actions.cancel')}
          </button>
          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            data-testid="flow-run-submit"
            disabled={submitting}
            onClick={submit}
          >
            {t('run.submit')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}

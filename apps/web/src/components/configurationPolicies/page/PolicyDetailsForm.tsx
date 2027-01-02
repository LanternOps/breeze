import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { ActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import LostAnswerNotice from './LostAnswerNotice';
import { useLostAnswer } from './useLostAnswer';

export type PolicyDetails = { name: string; description: string };

type PolicyDetailsFormProps = {
  policyId: string;
  /** The saved values. The form starts from them each time it opens. */
  initial: PolicyDetails;
  onSaved: (next: PolicyDetails) => void;
  onCancel: () => void;
  /** Reports whether the form differs from `initial`, for the unsaved-changes guard. */
  onDirtyChange?: (dirty: boolean) => void;
};

const inputClass =
  'mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

/** The stored name and description. Null: the server refuses to tell. Rejects while there is no answer. */
async function readStoredDetails(policyId: string): Promise<PolicyDetails | null> {
  const response = await fetchWithAuth(`/configuration-policies/${policyId}`);
  if (response.status >= 400 && response.status < 500) return null;
  if (!response.ok) throw new Error(`${response.status}`);
  const body = (await response.json()) as { name?: unknown; description?: unknown } | null;
  if (typeof body?.name !== 'string') throw new Error('not an API answer');
  return { name: body.name, description: typeof body.description === 'string' ? body.description : '' };
}

/**
 * The policy's name and description, with Save and Cancel (spec "Save model":
 * a small details form). It replaces the Overview tab. Status is not here:
 * Activate and Deactivate (PolicyStateActions) are its one home (#12470).
 */
export default function PolicyDetailsForm({ policyId, initial, onSaved, onCancel, onDirtyChange }: PolicyDetailsFormProps) {
  useTranslation(['policies', 'common']);
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lost = useLostAnswer();
  const waiting = lost.state !== null;
  const waitingId = useId();
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  // The page may read the policy again while the form is open: a field that
  // was not touched shows, and never sends back, what is stored now.
  const [opened, setOpened] = useState(initial);
  if (opened.name !== initial.name || opened.description !== initial.description) {
    setOpened(initial);
    if (name === opened.name) setName(initial.name);
    if (description === opened.description) setDescription(initial.description);
  }

  const dirty = name !== initial.name || description !== initial.description;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // A failure in the parent after a successful save must not be reported as a
  // failed save.
  const finish = (next: PolicyDetails) => {
    try {
      onSaved(next);
    } catch (err) {
      console.error('[configuration policies] after the details save', err);
    }
  };

  const save = async () => {
    if (saving) return;
    const next: PolicyDetails = { name: name.trim(), description };
    // Only what was changed is sent: the other field may have a newer value
    // from somebody else. An empty string clears the description.
    const sent: Partial<PolicyDetails> = {
      ...(next.name === initial.name ? {} : { name: next.name }),
      ...(next.description === initial.description ? {} : { description: next.description }),
    };
    setError(null);
    if (Object.keys(sent).length === 0) {
      finish(next);
      return;
    }
    setSaving(true);
    let saved = false;
    let unknown = false;
    const successMessage = i18n.t('policies:configurationPolicies.configPolicyDetailPage.detailsSaved');
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/configuration-policies/${policyId}`, {
            method: 'PATCH',
            body: JSON.stringify(sent),
          }),
        parseSuccess: requireApiAnswer,
        errorFallback: i18n.t('policies:configurationPolicies.configPolicyDetailPage.failedToUpdatePolicy'),
        suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
        successMessage,
      });
      saved = true;
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (unknown) {
        const now = await lost.readUntilKnown(() => readStoredDetails(policyId));
        if (left.current) return;
        if (now && Object.entries(sent).every(([key, value]) => now[key as keyof PolicyDetails] === value)) {
          showToast({ type: 'success', message: successMessage });
          saved = true;
        } else {
          setError(
            now
              ? i18n.t('policies:configurationPolicies.lostAnswer.notSaved')
              : i18n.t('policies:configurationPolicies.lostAnswer.notKnown'),
          );
        }
      } else if (!(err instanceof ActionError)) {
        console.error('[configuration policies] details save failed', err);
        showToast({
          type: 'error',
          message: i18n.t('policies:configurationPolicies.configPolicyDetailPage.failedToUpdatePolicy'),
        });
      }
    } finally {
      setSaving(false);
    }
    // Outside the try, see `finish`.
    if (saved) finish(next);
  };

  // Retry went with the notice: the keyboard goes on at Save.
  const saveRef = useRef<HTMLButtonElement>(null);
  const waited = useRef(false);
  useEffect(() => {
    if (waited.current && !waiting && document.activeElement === document.body) saveRef.current?.focus();
    waited.current = waiting;
  }, [waiting]);

  const cancel = () => {
    setName(initial.name);
    setDescription(initial.description);
    onDirtyChange?.(false);
    // It may be stored all the same: after a save the page reads the policy again.
    if (waiting) finish(initial);
    else onCancel();
  };

  return (
    <form
      data-testid="config-policy-details-form"
      className="rounded-lg border bg-card p-6 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2 className="text-lg font-semibold">
        {i18n.t('policies:configurationPolicies.configPolicyDetailPage.policyDetails')}
      </h2>
      <div className="mt-4 grid gap-4">
        <div>
          <label htmlFor="config-policy-name" className="text-sm font-medium">
            {i18n.t('common:labels.name')}
          </label>
          <input id="config-policy-name" value={name} onChange={(e) => setName(e.target.value)} readOnly={waiting} className={inputClass} />
        </div>
        <div>
          <label htmlFor="config-policy-description" className="text-sm font-medium">
            {i18n.t('common:labels.description')}
          </label>
          <textarea
            id="config-policy-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            readOnly={waiting}
            className="mt-2 h-20 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
      </div>
      <LostAnswerNotice id={waitingId} lost={lost} className="mt-4" />
      {error && (
        <p role="alert" data-testid="config-policy-details-error" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="mt-6 flex justify-end gap-3">
        <button
          type="button"
          onClick={cancel}
          disabled={saving && !waiting}
          data-testid="config-policy-details-cancel"
          className="h-10 rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:opacity-50"
        >
          {i18n.t('common:actions.cancel')}
        </button>
        <button
          ref={saveRef}
          type="submit"
          disabled={!waiting && (saving || name.trim() === '')}
          aria-disabled={waiting || undefined}
          aria-describedby={waiting ? waitingId : undefined}
          data-testid="config-policy-details-save"
          className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {saving && lost.state !== 'failed'
            ? i18n.t('policies:configurationPolicies.configPolicyDetailPage.saving')
            : i18n.t('policies:configurationPolicies.configPolicyDetailPage.saveChanges')}
        </button>
      </div>
    </form>
  );
}

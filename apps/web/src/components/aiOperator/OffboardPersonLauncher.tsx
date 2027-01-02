/**
 * "Offboard a person" launcher for a ticket and a contact (Operator Recipe
 * Library W06 R1b, Task 20).
 *
 * Renders nothing unless ALL hold:
 *  - the viewer's role may start the recipe (`useMayStartIdentityRecipe`),
 *  - the server's `features.aiOperatorTasks` flag is on (default closed), and
 *  - this org's Library lists `identity_offboarding` with readiness other than
 *    `unavailable` — which is what the recipe's own flag being off produces.
 * A launcher that opens a form which cannot submit is worse than none.
 *
 * Launching from a ticket does NOT fill in the person leaving: the requester
 * is often the manager reporting someone else's departure (#10075), and this
 * recipe suspends accounts, removes licences and wipes phones. The form starts
 * empty and offers the requester (a contact when the ticket has one, else the
 * submitter's email) as a suggestion the technician must choose. NO source
 * citation is sent: the task opens its own checklist ticket.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UserMinus } from 'lucide-react';
import '@/lib/i18n';
import { useAiOperatorTasksGate } from '../../stores/featuresStore';
import { useOperatorWorkflows } from '@/lib/api/aiOperatorWorkflows';
import { StartRecipeDialog, useMayStartIdentityRecipe, type StartRecipeLaunch } from './StartRecipeForm';

export interface OffboardPersonLauncherProps {
  orgId: string;
  source: 'ticket' | 'contact';
  /** From a contact: the person leaving. From a ticket: the requester contact, only suggested. */
  contactId: string | null;
  /** From a ticket: the submitter's email, only suggested (resolved by the draft if chosen). */
  personHint?: string | null;
  /** Display label for the person (from a ticket, for the requester suggestion). */
  label: string | null;
  className?: string;
  /** Defaults to `offboard-launcher-<source>`; a table passes one per row. */
  testId?: string;
}

export default function OffboardPersonLauncher({ orgId, source, contactId, personHint = null, label, className, testId }: OffboardPersonLauncherProps) {
  const { t } = useTranslation('aiOperator');
  const gate = useAiOperatorTasksGate();
  const mayStart = useMayStartIdentityRecipe();
  const [open, setOpen] = useState(false);
  // An open form keeps what was typed when the role is read again.
  const offered = mayStart || open;
  const library = useOperatorWorkflows(orgId, gate.loaded && gate.enabled && offered);

  if (!offered || !gate.loaded || !gate.enabled || library.status !== 'ready') return null;
  const workflow = library.workflows.find((w) => w.recipeKey === 'identity_offboarding');
  if (!workflow || workflow.readiness === 'unavailable') return null;
  if (source === 'contact' && !contactId) return null;

  const launch: StartRecipeLaunch = source === 'contact'
    ? { kind: 'contact', contactId: contactId!, label: label ?? '' }
    : { kind: 'ticket', contactId, personHint, label };

  return (
    <>
      <button
        type="button"
        data-testid={testId ?? `offboard-launcher-${source}`}
        onClick={() => setOpen(true)}
        className={className ?? 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs underline hover:bg-muted'}
      >
        <UserMinus className="h-3.5 w-3.5" aria-hidden="true" />
        {t('recipeLibrary.start.offboard')}
      </button>
      <StartRecipeDialog open={open} title={t('startRecipe.title')} workflow={workflow} orgId={orgId} launch={launch} onClose={() => setOpen(false)} />
    </>
  );
}

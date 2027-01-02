import { useRef, useState, type ReactNode } from 'react';
import { deleteOrgDocument, listOrgDocuments, updateOrgDocument, type OrgDocument } from '@/lib/api/orgDocuments';
import { formatDate } from '@/lib/dateTimeFormat';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { useScopeChange } from '@/hooks/useScopeChange';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { showToast } from '@/components/shared/Toast';
import { earlierVersions, shownOnceHidden } from './documentVersions';
import type { OrgFetch } from './orgRecordFetch';

type Kind = 'show' | 'hide' | 'delete';

/** The open question: what it does, the document it names, and the versions before that one (newest first). */
type Question = { kind: Kind; doc: OrgDocument; earlier: OrgDocument[] | 'loading' | 'failed'; hideEarlier: boolean };

const fileLabel = (doc: OrgDocument) => `${doc.originalFilename} (${formatDate(doc.createdAt)})`;
const fileLabels = (docs: readonly OrgDocument[]) => docs.map(fileLabel).join(', ');
const markedVisible = (question: Question) =>
  Array.isArray(question.earlier) ? question.earlier.filter((row) => row.portalVisible) : [];

/**
 * Asks before a document of the record is shown in the portal, hidden from it,
 * or deleted, and then sends exactly what the question named.
 *
 * Each version keeps its own portal mark, so hiding the newest one can bring an
 * earlier one back into the portal. The question therefore reads the versions,
 * names the visible ones and offers to hide them too.
 */
export function useDocumentQuestion({ orgId, orgName, orgFetch, tr, friendly, reload }: {
  orgId: string;
  orgName: string;
  orgFetch: OrgFetch;
  /** Translates a key below `orgRecord.documents`. */
  tr: (key: string, vars?: Record<string, unknown>) => string;
  friendly: (code: string) => string | undefined;
  reload: () => Promise<void>;
}): { ask: (kind: Kind, doc: OrgDocument) => void; changing: boolean; dialog: ReactNode } {
  const [question, setQuestion] = useState<Question | null>(null);
  const [changing, setChanging] = useState(false);
  const changingRef = useRef(false);
  // Counts up with every question, so versions read for an earlier one change nothing.
  const asked = useRef(0);
  const close = () => {
    asked.current += 1;
    setQuestion(null);
  };
  useScopeChange(close);

  const ask = (kind: Kind, doc: OrgDocument) => {
    const mine = ++asked.current;
    const readsVersions = kind !== 'show' && doc.supersedesDocumentId !== null;
    setQuestion({ kind, doc, earlier: readsVersions ? 'loading' : [], hideEarlier: true });
    if (!readsVersions) return;
    listOrgDocuments(orgFetch, orgId, { includeSuperseded: true })
      .then((all): Question['earlier'] => {
        // A version the answer does not hold leaves open what comes before it.
        const chain = earlierVersions(doc, all);
        return chain.at(-1)?.supersedesDocumentId === null ? chain : 'failed';
      })
      .catch((err: unknown): Question['earlier'] => {
        console.error('[useDocumentQuestion] failed to read the earlier versions', err);
        return 'failed';
      })
      .then((earlier) => {
        if (asked.current === mine) setQuestion((open) => open && { ...open, earlier });
      });
  };

  /**
   * Hides one document after the other, each with its own request. The oldest
   * goes first and the document itself last: an earlier version is listed only
   * while the one after it is not, so none of them shows in between.
   */
  const hide = async (question: Question) => {
    const { doc } = question;
    const visible = markedVisible(question);
    const steps = [...(question.hideEarlier ? [...visible].reverse() : []), doc];
    const several = steps.length > 1;
    const errorFallback = tr('errors.updateFailed');
    const complete = question.earlier !== 'failed' && (visible.length === 0 || question.hideEarlier);
    for (const [index, step] of steps.entries()) {
      let unknown = false;
      try {
        await runAction({
          request: () => updateOrgDocument(orgFetch, orgId, step.id, { portalVisible: false }),
          errorFallback,
          friendly,
          ...(step === doc ? { successMessage: tr(complete ? 'portal.hidden' : 'portal.hiddenOne', { title: doc.title, orgName }) } : {}),
          suppressErrorToast: (status, code, body) => {
            unknown = isUnknownOutcome(status, code, body);
            return unknown || (several && status !== 401);
          },
        });
      } catch (err) {
        const after = steps.slice(index + 1);
        if (unknown) {
          showToast({
            type: 'warning',
            message: after.length > 0
              ? tr('portal.hideNotKnown', { file: fileLabel(step), files: fileLabels(after) })
              : tr('notKnown.hide', { title: doc.title }),
          });
        } else if (several && err instanceof ActionError && err.status !== 401) {
          showToast({ type: 'error', message: tr('portal.hideStopped', { reason: err.message, files: fileLabels([step, ...after]) }) });
        } else {
          handleActionError(err, errorFallback);
        }
        if (unknown || index > 0) await reload();
        return;
      }
    }
    await reload();
  };

  const showOrDelete = async ({ kind, doc }: Question) => {
    let unknown = false;
    const errorFallback = tr(kind === 'delete' ? 'errors.deleteFailed' : 'errors.updateFailed');
    try {
      await runAction({
        request: () => (kind === 'delete'
          ? deleteOrgDocument(orgFetch, orgId, doc.id)
          : updateOrgDocument(orgFetch, orgId, doc.id, { portalVisible: true })),
        errorFallback,
        successMessage: kind === 'delete' ? tr('toast.deleted') : tr('portal.shown', { title: doc.title, orgName }),
        friendly,
        suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
      });
      await reload();
    } catch (err) {
      if (unknown) {
        showToast({ type: 'warning', message: tr(`notKnown.${kind}`, { title: doc.title }) });
        await reload();
      } else {
        handleActionError(err, errorFallback);
      }
    }
  };

  /** Sends what the open question names, whatever the page shows by now. */
  const confirm = async (question: Question) => {
    if (changingRef.current) return;
    const mine = asked.current;
    changingRef.current = true;
    setChanging(true);
    try {
      await (question.kind === 'hide' ? hide(question) : showOrDelete(question));
    } finally {
      changingRef.current = false;
      setChanging(false);
      if (asked.current === mine) setQuestion(null);
    }
  };

  const message = ({ kind, doc, hideEarlier, earlier }: Question): string => {
    // Deleting the current version removes every earlier version with it.
    if (kind === 'delete') return tr('deleteConfirm', { title: doc.title });
    const shown = kind === 'hide' && !hideEarlier && Array.isArray(earlier) ? shownOnceHidden(earlier) : [];
    return shown.length > 0
      ? tr('portal.hideNewestMessage', { title: doc.title, orgName, files: fileLabels(shown) })
      : tr(`portal.${kind}Message`, { title: doc.title, orgName });
  };

  const visible = question ? markedVisible(question) : [];
  const isDelete = question?.kind === 'delete';
  const dialog = question && (
    <ConfirmDialog
      open
      variant={isDelete ? 'destructive' : 'warning'}
      onClose={() => { if (!changing) close(); }}
      onConfirm={() => void confirm(question)}
      isLoading={changing}
      confirmDisabled={question.earlier === 'loading'}
      title={tr(isDelete ? 'deleteTitle' : `portal.${question.kind}Title`)}
      message={message(question)}
      confirmLabel={tr(isDelete ? 'delete' : `portal.${question.kind}Confirm`)}
      dialogTestId={isDelete ? 'org-document-delete-question' : 'org-document-portal-question'}
      confirmTestId={isDelete ? 'org-document-delete-confirm' : 'org-document-portal-confirm'}
    >
      <div className="space-y-3 text-sm">
        <p data-testid="org-document-question-file" className="break-words text-muted-foreground">
          {question.doc.originalFilename} · {tr(`category.${question.doc.category}`)}
        </p>
        <div role="status">
          {question.earlier === 'loading' && <p className="text-muted-foreground">{tr('earlier.loading')}</p>}
          {question.earlier === 'failed' && (
            <p data-testid="org-document-versions-failed" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
              {isDelete ? tr('earlier.failedDelete') : tr('earlier.failedHide', { orgName })}
            </p>
          )}
          {visible.length > 0 && (
            <div data-testid="org-document-earlier-visible">
              <p>{tr(isDelete ? 'earlier.visibleDelete' : 'earlier.visible')}</p>
              <ul className="mt-1 list-disc break-words pl-5">
                {visible.map((row) => <li key={row.id}>{fileLabel(row)}</li>)}
              </ul>
            </div>
          )}
        </div>
        {visible.length > 0 && !isDelete && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="org-document-hide-earlier"
              checked={question.hideEarlier}
              disabled={changing}
              onChange={(e) => {
                const hideEarlier = e.target.checked;
                setQuestion((open) => open && { ...open, hideEarlier });
              }}
            />
            {tr('earlier.hideToo')}
          </label>
        )}
      </div>
    </ConfirmDialog>
  );

  return { ask, changing, dialog };
}

/**
 * The two questions a Deny or "keep removing" can come back with (#15430): the
 * default list would take devices over from another policy, or the denial also
 * covers the name from other vendors. Nothing is saved until the yes, which
 * repeats the same request with the code of the question.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { titleKeyIdentity, type SoftwareListConfirm, type SoftwareListTakeover, type SoftwareTitleKey } from '@breeze/shared';
import { formatNumber } from '../../../lib/i18n/format';
import { useOrgStore } from '../../../stores/orgStore';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { armGestureTailGuard } from '../../shared/Dialog';
import { showToast } from '../../shared/Toast';
import { ScrollCueList } from '../removal/ScrollCueList';
import { DEFAULT_BLOCKLIST, softwarePolicyDisplayName } from '../softwarePolicyName';
import { questionOf, type ListQuestion } from './listQuestions';

/** Both actions deny the titles; "keep" also removes them. */
export type ListQuestionAction = 'deny' | 'keep';

interface AskedAbout {
  action: ListQuestionAction;
  titles: readonly SoftwareTitleKey[];
  /** The organization the write goes to, whatever the header shows by now. */
  orgId: string;
  confirmLabel: string;
  /** What the same request does beside the lists, as a sentence. */
  also?: string;
}

export interface ListTakeoverDialogProps extends AskedAbout {
  question: ListQuestion;
  isLoading: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Only the Default Blocklist takes devices over from other policies. */
const takeoverList = () => softwarePolicyDisplayName(DEFAULT_BLOCKLIST);
/** How many entries a list names; the server names at most as many rules. */
const NAMED_MAX = 50;

const withVendor = (name: string, vendor: string | null) => (vendor ? `${name} (${vendor})` : name);

/** A headed list of names, and "and N more" under it when it does not name all `total`. */
function NamedList({ heading, lines, total, testId }: { heading?: string; lines: Array<{ label: string; fact?: string }>; total: number; testId: string }) {
  const { t } = useTranslation('policies');
  const shown = lines.slice(0, NAMED_MAX);
  const more = total - shown.length;
  return (
    <div>
      {heading && <p className="font-medium">{heading}</p>}
      {/* A long list scrolls in itself, so what comes after it stays in sight. */}
      <ScrollCueList testId={testId}>
        {shown.map(({ label, fact }, i) => (
          <li key={i} className="flex justify-between gap-3">
            <span className="min-w-0 wrap-break-word">{label}</span>
            {/* The space is for a screen reader, which reads the two as one line. */}
            {fact && <>{' '}<span className="shrink-0 text-muted-foreground">{fact}</span></>}
          </li>
        ))}
      </ScrollCueList>
      {more > 0 && (
        <p data-testid={`${testId}-more`} className="mt-1 text-muted-foreground">
          {t('software.softwareInventory.listQuestion.more', { formatted: formatNumber(more) })}
        </p>
      )}
    </div>
  );
}

function TakeoverFacts({ facts }: { facts: SoftwareListTakeover }) {
  const { t } = useTranslation('policies');
  const { removing, displaced, gainedDeviceCount, storedRuleCount, futureDevices } = facts;
  const policyLabel = ({ name, partnerWide }: SoftwareListTakeover['displaced'][number]) => {
    if (!name) return t('software.softwareInventory.approved.anotherPolicy');
    return partnerWide ? t('software.policyCoverage.partnerWide', { name: `"${softwarePolicyDisplayName(name)}"` }) : `"${softwarePolicyDisplayName(name)}"`;
  };
  return (
    <>
      {removing.count > 0 && (
        <NamedList
          testId="software-list-question-removing"
          heading={t('software.softwareInventory.listQuestion.removing', { count: removing.count, formatted: formatNumber(removing.count) })}
          lines={removing.rules.map(({ name, vendor, waitHours }) => ({
            label: withVendor(name, vendor),
            fact: waitHours > 0
              ? t('software.softwareInventory.listQuestion.wait', { count: waitHours, formatted: formatNumber(waitHours) })
              : t('software.softwareInventory.listQuestion.noWait'),
          }))}
          total={removing.count}
        />
      )}
      {displaced.length > 0 && (
        <NamedList
          testId="software-list-question-displaced"
          heading={t('software.softwareInventory.listQuestion.displaced')}
          lines={displaced.map((policy) => ({
            label: policyLabel(policy),
            fact: t('software.softwareInventory.listQuestion.loses', { count: policy.deviceCount, formatted: formatNumber(policy.deviceCount) }),
          }))}
          total={displaced.length}
        />
      )}
      {gainedDeviceCount > 0 && <p>{t('software.softwareInventory.listQuestion.gained', { policy: takeoverList(), count: gainedDeviceCount, formatted: formatNumber(gainedDeviceCount) })}</p>}
      {futureDevices && <p>{t('software.softwareInventory.listQuestion.future')}</p>}
      {storedRuleCount > 0 && <p>{t('software.softwareInventory.listQuestion.stored', { count: storedRuleCount, formatted: formatNumber(storedRuleCount) })}</p>}
    </>
  );
}

export function ListTakeoverDialog({ question, action, titles, orgId, confirmLabel, also, isLoading, onCancel, onConfirm }: ListTakeoverDialogProps) {
  const { t } = useTranslation('policies');
  const organization = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name ?? null);
  const takesOver = question.kind === 'takeover';
  // It opens when an answer comes, under a pointer that may be in the middle of
  // a double click: that second press must not answer it, or close it unread.
  useLayoutEffect(() => armGestureTailGuard(), []);
  const chosen = new Set(titles.map(titleKeyIdentity)).size;
  const count = takesOver ? (question.titleCount ?? titles.length) : titles.length;
  const leftOut = takesOver && question.titleCount !== undefined ? chosen - count : 0;
  const takeoverMessage = () =>
    titles.length === 1
      ? t('software.softwareInventory.listQuestion.takeoverOne', { name: titles[0]!.name, policy: takeoverList() })
      : t('software.softwareInventory.listQuestion.takeoverMany', { count, formatted: formatNumber(count), policy: takeoverList() });
  const vendorsMessage = (stored: string = DEFAULT_BLOCKLIST) => {
    const policy = softwarePolicyDisplayName(stored);
    return action === 'keep'
      ? t('software.softwareInventory.listQuestion.vendorsKeep', { policy })
      : t('software.softwareInventory.listQuestion.vendorsDeny', { policy });
  };
  const removes = action === 'keep' || (takesOver && question.facts.removing.count > 0);
  return (
    <ConfirmDialog
      open
      // The request cannot be taken back, so the dialog stays until it is answered.
      onClose={isLoading ? () => {} : onCancel}
      onConfirm={onConfirm}
      title={takesOver ? t('software.softwareInventory.listQuestion.takeoverTitle') : t('software.softwareInventory.listQuestion.vendorsTitle')}
      message={question.kind === 'otherVendors' ? vendorsMessage(question.policyName) : takeoverMessage()}
      variant={removes ? 'destructive' : 'warning'}
      confirmLabel={confirmLabel}
      isLoading={isLoading}
      confirmTestId="software-list-question-confirm"
      cancelTestId="software-list-question-cancel"
      dialogTestId="software-list-question"
      scrollBody
      startOnCancel
    >
      <div className="space-y-3 text-sm">
        {leftOut > 0 && (
          <p data-testid="software-list-question-left-out">
            {t('software.softwareInventory.listQuestion.leftOut', { count: leftOut, formatted: formatNumber(leftOut) })}
          </p>
        )}
        {takesOver && action === 'keep' && (
          <p>
            {titles.length === 1
              ? t('software.softwareInventory.listQuestion.keepOne', { name: titles[0]!.name })
              : t('software.softwareInventory.listQuestion.keepMany', { count, formatted: formatNumber(count) })}
          </p>
        )}
        {takesOver ? (
          <TakeoverFacts facts={question.facts} />
        ) : (
          <NamedList
            testId="software-list-question-vendors"
            lines={question.titles.map(({ name, vendor }) => ({
              label: vendor ? t('software.softwareInventory.listQuestion.fromVendor', { name, vendor }) : `"${name}"`,
            }))}
            total={question.titleCount}
          />
        )}
        {also && <p>{also}</p>}
        {organization && <p>{t('software.softwareInventory.bulk.organization', { name: organization })}</p>}
      </div>
    </ConfirmDialog>
  );
}

/** A write that the server may ask about. Everything in it is fixed when it starts: a yes repeats exactly this. */
export interface AskableWrite extends AskedAbout {
  /** False for a request that the server has nothing to ask about: a question is then a failure like any other. */
  askable: boolean;
  /** What a person hears when the question comes after the page moved on, in place of "Choose … again". */
  lateMessage?: string;
  /** Sends the request, with the codes of the questions answered yes, and shows its success. Throws what runAction throws. */
  send: (confirm?: SoftwareListConfirm) => Promise<void>;
  /** The write landed. */
  onSaved: () => void;
  /** It failed, and it was no question. */
  onFailed: (err: unknown) => void;
}

interface Asked {
  write: AskableWrite;
  question: ListQuestion;
  /** The codes of the questions answered yes so far. */
  confirmed: SoftwareListConfirm;
  /** Counts the questions: each one is a dialog of its own. */
  turn: number;
}

/**
 * Sends a write and asks what the server asks about it. `place` names what the
 * page shows (the organization, the site, the title): a change of it drops the
 * question, and `drop` does so for any other change. `giveWay` drops it for a
 * newer dialog, and says that nothing was saved.
 */
export function useListQuestion(place: string): {
  /**
   * `onAnswer` is called once, as soon as the first answer is there, before a
   * question is shown: a dialog that the question replaces closes in it.
   */
  start: (write: AskableWrite, onAnswer?: () => void) => Promise<void>;
  drop: () => void;
  giveWay: () => void;
  element: ReactNode;
} {
  const { t } = useTranslation('policies');
  const [asked, setAsked] = useState<Asked | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // The newest write or drop: an older answer may toast, but asks nothing any more.
  const turn = useRef(0);

  const drop = useCallback(() => {
    turn.current += 1;
    setAsked(null);
    setSubmitting(false);
  }, []);
  // Also when the page goes away.
  useEffect(() => drop, [place, drop]);

  /** What a person hears in place of a question that is not shown, or no longer. */
  const sayUnanswered = useCallback(({ titles, orgId, confirmLabel: action, lateMessage }: AskableWrite) => {
    const organization = useOrgStore.getState().organizations.find((org) => org.id === orgId)?.name ?? orgId;
    showToast({
      type: 'warning',
      message: lateMessage ?? (titles.length === 1
        ? t('software.softwareInventory.listQuestion.lateOne', { name: titles[0]!.name, organization, action })
        : t('software.softwareInventory.listQuestion.lateMany', { count: titles.length, formatted: formatNumber(titles.length), organization, action })),
    });
  }, [t]);

  // What is on the screen, for a caller that started before it was.
  const shown = useRef<{ asked: Asked | null; submitting: boolean }>({ asked: null, submitting: false });
  useLayoutEffect(() => { shown.current = { asked, submitting }; }, [asked, submitting]);
  const giveWay = useCallback(() => {
    // A request on its way speaks for itself when its answer comes.
    const { asked: open, submitting: sending } = shown.current;
    drop();
    if (open && !sending) sayUnanswered(open.write);
  }, [drop, sayUnanswered]);

  const attempt = useCallback(async (write: AskableWrite, confirmed: SoftwareListConfirm | undefined, onAnswer?: () => void) => {
    const mine = ++turn.current;
    let failure: { err: unknown } | null = null;
    try {
      await write.send(confirmed);
    } catch (err) {
      failure = { err };
    }
    onAnswer?.();
    const question = failure && write.askable ? questionOf(failure.err) : null;
    const current = mine === turn.current;
    if (current) {
      setSubmitting(false);
      setAsked(question && { write, question, confirmed: confirmed ?? {}, turn: mine });
    }
    if (!failure) write.onSaved();
    else if (!question) write.onFailed(failure.err);
    // The page shows something else by now, so the question is not put over it.
    else if (!current) sayUnanswered(write);
  }, [sayUnanswered]);
  const start = useCallback((write: AskableWrite, onAnswer?: () => void) => attempt(write, undefined, onAnswer), [attempt]);

  const yes = ({ write, question, confirmed }: Asked) => {
    setSubmitting(true);
    void attempt(write, { ...confirmed, [question.kind]: question.confirmCode });
  };

  return {
    start,
    drop,
    giveWay,
    element: asked && (
      <ListTakeoverDialog
        key={asked.turn}
        question={asked.question}
        action={asked.write.action}
        titles={asked.write.titles}
        orgId={asked.write.orgId}
        confirmLabel={asked.write.confirmLabel}
        also={asked.write.also}
        isLoading={submitting}
        onCancel={drop}
        onConfirm={() => yes(asked)}
      />
    ),
  };
}

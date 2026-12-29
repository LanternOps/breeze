import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { TriangleAlert } from 'lucide-react';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { cn } from '@/lib/utils';
import type { AuditCorrection } from './AuditLogDetail';

/** On a correcting entry: the entry it corrects, and how that entry's request ended. */
export type AuditCorrects = { id: string; action: string; outcome: AuditCorrection['outcome'] };

/** Both directions, as the API sends them on an audit entry. An older server sends neither. */
export type AuditCorrectionFields = {
  correction?: AuditCorrection | null;
  corrects?: AuditCorrects | null;
};

/** The words for an entry that a later entry corrects. They speak of the request, never of the action. */
export function useAuditCorrectionText() {
  const { t } = useTranslation('admin');
  return {
    label: (outcome: AuditCorrection['outcome']): string =>
      outcome === 'unknown' ? t('audit.correction.unknown') : t('audit.correction.notSaved'),
    sentence: ({ outcome, part }: AuditCorrection): string => {
      if (outcome === 'unknown') return t('audit.correction.unknownSentence');
      return part === 'savepoint' ? t('audit.correction.partNotSavedSentence') : t('audit.correction.notSavedSentence');
    },
  };
}

type MarkProps = { outcome: AuditCorrection['outcome']; className?: string };

const MARK_CLASS =
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-medium text-warning-ink';

/** The short label. With a `sentence` it is a button that shows the sentence in a popover. */
export function AuditCorrectionMark({ sentence, ...props }: MarkProps & { sentence?: string }) {
  const text = useAuditCorrectionText();
  if (sentence) return <MarkWithSentence {...props} sentence={sentence} />;
  return (
    <span
      data-testid="audit-correction-mark"
      data-outcome={props.outcome}
      className={cn(MARK_CLASS, props.className)}
    >
      <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{text.label(props.outcome)}</span>
    </span>
  );
}

const POPOVER_GAP_PX = 4;
const VIEWPORT_MARGIN_PX = 8;

/**
 * How many of the four edges of the mark can be seen: none that a scrolling
 * list, the window or an element over the mark (a sticky bar) hides. The
 * middles of the edges, because the corners are round.
 */
function visibleEdges(mark: HTMLElement, popover: HTMLElement): number {
  const { left, right, top, bottom } = mark.getBoundingClientRect();
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  return [[left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]].filter(([px, py]) => {
    // While the page scrolls the popover can lie over the mark until it is placed again.
    const hit = document.elementsFromPoint(px!, py!).find((element) => !popover.contains(element));
    return hit !== undefined && mark.contains(hit);
  }).length;
}

/**
 * The button's name is the label and its description is the sentence, so screen
 * readers have the sentence with the popover closed; the popover repeats it for
 * the eye only, so no `aria-expanded` announces it. The popover is portalled with `position: fixed`, because the
 * marks sit in lists and tables that scroll and would cut it off.
 */
function MarkWithSentence({ outcome, sentence, className }: MarkProps & { sentence: string }) {
  const text = useAuditCorrectionText();
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, left: 0 });
  const markRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const sentenceId = useId();
  const label = text.label(outcome);

  useEffect(() => {
    if (!open) return;
    // `pointerdown`, not `mousedown`: iOS sends no mouse events for a tap on plain text.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!markRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    // In the capture phase, so that Escape closes the popover and not the layer around it.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      // A press on the popover's text took the focus off the mark.
      markRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!markRef.current || !popoverRef.current) return;
      const mark = markRef.current.getBoundingClientRect();
      const { width, height } = popoverRef.current.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      const below = mark.bottom + POPOVER_GAP_PX;
      const flip = below + height > viewportHeight && mark.top > viewportHeight - mark.bottom;
      setStyle({
        position: 'fixed',
        top: flip ? mark.top - POPOVER_GAP_PX - height : below,
        left: Math.max(VIEWPORT_MARGIN_PX, Math.min(mark.left, viewportWidth - width - VIEWPORT_MARGIN_PX)),
      });
    };
    // Closes when less of the mark can be seen than before. More of it is the browser
    // that scrolls a mark into view which was cut off when it was pressed.
    let seen = markRef.current && popoverRef.current ? visibleEdges(markRef.current, popoverRef.current) : 0;
    const onMove = () => {
      if (!markRef.current || !popoverRef.current) return;
      const now = visibleEdges(markRef.current, popoverRef.current);
      if (now < seen) {
        setOpen(false);
        return;
      }
      seen = now;
      place();
    };
    place();
    // Capture phase: a scroll inside any container moves the mark, and scroll events do not bubble.
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, sentence]);

  // The keys that press the button are not for the row around it.
  const keepPressKeys = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
  };

  return (
    <>
      <button
        ref={markRef}
        type="button"
        data-testid="audit-correction-mark"
        data-outcome={outcome}
        aria-label={label}
        aria-describedby={sentenceId}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
        onKeyDown={keepPressKeys}
        onKeyUp={keepPressKeys}
        onBlur={(event) => {
          // Focus moved to another control. A press on the popover's text moves it nowhere.
          if (event.relatedTarget) setOpen(false);
        }}
        className={cn(
          MARK_CLASS,
          'cursor-pointer text-left hover:bg-warning/25 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
          className,
          'min-h-6',
        )}
      >
        <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span aria-hidden="true">{label}</span>
        <span id={sentenceId} aria-hidden="true" className="sr-only">{sentence}</span>
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          data-testid="audit-correction-popover"
          aria-hidden="true"
          style={style}
          // React sends events of a portal to the row around the mark as well.
          onClick={(event) => event.stopPropagation()}
          className="z-50 w-64 max-w-[calc(100vw-1rem)] rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-lg wrap-break-word"
        >
          {sentence}
        </div>,
        document.body,
      )}
    </>
  );
}

/** On a correcting entry: which entry it corrects. Stands where another row would say how it ended. */
export function AuditCorrectsNote({ corrects, className }: { corrects: AuditCorrects; className?: string }) {
  const { t } = useTranslation('admin');
  const formatAuditAction = useAuditActionFormatter();
  return (
    <p data-testid="audit-corrects-note" className={cn('wrap-break-word text-xs font-medium text-warning-ink', className)}>
      {t('audit.correction.correctsAction', { action: formatAuditAction(corrects.action) })}
    </p>
  );
}

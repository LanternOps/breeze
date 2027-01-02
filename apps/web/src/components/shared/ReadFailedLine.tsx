import { useRef, type ComponentProps } from 'react';
import ReadFailed from './ReadFailed';
import { StateRegion } from './states/StateRegion';

interface Props extends Omit<ComponentProps<typeof ReadFailed>, 'onRetry'> {
  /** What the line stands for ("Portal"), for screen readers: after a Retry that worked the focus is there. */
  label: string;
  /** Reads again. Given only while the last read counts as failed: without it there is no line. */
  onReadAgain?: () => unknown;
  className?: string;
}

/**
 * `ReadFailed` for a part that is simply absent when it has nothing to show, so that
 * nobody would miss it. Draw it always, beside the part: it takes no place until a
 * read has failed, and then stays, so that Retry does not lose the keyboard focus.
 */
export default function ReadFailedLine({ label, onReadAgain, className, ...notice }: Props) {
  const everFailed = useRef(false);
  if (onReadAgain) everFailed.current = true;
  if (!everFailed.current) return null;
  return (
    <StateRegion label={label} className={className}>
      {onReadAgain && <ReadFailed {...notice} onRetry={onReadAgain} />}
    </StateRegion>
  );
}

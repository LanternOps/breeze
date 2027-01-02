import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { MentionIndex } from '../ai/mentionIndex';
import { nextMoves } from './nextMoves';

/**
 * One-tap replies under Wisp's last message (nextMoves.ts), in the words the
 * technician would type, so tapping one and typing it are the same turn.
 */
export default function WispNextMoves({ reply, names, onSend }: { reply: string; names: MentionIndex; onSend: (prompt: string) => void }) {
  const { t } = useTranslation('ai');
  const moves = useMemo(() => nextMoves(reply, names), [reply, names]);
  if (moves.length === 0) return null;
  return (
    <div role="group" aria-label={t('wisp.nextMoves.label')} className="flex flex-wrap gap-2">
      {moves.map((move) => (
        <button
          key={move.kind === 'about' ? move.name : move.kind}
          type="button"
          data-testid="wisp-next-move"
          onClick={() => onSend(move.kind === 'about' ? t('wisp.nextMoves.aboutPrompt', { name: move.name }) : t('wisp.nextMoves.acceptPrompt'))}
          className={`rounded-full border px-3 py-1 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${move.kind === 'accept' ? 'border-primary/50 font-medium text-primary' : ''}`}
        >
          {move.kind === 'about' ? t('wisp.nextMoves.about', { name: move.name }) : t('wisp.nextMoves.accept')}
        </button>
      ))}
    </div>
  );
}

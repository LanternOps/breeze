import { useT } from '../i18n/uiContext';

/** The empty chat's starters (spec §3.3). Pressing one sends it as the first message. */
export const SUGGESTED_PROMPT_KEYS = [
  'chat.suggest.slow',
  'chat.suggest.printer',
  'chat.suggest.password',
  'chat.suggest.wifi',
] as const;

export function SuggestedPrompts({ onPick }: { onPick: (text: string) => void }) {
  const t = useT();
  return (
    <div className="ws-suggest" role="group" aria-label={t('chat.suggest.label')}>
      {SUGGESTED_PROMPT_KEYS.map((key) => {
        const text = t(key);
        return (
          <button key={key} type="button" className="ws-suggest-chip" onClick={() => onPick(text)}>
            {text}
          </button>
        );
      })}
    </div>
  );
}

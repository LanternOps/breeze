import { createContext, Fragment, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { WispMention } from '@breeze/shared';
import { mentionIndex, splitByMentions, type MentionIndex } from './mentionIndex';

const EMPTY = mentionIndex([]);
const ChatMentionsContext = createContext<MentionIndex>(EMPTY);

/** The names the server found in this conversation. Without a provider every name stays plain text. */
export function ChatMentionsProvider({ value, children }: { value: MentionIndex; children: ReactNode }) {
  return <ChatMentionsContext.Provider value={value}>{children}</ChatMentionsContext.Provider>;
}

export const useChatMentions = (): MentionIndex => useContext(ChatMentionsContext);

/**
 * A device, ticket or customer Wisp named, as a quiet link to its page. A
 * device that is offline now carries a hollow dot and says so to a screen
 * reader. An online one is not marked: Wisp mostly names devices with a
 * problem, and a green dot beside a failing server reads as "fine".
 */
export function MentionLink({ mention }: { mention: WispMention }) {
  const { t } = useTranslation(['ai', 'common']);
  const state = mention.kind !== 'device' ? null : mention.status === 'online' ? 'online' : mention.status === 'offline' ? 'offline' : null;
  const stateLabel = state && (state === 'offline' ? t('common:states.offline') : t('common:states.online'));
  return (
    <a
      href={mention.href}
      data-testid={`wisp-mention-${mention.kind}`}
      title={stateLabel ? `${mention.label} · ${stateLabel}` : mention.label}
      aria-label={state === 'offline' ? `${mention.name} (${stateLabel})` : undefined}
      className="rounded-sm font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {state === 'offline' && (
        <span aria-hidden="true" data-state="offline" className="mr-1 inline-block h-1.5 w-1.5 rounded-full border border-muted-foreground align-middle" />
      )}
      {mention.name}
    </a>
  );
}

/** Plain text with its known names as links (posts, brief lines). */
export function MentionText({ text }: { text: string }) {
  const index = useChatMentions();
  return (
    <>
      {splitByMentions(text, index).map((part, i) => (
        <Fragment key={i}>{typeof part === 'string' ? part : <MentionLink mention={part} />}</Fragment>
      ))}
    </>
  );
}

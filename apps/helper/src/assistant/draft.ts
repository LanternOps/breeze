import { createContext, useContext } from 'react';

/**
 * The assistant composer's draft. The shell owns one draft so text survives
 * moving the chat between the Assistant tab and the side panel beside Files.
 */
export interface ChatDraft {
  draft: string;
  setDraft: (value: string) => void;
}

export const ChatDraftContext = createContext<ChatDraft | null>(null);

export function useChatDraft(): ChatDraft {
  const ctx = useContext(ChatDraftContext);
  if (!ctx) throw new Error('useChatDraft must be used inside the Assist shell');
  return ctx;
}

import { describe, expect, it } from 'vitest';
import { scanEnglishCatalogue, type VocabularyRule } from './aiVocabularyGuard';

// Spec §6: the chat door is "Breeze AI" (speaking as Wisp under a grant).
const CHAT_RULES: VocabularyRule[] = [
  { name: 'AI Assistant', pattern: /\bAI Assistant\b/ },
  { name: 'Breeze AI Assistant', pattern: /\bBreeze AI Assistant\b/ },
  { name: 'AI assistant (lowercase)', pattern: /\bAI assistant\b/ },
  { name: 'the assistant', pattern: /\bthe assistant\b/i },
  { name: 'AI chat', pattern: /\bAI chat\b/ },
  { name: 'Breeze AI chat', pattern: /\bBreeze AI chat\b/ },
  { name: 'Wisp chats', pattern: /\bWisp chats\b/ },
];

const ALLOW = new Set<string>([
  // Breeze AI for Office names the product in the same string or heading (spec §6):
  'ai:aiForOfficePage.description',
  'ai:policyEditor.assistant',
  'ai:policyEditor.whoCanUse',
  // Customer-facing disclosure: the required wording says "AI assistant" on purpose.
  'settings:aiAgentsPage.fields.ticketReplyModeReview',
  'settings:aiAgentsPage.fields.ticketReplyModeHint',
  'settings:aiAgentsPage.summary.runsWhen.ticketReplyReview',
  'settings:ticketing.aiReplyDisclosure.description',
  'settings:ticketing.aiReplyDisclosure.placeholder',
  'settings:ticketing.aiReplyDisclosure.lockedPrefix',
  // Staff-feed badge on a reviewed AI reply: the same required disclosure wording.
  'tickets:ticketFeed.aiReplyBadge',
  // Reviewed-reply card: the buttons, hints and hold sentences name the sender
  // exactly as the customer sees it ("the AI assistant").
  'tickets:ticketWorkbench.aiDraft.sendAsAi',
  'tickets:ticketWorkbench.aiDraft.reviewHint',
  'tickets:ticketWorkbench.aiDraft.sentAsAi',
  'tickets:ticketWorkbench.aiDraft.heldTitle',
  'tickets:ticketWorkbench.aiDraft.stepUpNeedsDevice',
  'tickets:ticketWorkbench.aiDraft.hold.reply_class_not_allowed',
  'tickets:ticketWorkbench.aiDraft.hold.reply_consecutive_limit',
  'tickets:ticketWorkbench.aiDraft.hold.reply_daily_cap',
  'tickets:ticketWorkbench.aiDraft.hold.reply_mode_inactive',
  'tickets:ticketWorkbench.aiDraft.hold.reply_channel_unpinned',
  // The end user's assistant in Breeze Assist on their own computer, not the
  // staff chat door (#13240 W07, spec §5.7): the link and the provenance line
  // say whose words the technician is reading.
  'tickets:ticketFocus.requester.assist.conversation.open',
  'tickets:ticketFocus.requester.assist.conversation.provenance',
  // The audit label for opening that conversation names it the same way.
  'admin:audit.actions.ticket.assist_conversation.view',
]);

describe('AI vocabulary — chat family', () => {
  it('retired chat nouns do not appear in the English catalogue', () => {
    expect(scanEnglishCatalogue(CHAT_RULES, ALLOW)).toEqual([]);
  });
});

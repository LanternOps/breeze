import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { reportInternalError } from '../../../lib/errorReporting';
import { useApprovalTheme, type, spacing, radii } from '../../../theme';
import { fetchTicketReplyDetail } from '../../../services/approvals';
import {
  TICKET_REPLY_EDIT_NOTE,
  TICKET_REPLY_TITLE,
  TICKET_REPLY_UNREADABLE,
  ticketReplyRecipientLine,
  type TicketReplyDetailDto,
} from '../ticketReplyCopy';

interface Props {
  approvalId: string;
  /** Fires with the loaded detail (null while loading or on a failed load). */
  onDetailChange: (detail: TicketReplyDetailDto | null) => void;
}

/**
 * Read-only card for an AI reply to a customer. Shows the recipient and the
 * exact text that will be published, or says it changed. No edit control:
 * the web is where the text is edited.
 */
export function TicketReplyDetails({ approvalId, onDetailChange }: Props) {
  const theme = useApprovalTheme('dark');
  const [detail, setDetail] = useState<TicketReplyDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setError(null);
    onDetailChange(null);
    fetchTicketReplyDetail(approvalId)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        onDetailChange(result);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        reportInternalError(err, 'approvals.ticketReply');
        setError("Couldn't load this reply. Try again.");
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalId]);

  return (
    <View
      style={{
        marginHorizontal: spacing[6],
        marginTop: spacing[5],
        padding: spacing[4],
        borderRadius: radii.md,
        backgroundColor: theme.bg2,
        borderColor: theme.border,
        borderWidth: 1,
      }}
    >
      <Text style={[type.metaCaps, { color: theme.textLo }]}>{TICKET_REPLY_TITLE.toUpperCase()}</Text>
      {error ? (
        <Text style={[type.meta, { color: theme.textHi, marginTop: spacing[2] }]}>{error}</Text>
      ) : detail === null ? (
        <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[2] }]}>Loading the reply...</Text>
      ) : detail.readable ? (
        <>
          <Text style={[type.meta, { color: theme.textMd, marginTop: spacing[2] }]} selectable>
            {ticketReplyRecipientLine(detail)}
            {detail.ticketNumber ? `  ·  ${detail.ticketNumber}` : ''}
          </Text>
          <Text style={[type.meta, { color: theme.textHi, marginTop: spacing[3] }]} selectable>
            {detail.content}
          </Text>
          <Text style={[type.meta, { color: theme.textLo, marginTop: spacing[3] }]}>
            {TICKET_REPLY_EDIT_NOTE}
          </Text>
        </>
      ) : (
        <Text style={[type.meta, { color: theme.textHi, marginTop: spacing[2] }]}>
          {TICKET_REPLY_UNREADABLE}
        </Text>
      )}
    </View>
  );
}

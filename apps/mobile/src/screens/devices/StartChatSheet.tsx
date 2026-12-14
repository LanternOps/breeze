import { randomUUID } from 'expo-crypto';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View,
} from 'react-native';

import { navigateToTicket, navigationRef } from '../../navigation/navigationRef';
import {
  getAssistRecipients, startAssistRequest, startFailure, type AssistRecipients,
} from '../../services/assistStart';
import { radii, spacing, type, useApprovalTheme } from '../../theme';
import { chatCopy as copy, explanationSentence, messageLimitCopy, refusalCopy, startErrorCopy } from './startChatCopy';
import {
  afterFailure, canSend, chatAvailability, createStartChatDraft, editDraft, initialRecipient,
  orderRecipients, prepareSend, reconcileRecipients, subjectLimit, type StartChatDraft,
} from './startChatForm';

interface Props {
  deviceId: string;
  hostname: string;
  offline: boolean;
}

export function StartChatSheet({ deviceId, hostname, offline }: Props) {
  const theme = useApprovalTheme('dark');
  const [visible, setVisible] = useState(false);
  const [revision, setRevision] = useState(0);
  const [accounts, setAccounts] = useState<AssistRecipients | null>(null);
  const [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState<StartChatDraft | null>(null);
  const [sendError, setSendError] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    let current = true;
    getAssistRecipients(deviceId).then(result => {
      if (!current) return;
      const recipients = orderRecipients(result.recipients);
      setAccounts({ ...result, recipients });
      setDraft(previous => previous
        ? reconcileRecipients(previous, recipients)
        : createStartChatDraft(initialRecipient(recipients)));
    }).catch(error => {
      if (current) setLoadError(startErrorCopy(startFailure(error)));
    });
    return () => { current = false; };
  }, [deviceId, revision]);

  function reload() {
    setAccounts(null);
    setLoadError('');
    setRevision(value => value + 1);
  }

  function open() {
    setDraft(null);
    setSendError('');
    setVisible(true);
    reload();
  }

  function close() {
    if (inFlight.current) return;
    setVisible(false);
    setDraft(null);
  }

  const { enabled, reason } = chatAvailability(accounts);
  const selected = accounts?.recipients.find(account => account.ref === draft?.recipientRef);
  const limitNotice = draft && messageLimitCopy(draft.message);
  const ready = enabled && !!selected && !!draft && canSend({ ...draft, sending });

  function edit(change: Parameters<typeof editDraft>[1]) {
    setDraft(previous => previous && editDraft(previous, change));
    setSendError('');
  }

  async function send() {
    // Block a second press even before React renders the disabled button.
    if (inFlight.current || !ready || !draft) return;
    const attempt = prepareSend(draft, randomUUID);
    if (!attempt) return;
    inFlight.current = true;
    setSending(true);
    setSendError('');
    setDraft(attempt.draft);
    const result = await startAssistRequest(deviceId, attempt.body);
    inFlight.current = false;
    setSending(false);
    if (result.ok) {
      close();
      navigateToTicket(result.ticketId, { composeMode: 'reply', focusComposer: true, joinLive: true });
      return;
    }
    setDraft(afterFailure(attempt.draft, result.reason));
    setSendError(startErrorCopy(result));
    if (result.reason === 'recipient_changed') reload();
  }

  const field = {
    color: theme.textHi, backgroundColor: theme.bg2, borderRadius: radii.md, padding: spacing[3],
  };
  const button = { padding: spacing[4], borderRadius: radii.lg, alignItems: 'center' as const };
  const feedback = (
    <>
      {loadError || reason ? (
        <Text testID="start-chat-unavailable" accessibilityRole="alert" style={[type.body, { color: theme.textMd }]}>
          {reason ? refusalCopy(reason) : loadError}
        </Text>
      ) : null}
      {loadError ? (
        <Pressable testID="start-chat-retry" accessibilityRole="button" accessibilityLabel={copy.retry} onPress={reload}>
          <Text style={[type.bodyMd, { color: theme.brand }]}>{copy.retry}</Text>
        </Pressable>
      ) : null}
      {reason === 'no_recipient' && (
        <Pressable
          testID="start-chat-create-ticket" accessibilityRole="link" accessibilityLabel={copy.create}
          onPress={() => {
            close();
            navigationRef.navigate('TicketsTab', { screen: 'CreateTicket', initial: false });
          }}
        >
          <Text style={[type.bodyMd, { color: theme.brand }]}>{copy.create}</Text>
        </Pressable>
      )}
    </>
  );

  return (
    <View style={{ marginTop: spacing[3], gap: spacing[2] }}>
      <Pressable
        testID="start-chat" accessibilityRole="button" accessibilityLabel={copy.start}
        accessibilityState={{ disabled: !enabled, busy: !accounts && !loadError }}
        disabled={!enabled} onPress={open}
        style={[button, { borderWidth: 1, borderColor: theme.border, opacity: enabled ? 1 : 0.5 }]}
      >
        <Text style={[type.bodyMd, { color: theme.textHi }]}>{copy.start}</Text>
      </Pressable>
      {!visible && feedback}
      <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
          <Pressable
            accessible={false} onPress={close}
            style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' }}
          >
            <Pressable
              testID="start-chat-sheet" accessible={false} onPress={event => event.stopPropagation()}
              style={{
                backgroundColor: theme.bg1, maxHeight: '80%', paddingTop: spacing[5],
                borderTopLeftRadius: radii.xl, borderTopRightRadius: radii.xl,
              }}
            >
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: spacing[6] }}>
                <Text accessibilityRole="header" style={[type.title, { color: theme.textHi }]}>{copy.start}</Text>
                <Pressable testID="start-chat-close" accessibilityRole="button" accessibilityLabel={copy.close}
                  onPress={close} disabled={sending} hitSlop={10}>
                  <Text style={[type.bodyMd, { color: theme.brand }]}>{copy.close}</Text>
                </Pressable>
              </View>
              {sendError ? (
                <Text testID="start-chat-error" accessibilityRole="alert"
                  style={[type.body, { color: theme.warning, paddingHorizontal: spacing[6], marginTop: spacing[2] }]}>
                  {sendError}
                </Text>
              ) : null}
              <ScrollView keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ padding: spacing[6], paddingBottom: spacing[10], gap: spacing[3] }}>
                {!accounts && !loadError && <ActivityIndicator accessibilityLabel={copy.loading} color={theme.brand} />}
                {visible && feedback}
                {enabled && accounts && draft && (
                  <>
                    <Text style={[type.bodyMd, { color: theme.textHi }]}>{copy.account}</Text>
                    {accounts.recipients.map((account, index) => {
                      const active = selected === account;
                      const label = account.signedInNow ? `${account.displayName} · ${copy.signedIn}` : account.displayName;
                      return (
                        <Pressable key={account.ref} testID={`start-chat-account-${index}`}
                          accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: active }}
                          disabled={sending} onPress={() => edit({ recipientRef: account.ref })}
                          style={[field, { borderWidth: 1, borderColor: active ? theme.brand : theme.border }]}>
                          <Text style={[type.body, { color: theme.textHi }]}>{label}</Text>
                        </Pressable>
                      );
                    })}
                    {selected?.openRequests.map((request, index) => (
                      <View key={request.ticketId}>
                        <Text style={[type.body, { color: theme.textMd }]}>{request.number} · {request.subject}</Text>
                        <Pressable testID={`start-chat-open-ticket-${index}`} accessibilityRole="link"
                          accessibilityLabel={`${copy.open} ${request.number}`} disabled={sending}
                          onPress={() => { close(); navigateToTicket(request.ticketId); }}>
                          <Text style={[type.bodyMd, { color: theme.brand }]}>{copy.open}</Text>
                        </Pressable>
                      </View>
                    ))}
                    <Text style={[type.bodyMd, { color: theme.textHi }]}>{copy.message}</Text>
                    <TextInput testID="start-chat-message" accessibilityLabel={copy.message}
                      multiline editable={!sending} value={draft.message}
                      style={[type.body, field, { minHeight: 100, textAlignVertical: 'top' }]}
                      onChangeText={message => edit({ message })} />
                    {limitNotice && (
                      <Text testID="start-chat-limit" accessibilityRole="alert" style={[type.body, { color: theme.warning }]}>
                        {limitNotice}
                      </Text>
                    )}
                    <Text style={[type.bodyMd, { color: theme.textHi }]}>{copy.subject}</Text>
                    <TextInput testID="start-chat-subject" accessibilityLabel={copy.subject}
                      editable={!sending} maxLength={subjectLimit} value={draft.subject} style={[type.body, field]}
                      onChangeText={subject => edit({ subject })} />
                    {selected && (
                      <Text testID="start-chat-explanation" style={[type.body, { color: theme.textMd }]}>
                        {explanationSentence({ name: selected.displayName, hostname, offline })}
                      </Text>
                    )}
                    <Pressable testID="start-chat-send" accessibilityRole="button" accessibilityLabel={copy.send}
                      accessibilityState={{ disabled: !ready, busy: sending }} disabled={!ready} onPress={send}
                      style={[button, { backgroundColor: theme.brand, opacity: ready ? 1 : 0.5 }]}>
                      {sending ? <ActivityIndicator color={theme.bg0} /> :
                        <Text style={[type.bodyMd, { color: theme.bg0 }]}>{copy.send}</Text>}
                    </Pressable>
                  </>
                )}
              </ScrollView>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

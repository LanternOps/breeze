import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { palette, radii, spacing, type } from '../../theme';
import { useAppDispatch, useAppSelector } from '../../store';
import { showNewestTickets } from '../../store/ticketsSlice';
import { createTicket, type TicketPriority } from '../../services/tickets';
import { listOrganizations } from '../../services/organizations';
import { listOrgContacts } from '../../services/orgContacts';
import { listAssignableUsers } from '../../services/users';
import type { TicketsStackParamList } from '../../navigation/MainNavigator';
import { useToast } from '../../components/toast/ToastHost';
import { reportInternalError } from '../../lib/errorReporting';
import { useNetworkConnected } from '../../lib/useNetworkConnected';

import { priorityColor, priorityLabel } from './ticketCopy';
import {
  assigneeOptions,
  buildCreateTicketBody,
  canSubmitTicket,
  contactOptions,
  contactSelectionForOrg,
  defaultAssigneeId,
  DEFAULT_TICKET_PRIORITY,
  isExpectedAssigneeLoadFailure,
  isExpectedContactLoadFailure,
  NO_CONTACT_LABEL,
  preselectOrg,
  SUBJECT_MAX_LENGTH,
  TICKET_PRIORITY_OPTIONS,
  type AssigneeUser,
  type OrgContactOption,
  type OrgOption,
} from './createTicketForm';
import { newTicketFailureCopy, saveFailure } from './saveFailure';
import { beginSend, endSend, isSending, newTicketSendKey, onSendEnd } from './sendTracker';
import {
  beginNewTicketSend,
  dropSentTicketDraft,
  endNewTicketSend,
  loadNewTicketDraft,
  saveNewTicketDraft,
  type NewTicketDraft,
} from './ticketDrafts';
import { OrgPickerSheet } from './components/OrgPickerSheet';
import { AssigneePickerSheet } from './components/AssigneePickerSheet';
import { ContactPickerSheet } from './components/ContactPickerSheet';

type Nav = NativeStackNavigationProp<TicketsStackParamList, 'CreateTicket'>;

export function CreateTicketScreen() {
  const userId = useAppSelector((state) => state.auth.user?.id ?? null);
  return <CreateTicketWithDraft key={userId ?? ''} userId={userId} />;
}

/** Reads the draft before the form exists, so it cannot write over new text. */
function CreateTicketWithDraft({ userId }: { userId: string | null }) {
  const [draft, setDraft] = useState<NewTicketDraft | null | undefined>(
    userId === null ? null : undefined
  );
  useEffect(() => {
    if (userId === null) return;
    let cancelled = false;
    void loadNewTicketDraft(userId).then((found) => {
      if (!cancelled) setDraft(found);
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (draft === undefined) {
    return (
      <View style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={palette.dark.textLo} accessibilityLabel="Loading draft" />
      </View>
    );
  }
  return <CreateTicketForm userId={userId} draft={draft} />;
}

function CreateTicketForm({ userId, draft }: { userId: string | null; draft: NewTicketDraft | null }) {
  const navigation = useNavigation<Nav>();
  const dispatch = useAppDispatch();
  const connected = useNetworkConnected();
  const user = useAppSelector((state) => state.auth.user);

  const [orgs, setOrgs] = useState<OrgOption[] | null>(null);
  const [orgTotal, setOrgTotal] = useState(0);
  const [orgSearch, setOrgSearch] = useState('');
  const [orgError, setOrgError] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string | null>(draft?.orgId ?? null);
  /** The draft's customer may not be on the first page of the list. */
  const [orgName, setOrgName] = useState<string | null>(draft?.orgName ?? null);
  const [orgSheetVisible, setOrgSheetVisible] = useState(false);

  const [staff, setStaff] = useState<AssigneeUser[]>([]);
  const [assigneeId, setAssigneeId] = useState<string | null>(() =>
    draft === null ? defaultAssigneeId(user) : draft.assigneeId
  );
  const [assigneeSheetVisible, setAssigneeSheetVisible] = useState(false);

  // #5367: the requester contact. `null` contacts = still loading for the
  // current org; `contactsForbidden` hides the row outright for a technician
  // without `organizations:read` (see isExpectedContactLoadFailure).
  const [contacts, setContacts] = useState<OrgContactOption[] | null>(null);
  const [contactsForbidden, setContactsForbidden] = useState(false);
  const [contactId, setContactId] = useState<string | null>(draft?.contactId ?? null);
  const [contactSearch, setContactSearch] = useState('');
  const [contactSheetVisible, setContactSheetVisible] = useState(false);

  const [subject, setSubject] = useState(draft?.subject ?? '');
  const [description, setDescription] = useState(draft?.description ?? '');
  const [priority, setPriority] = useState<TicketPriority>(draft?.priority ?? DEFAULT_TICKET_PRIORITY);
  const [restored, setRestored] = useState(draft !== null);
  /** Stays until the ticket is made or started over: a later refusal says nothing about the first try. */
  const [maybeSaved, setMaybeSaved] = useState(draft?.maybeSaved ?? false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // Outside this screen, because a send outlives it: see sendTracker.ts.
  const sendKey = newTicketSendKey(userId);
  const [busy, setBusy] = useState(() => isSending(sendKey));
  const { show: showToast } = useToast();

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const form: NewTicketDraft = {
    orgId, orgName, contactId, subject, description, priority, assigneeId, maybeSaved,
  };
  const formRef = useRef(form);
  formRef.current = form;
  /** Once the ticket exists, nothing of this form may come back as a draft. */
  const done = useRef(false);
  const seeded = useRef(false);
  useEffect(() => {
    // The first run only repeats what was just read.
    if (!seeded.current) {
      seeded.current = true;
      return;
    }
    if (userId !== null && !done.current) void saveNewTicketDraft(userId, formRef.current);
  }, [userId, orgId, orgName, contactId, subject, description, priority, assigneeId, maybeSaved]);

  useEffect(() => {
    setBusy(isSending(sendKey));
    // Not called once the person has left, so an answer that arrives late does
    // not take them away from where they are.
    return onSendEnd(sendKey, (result) => {
      setBusy(false);
      if (result.ok) {
        done.current = true;
        // Land on the ticket itself. `replace` keeps Back from returning to a
        // half-filled form; the list refetches on focus (TicketsScreen's
        // useFocusEffect), so the new ticket is there when the user gets back.
        if (result.createdId) navigation.replace('TicketDetail', { ticketId: result.createdId });
      } else if (result.failure?.maybeSaved) {
        setMaybeSaved(true);
      } else {
        setRefusal(result.failure?.text ?? null);
      }
    });
  }, [sendKey, navigation]);

  const loadOrgs = useCallback(
    async (search: string) => {
      setOrgError(null);
      try {
        const result = await listOrganizations(search);
        setOrgs(result.orgs);
        setOrgTotal(result.total);
        // Only preselect on the unfiltered load: a search result of one org is
        // the user narrowing, not the app choosing for them.
        if (!search) setOrgId((current) => current ?? preselectOrg(result.orgs, user?.organizationId));
      } catch (err) {
        reportInternalError(err, 'CreateTicketScreen.loadOrgs');
        setOrgs([]);
        setOrgError('Could not load organizations. Pull to retry.');
      }
    },
    [user?.organizationId]
  );

  useEffect(() => {
    void loadOrgs('');
  }, [loadOrgs]);

  // #5188: assignable staff for the picker. Degrades silently to
  // Unassigned + "(you)" on failure — `assigneeOptions` already handles an
  // empty list, so there is no error state or toast here. A 403 (tech without
  // `users:read`) is the permission model working and is not reported at all;
  // anything else goes to Sentry via reportInternalError.
  useEffect(() => {
    let cancelled = false;
    listAssignableUsers()
      .then((users) => {
        if (!cancelled) setStaff(users);
      })
      .catch((err) => {
        if (isExpectedAssigneeLoadFailure(err)) return;
        reportInternalError(err, 'CreateTicketScreen.loadAssignableUsers');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // #5367: contacts are ORG-SCOPED, so this refetches on every org change and
  // the in-flight result of the previous org is discarded rather than shown
  // against the new one. A failure leaves the row visible but empty ("No
  // contact" only) — the field is optional, so it must never block the form.
  useEffect(() => {
    if (!orgId) {
      setContacts(null);
      return;
    }
    let cancelled = false;
    setContacts(null);
    listOrgContacts(orgId)
      .then((rows) => {
        if (!cancelled) setContacts(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        setContacts([]);
        if (isExpectedContactLoadFailure(err)) {
          setContactsForbidden(true);
          return;
        }
        reportInternalError(err, 'CreateTicketScreen.loadOrgContacts');
      });
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  const contactChoices = useMemo(
    () => (contacts === null ? null : contactOptions(contacts, contactSearch)),
    [contacts, contactSearch]
  );
  const contactLabel =
    (contacts === null ? null : contactOptions(contacts).find((o) => o.id === contactId)?.label) ??
    NO_CONTACT_LABEL;

  const me: AssigneeUser | null = user ? { id: user.id, name: user.name, email: user.email } : null;
  const assigneeChoices = useMemo(() => assigneeOptions(staff, me), [staff, me]);
  const assigneeLabel = assigneeChoices.find((o) => o.id === assigneeId)?.label ?? 'Unassigned';

  const submit = async () => {
    const built = buildCreateTicketBody({
      orgId,
      subject,
      description,
      priority,
      assigneeId,
      requesterContactId: contactId,
    });
    if (!built.ok || !beginSend(sendKey)) return;
    // #5171: without this, the spinner ran with the keyboard still up, and
    // `navigation.replace('TicketDetail', …)` below swapped in the next
    // screen with the keyboard still floating over it and the note field
    // eligible to inherit focus — same class as the MFA fix (#5104).
    Keyboard.dismiss();
    setBusy(true);
    setRefusal(null);
    const connectedWhenSent = connected;
    // Before the request: the system may close the app while it runs.
    if (userId !== null) await beginNewTicketSend(userId);
    try {
      const created = await createTicket(built.body);
      if (userId !== null) void dropSentTicketDraft(userId);
      endSend(sendKey, { ok: true, sent: subject, createdId: created.id });
    } catch (err) {
      reportInternalError(err, 'CreateTicketScreen.submit');
      const failure = saveFailure(err, newTicketFailureCopy, connectedWhenSent);
      // Directly, because the form may be gone by now.
      if (userId !== null) void endNewTicketSend(userId, failure.maybeSaved);
      endSend(sendKey, { ok: false, failure });
      if (!mounted.current) {
        showToast({ kind: 'error', text: `New ticket not confirmed. ${failure.text}` });
      }
    }
  };

  const openList = () => {
    // Everything that is open, newest first, so that the ticket is at the top if it was saved.
    dispatch(showNewestTickets());
    navigation.popTo('Tickets');
  };

  const startOver = () => {
    setSubject('');
    setDescription('');
    setPriority(DEFAULT_TICKET_PRIORITY);
    setContactId(null);
    setContactsForbidden(false);
    setOrgId(orgs === null ? null : preselectOrg(orgs, user?.organizationId));
    setOrgName(null);
    setAssigneeId(defaultAssigneeId(user));
    setMaybeSaved(false);
    setRefusal(null);
    setRestored(false);
  };

  const sendable = canSubmitTicket({ orgId, subject, busy });
  const selectedOrgName = orgs?.find((o) => o.id === orgId)?.name ?? (orgId === null ? null : orgName);
  // The user's own org is the only one an org-scoped technician can see, so
  // the picker is noise for them; show the name and move on.
  const lockedOrg = orgs !== null && orgs.length === 1 && orgId === orgs[0].id;

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      // iOS is handled by `automaticallyAdjustKeyboardInsets` on the
      // ScrollView below; leaving this enabled too would double-count the
      // keyboard height and open a blank band above it.
      enabled={Platform.OS !== 'ios'}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        // Drag the list down to dismiss the keyboard (the chat list already
        // does this); there is no Done button on a multiline iOS keyboard.
        keyboardDismissMode="interactive"
        // iOS: UIScrollView adds the keyboard's height to the bottom content
        // inset natively, so the composer / submit button — which live at the
        // END of this scroll content — can always be scrolled clear of it.
        // KeyboardAvoidingView's padding never gave scroll room, only a
        // shorter viewport, and with a 32pt bottom pad the last field sat
        // under a ~300pt keyboard with nowhere to go.
        automaticallyAdjustKeyboardInsets
      >
        {restored ? (
          <View style={styles.draftRow}>
            <Text style={styles.draftText}>Draft restored</Text>
            <Pressable
              onPress={startOver}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Start over. Removes the draft."
              accessibilityState={{ disabled: busy }}
              style={[styles.smallButton, busy && styles.submitDisabled]}
            >
              <Text style={styles.smallButtonText}>Start over</Text>
            </Pressable>
          </View>
        ) : null}
        <Text style={styles.label}>ORGANIZATION</Text>
        {orgs === null ? (
          <ActivityIndicator color={palette.dark.textLo} style={styles.spinner} />
        ) : lockedOrg ? (
          <Text style={styles.lockedOrg}>{orgs[0].name}</Text>
        ) : (
          <>
            {/*
              #5188: was every org rendered as a full-width row (15+ on a
              5-org MSP plus test orgs), pushing Subject/Description off the
              fold — now a single row that opens the search + list in a sheet.
            */}
            <Pressable
              onPress={() => setOrgSheetVisible(true)}
              accessibilityRole="button"
              style={styles.selectorRow}
            >
              <Text
                style={[styles.selectorText, selectedOrgName === null && styles.selectorPlaceholder]}
                numberOfLines={1}
              >
                {selectedOrgName ?? 'Choose organization'}
              </Text>
              <Text style={styles.chevron}>{'›'}</Text>
            </Pressable>
            {orgError ? (
              <Pressable onPress={() => void loadOrgs(orgSearch)} accessibilityRole="button">
                <Text style={styles.error}>{orgError}</Text>
              </Pressable>
            ) : null}
          </>
        )}

        {contactsForbidden ? null : (
          <>
            <Text style={styles.label}>CONTACT</Text>
            <Pressable
              onPress={() => setContactSheetVisible(true)}
              accessibilityRole="button"
              accessibilityState={{ disabled: !orgId }}
              disabled={!orgId}
              style={[styles.selectorRow, !orgId && styles.selectorDisabled]}
            >
              <Text
                style={[styles.selectorText, contactId === null && styles.selectorPlaceholder]}
                numberOfLines={1}
              >
                {contactLabel}
              </Text>
              <Text style={styles.chevron}>{'\u203a'}</Text>
            </Pressable>
          </>
        )}

        <Text style={styles.label}>SUBJECT</Text>
        <TextInput
          style={styles.input}
          placeholder="What is wrong?"
          placeholderTextColor={palette.dark.textLo}
          value={subject}
          onChangeText={setSubject}
          editable={!busy}
          maxLength={SUBJECT_MAX_LENGTH}
          returnKeyType="next"
          accessibilityLabel="Subject"
        />

        <Text style={styles.label}>DESCRIPTION</Text>
        <TextInput
          style={[styles.input, styles.multiline]}
          placeholder="Optional details, steps tried, who reported it"
          placeholderTextColor={palette.dark.textLo}
          value={description}
          onChangeText={setDescription}
          editable={!busy}
          multiline
          accessibilityLabel="Description"
        />

        <Text style={styles.label}>PRIORITY</Text>
        <View style={styles.priorityRow}>
          {TICKET_PRIORITY_OPTIONS.map((option) => {
            const active = option === priority;
            return (
              <Pressable
                key={option}
                onPress={() => setPriority(option)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.chip, active && styles.chipActive]}
              >
                <View style={[styles.priorityDot, { backgroundColor: priorityColor(option) }]} />
                <Text style={[styles.chipText, active && styles.chipTextActive]}>{priorityLabel(option)}</Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.label}>ASSIGNEE</Text>
        <Pressable
          onPress={() => setAssigneeSheetVisible(true)}
          accessibilityRole="button"
          style={styles.selectorRow}
        >
          <Text style={styles.selectorText} numberOfLines={1}>
            {assigneeLabel}
          </Text>
          <Text style={styles.chevron}>{'›'}</Text>
        </Pressable>

        {maybeSaved && !busy ? (
          <View style={styles.notice}>
            <Text style={styles.noticeText} accessibilityRole="alert">
              {newTicketFailureCopy.maybeSaved}
            </Text>
            <Pressable onPress={openList} accessibilityRole="button" style={styles.smallButton}>
              <Text style={styles.smallButtonText}>Open ticket list</Text>
            </Pressable>
          </View>
        ) : null}
        {refusal ? (
          <Text style={[styles.error, styles.notice]} accessibilityRole="alert">
            {refusal}
          </Text>
        ) : null}

        <Pressable
          onPress={() => void submit()}
          disabled={!sendable}
          accessibilityRole="button"
          accessibilityLabel={busy ? 'Creating ticket' : 'Create ticket'}
          accessibilityState={{ disabled: !sendable, busy }}
          style={[styles.submit, !sendable && styles.submitDisabled]}
        >
          {busy ? (
            <ActivityIndicator color={palette.dark.textHi} />
          ) : (
            <Text style={styles.submitText}>Create ticket</Text>
          )}
        </Pressable>
      </ScrollView>
      <OrgPickerSheet
        visible={orgSheetVisible}
        orgs={orgs}
        orgTotal={orgTotal}
        orgSearch={orgSearch}
        orgError={orgError}
        selectedOrgId={orgId}
        onSearchChange={(text) => {
          setOrgSearch(text);
          void loadOrgs(text);
        }}
        onRetry={() => void loadOrgs(orgSearch)}
        onSelect={(id) => {
          // #5367: contacts belong to the org, so a different org invalidates
          // the pick. Guarded by the pure helper so "reselected the same org"
          // does not silently drop a deliberate choice.
          setContactId((current) => contactSelectionForOrg({ orgId, contactId: current }, id));
          setContactSearch('');
          // Only a REAL org change re-opens the question of whether contacts
          // are readable. Reselecting the same org changes no state the effect
          // below keys on, so clearing the flag unconditionally would unhide
          // the row without ever refetching it.
          if (id !== orgId) setContactsForbidden(false);
          setOrgId(id);
          setOrgName(orgs?.find((o) => o.id === id)?.name ?? null);
          setOrgSheetVisible(false);
        }}
        onCancel={() => setOrgSheetVisible(false)}
      />
      <ContactPickerSheet
        visible={contactSheetVisible}
        options={contactChoices}
        totalOptions={contacts?.length ?? 0}
        search={contactSearch}
        selectedId={contactId}
        onSearchChange={setContactSearch}
        onSelect={(id) => {
          setContactId(id);
          setContactSearch('');
          setContactSheetVisible(false);
        }}
        onCancel={() => setContactSheetVisible(false)}
      />
      <AssigneePickerSheet
        visible={assigneeSheetVisible}
        options={assigneeChoices}
        selectedId={assigneeId}
        onSelect={(id) => {
          setAssigneeId(id);
          setAssigneeSheetVisible(false);
        }}
        onCancel={() => setAssigneeSheetVisible(false)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.dark.bg0 },
  centered: { alignItems: 'center', justifyContent: 'center' },
  draftRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing['2'],
  },
  draftText: { ...type.meta, color: palette.dark.textMd },
  notice: { marginTop: spacing['4'], gap: spacing['2'] },
  noticeText: { ...type.body, color: palette.warning.base },
  smallButton: {
    alignSelf: 'flex-start',
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
  },
  smallButtonText: { ...type.meta, color: palette.dark.textHi },
  content: { padding: spacing['4'], paddingBottom: spacing['16'] },
  label: {
    ...type.metaCaps,
    color: palette.dark.textLo,
    marginTop: spacing['4'],
  },
  spinner: { marginTop: spacing['3'], alignSelf: 'flex-start' },
  lockedOrg: { ...type.body, color: palette.dark.textHi, marginTop: spacing['2'] },
  input: {
    ...type.body,
    color: palette.dark.textHi,
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginTop: spacing['2'],
  },
  multiline: { minHeight: 112, textAlignVertical: 'top' },
  selectorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['3'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
    marginTop: spacing['2'],
  },
  selectorText: { ...type.body, color: palette.dark.textHi, flex: 1, marginRight: spacing['2'] },
  selectorPlaceholder: { color: palette.dark.textLo },
  selectorDisabled: { opacity: 0.5 },
  chevron: { ...type.body, color: palette.dark.textLo },
  error: { ...type.meta, color: palette.deny.base, marginTop: spacing['2'] },
  priorityRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing['2'], marginTop: spacing['2'] },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing['2'],
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
  },
  chipActive: { borderColor: palette.brand.base, backgroundColor: palette.dark.bg2 },
  chipText: { ...type.meta, color: palette.dark.textMd },
  chipTextActive: { color: palette.dark.textHi },
  priorityDot: { width: 8, height: 8, borderRadius: 4 },
  submit: {
    marginTop: spacing['6'],
    paddingVertical: spacing['3'],
    borderRadius: radii.md,
    backgroundColor: palette.brand.base,
    alignItems: 'center',
  },
  submitDisabled: { opacity: 0.4 },
  submitText: { ...type.bodyMd, color: palette.dark.textHi },
});

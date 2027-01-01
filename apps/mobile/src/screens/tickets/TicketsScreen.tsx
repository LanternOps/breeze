import { useCallback, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { palette, radii, spacing, type } from '../../theme';
import { useAppDispatch, useAppSelector } from '../../store';
import {
  fetchMoreTickets,
  fetchTickets,
  selectHasMoreTickets,
  selectLoadingMoreTickets,
  selectMoreTicketsFailed,
  selectTicketListParams,
  selectTickets,
  selectTicketsError,
  selectTicketsLoaded,
  selectTicketsLoading,
  selectTicketTotal,
  setAssignee,
  setQueue,
  setReplies,
  clearNewestFirst,
} from '../../store/ticketsSlice';
import type { TicketSummary } from '../../services/tickets';
import type { TicketsStackParamList } from '../../navigation/MainNavigator';
import { relativeTime } from '../../lib/relativeTime';
import { requestArrivalCheck } from '../time/arrivalTrigger';

import {
  emptyStateCopy,
  emptyStateKind,
  listFooterCopy,
  hasUnreadReplies,
  replyFilterLabels,
  isBreached,
  priorityColor,
  priorityLabel,
  statusLabel,
  ticketRef,
} from './ticketCopy';

type Nav = NativeStackNavigationProp<TicketsStackParamList, 'Tickets'>;

function Chip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={[styles.chip, active && styles.chipActive]}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

function TicketRow({ ticket, onPress }: { ticket: TicketSummary; onPress: () => void }) {
  const breached = isBreached(ticket);
  const ref = ticketRef(ticket);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={styles.row}>
      <View style={styles.rowHeader}>
        {hasUnreadReplies(ticket) ? (
          <View accessibilityLabel={replyFilterLabels.unread} style={styles.unreadDot} />
        ) : null}
        {ref ? <Text style={styles.ref}>{ref}</Text> : null}
        <View style={[styles.priorityDot, { backgroundColor: priorityColor(ticket.priority) }]} />
        <Text style={styles.priority}>{priorityLabel(ticket.priority)}</Text>
        {breached ? <Text style={styles.breach}>SLA</Text> : null}
      </View>
      <Text style={styles.subject} numberOfLines={2}>
        {ticket.subject}
      </Text>
      <View style={styles.rowMeta}>
        <Text style={styles.meta} numberOfLines={1}>
          {statusLabel(ticket)}
          {ticket.orgName ? ` · ${ticket.orgName}` : ''}
        </Text>
        <Text style={styles.metaDim}>{relativeTime(ticket.updatedAt)}</Text>
      </View>
    </Pressable>
  );
}

export function TicketsScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<Nav>();
  const dispatch = useAppDispatch();

  const tickets = useAppSelector(selectTickets);
  const loading = useAppSelector(selectTicketsLoading);
  const error = useAppSelector(selectTicketsError);
  const loaded = useAppSelector(selectTicketsLoaded);
  const footer = listFooterCopy({
    shown: tickets.length,
    total: useAppSelector(selectTicketTotal),
    hasMore: useAppSelector(selectHasMoreTickets),
    loadingMore: useAppSelector(selectLoadingMoreTickets),
    moreFailed: useAppSelector(selectMoreTicketsFailed),
  });
  const params = useAppSelector(selectTicketListParams);
  const { statusGroup: queue, assignee, replies } = params;

  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(() => {
    return dispatch(fetchTickets(params));
  }, [dispatch, params]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    // #8211: a pull-to-refresh is the technician asking "where am I" — it
    // bypasses the arrival check's read debounce.
    requestArrivalCheck(true);
    try {
      await dispatch(fetchTickets({ ...params, page: 1 }));
    } finally {
      setRefreshing(false);
    }
  }, [dispatch, params]);
  const loadMore = () => void dispatch(fetchMoreTickets());

  const empty = emptyStateCopy(queue, assignee, replies);
  const emptyKind = emptyStateKind({ loaded, loading, error });

  return (
    <View style={[styles.screen, { paddingTop: insets.top + spacing['3'] }]}>
      <View style={styles.titleRow}>
        <Text style={styles.title}>Tickets</Text>
        <Pressable
          onPress={() => navigation.navigate('CreateTicket')}
          accessibilityRole="button"
          accessibilityLabel="New ticket"
          hitSlop={8}
          style={styles.addButton}
        >
          <Text style={styles.addButtonText}>+</Text>
        </Pressable>
      </View>

      <View style={styles.filters}>
        <Chip label="Open" active={queue === 'open'} onPress={() => dispatch(setQueue('open'))} />
        <Chip
          label="Closed"
          active={queue === 'closed'}
          onPress={() => dispatch(setQueue('closed'))}
        />
        <View style={styles.filterSpacer} />
        <Chip label="Mine" active={assignee === 'me'} onPress={() => dispatch(setAssignee('me'))} />
        <Chip label="All" active={assignee === 'all'} onPress={() => dispatch(setAssignee('all'))} />
      </View>

      <View style={[styles.filters, styles.replyFilters]}>
        {/* Only after "Open ticket list" of a new ticket; a tap ends it. */}
        {params.sort === 'newest' ? (
          <Chip label="Newest first" active onPress={() => dispatch(clearNewestFirst())} />
        ) : null}
        {(['unread', 'waiting'] as const).map(filter => (
          <Chip
            key={filter}
            label={replyFilterLabels[filter]}
            active={replies === filter}
            onPress={() => dispatch(setReplies(replies === filter ? null : filter))}
          />
        ))}
      </View>

      {/* With rows on the screen they are still the right ones, only older. With
          none, the failure stands in the place of the list below. */}
      {error && tickets.length > 0 ? (
        <View style={styles.stale} accessibilityLiveRegion="polite">
          <Text style={styles.error}>This list could not be refreshed. {error}</Text>
          <Pressable onPress={() => void load()} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.retryText}>Try again</Text>
          </Pressable>
        </View>
      ) : null}

      <FlatList
        data={tickets}
        keyExtractor={(t) => t.id}
        renderItem={({ item }) => (
          <TicketRow
            ticket={item}
            onPress={() => navigation.navigate('TicketDetail', { ticketId: item.id })}
          />
        )}
        contentContainerStyle={[
          styles.listContent,
          tickets.length === 0 && styles.listContentEmpty,
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={palette.dark.textLo}
          />
        }
        // A failed page waits for the button: trying again by itself at every
        // scroll would hide the message and ask a struggling server again.
        onEndReached={footer?.action === 'Load more' ? loadMore : undefined}
        onEndReachedThreshold={0.5}
        ListFooterComponent={
          footer === null ? undefined : (
            <View style={styles.footer}>
              <Text style={styles.metaDim} accessibilityLiveRegion="polite">
                {footer.count}
                {footer.note ? `. ${footer.note}` : ''}
              </Text>
              {footer.action ? (
                <Pressable onPress={loadMore} accessibilityRole="button" style={styles.retry}>
                  <Text style={styles.retryText}>{footer.action}</Text>
                </Pressable>
              ) : null}
            </View>
          )
        }
        ListEmptyComponent={
          // Gated on `error` as well as `loading`. A rejected fetch leaves
          // `tickets` empty, so gating on `loading` alone rendered the error
          // line and, directly beneath it, "The open queue is clear" — two
          // contradictory statements in one viewport, the reassuring one of
          // which is wrong. A tech skimming past the error acts on it.
          emptyKind === 'reading' ? (
            <View style={styles.empty} accessibilityLiveRegion="polite">
              <ActivityIndicator color={palette.dark.textLo} />
              <Text style={styles.emptyBody}>Loading tickets…</Text>
            </View>
          ) : emptyKind === 'error' ? (
            <View style={styles.empty} accessibilityLiveRegion="assertive">
              <Text style={styles.emptyTitle}>Couldn&apos;t load tickets</Text>
              <Text style={styles.emptyBody}>{error}</Text>
              <Text style={styles.emptyBody}>This list does not show what is in the queue.</Text>
              <Pressable onPress={() => void load()} accessibilityRole="button" style={styles.retry}>
                <Text style={styles.retryText}>Try again</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>{empty.title}</Text>
              <Text style={styles.emptyBody}>{empty.body}</Text>
            </View>
          )
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.dark.bg0 },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing['4'],
  },
  title: { ...type.title, color: palette.dark.textHi },
  addButton: {
    width: 32,
    height: 32,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The glyph sits a hair high in most fonts; the line height keeps it centred.
  addButtonText: { ...type.title, color: palette.dark.textHi, lineHeight: 30 },
  filters: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing['2'],
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['3'],
  },
  replyFilters: { flexWrap: 'wrap', paddingTop: 0 },
  filterSpacer: { flex: 1 },
  chip: {
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['1'],
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
  },
  chipActive: { backgroundColor: palette.brand.deep, borderColor: palette.brand.base },
  chipText: { ...type.meta, color: palette.dark.textMd },
  chipTextActive: { color: palette.dark.textHi },
  listContent: { paddingHorizontal: spacing['4'], paddingBottom: spacing['8'] },
  listContentEmpty: { flexGrow: 1, justifyContent: 'center' },
  row: {
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginBottom: spacing['2'],
  },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing['2'] },
  ref: { ...type.monoMd, color: palette.dark.textMd },
  unreadDot: { width: 10, height: 10, borderRadius: radii.full, backgroundColor: palette.brand.base },
  priorityDot: { width: 8, height: 8, borderRadius: radii.full },
  priority: { ...type.meta, color: palette.dark.textMd },
  breach: { ...type.metaCaps, color: palette.deny.base },
  subject: { ...type.bodyMd, color: palette.dark.textHi, marginTop: spacing['2'] },
  rowMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing['2'],
    gap: spacing['2'],
  },
  meta: { ...type.meta, color: palette.dark.textMd, flexShrink: 1 },
  metaDim: { ...type.meta, color: palette.dark.textLo },
  stale: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing['3'],
    paddingHorizontal: spacing['4'],
    paddingBottom: spacing['2'],
  },
  error: { ...type.meta, color: palette.deny.base, flex: 1 },
  footer: { alignItems: 'center', paddingVertical: spacing['3'] },
  empty: { alignItems: 'center', paddingHorizontal: spacing['6'] },
  emptyTitle: { ...type.bodyMd, color: palette.dark.textHi },
  emptyBody: { ...type.meta, color: palette.dark.textLo, marginTop: spacing['1'], textAlign: 'center' },
  // Mirrors TicketDetailScreen's retry affordance so the two error states look
  // and behave the same.
  retry: {
    marginTop: spacing['4'],
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
  },
  retryText: { ...type.meta, color: palette.dark.textHi },
});

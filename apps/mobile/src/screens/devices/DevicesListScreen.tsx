import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { palette, radii, spacing, type } from '../../theme';
import type { Device } from '../../services/api';
import { relativeTime } from '../../lib/relativeTime';
import type { SystemsStackParamList } from '../../navigation/MainNavigator';
import { RefreshNotice } from '../systems/components/RefreshNotice';

import {
  chipLabel,
  deviceRowMeta,
  emptyListText,
  shownOfTotal,
  type DeviceStatusFilter,
} from './deviceListFilters';
import { deviceStatusWord } from './deviceStatus';
import { useDeviceList } from './useDeviceList';

type Nav = NativeStackNavigationProp<SystemsStackParamList, 'SystemsDevices'>;
type ScreenRoute = RouteProp<SystemsStackParamList, 'SystemsDevices'>;

const CHIPS: Array<{ status: DeviceStatusFilter; word: string }> = [
  { status: 'all', word: 'All' },
  { status: 'online', word: 'Online' },
  { status: 'offline', word: 'Offline' },
];

function statusColor(status: Device['status']): string {
  if (status === 'online') return palette.approve.base;
  if (status === 'offline' || status === 'unknown' || status === 'decommissioned') return palette.dark.textLo;
  return palette.warning.base;
}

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
      hitSlop={8}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={[styles.chip, active && styles.chipActive]}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

function DeviceRow({ device, onPress }: { device: Device; onPress: () => void }) {
  // #5104: org · site identifies which of a partner's orgs this device belongs
  // to on a multi-org MSP tenant; OS is one tap away on Device Details.
  const meta = deviceRowMeta(device);
  const word = deviceStatusWord(device.status);
  const seen = device.status === 'online' ? '' : relativeTime(device.lastSeen);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={[device.name, meta === '—' ? '' : meta, word, seen && `last seen ${seen}`]
        .filter(Boolean)
        .join(', ')}
      style={styles.row}
    >
      <View style={[styles.statusDot, { backgroundColor: statusColor(device.status) }]} />
      <View style={styles.rowBody}>
        <Text style={styles.name} numberOfLines={1}>
          {device.name}
        </Text>
        <Text style={styles.meta} numberOfLines={2}>
          {meta}
        </Text>
      </View>
      <View style={styles.state}>
        <Text style={styles.seen}>{word}</Text>
        {seen ? <Text style={styles.seen}>{seen}</Text> : null}
      </View>
    </Pressable>
  );
}

/**
 * Browsable fleet list.
 *
 * The Systems screen surfaces issues and org rollups but has never had a plain
 * "show me my machines" view — devices were reachable only through search or an
 * org drill-down, so a tech who wanted to scan the fleet had nowhere to go.
 *
 * Search, status and paging are the server's (`deviceListCoordinator`): a
 * filter over the loaded rows would miss every device of a later page.
 */
export function DevicesListScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<Nav>();
  const route = useRoute<ScreenRoute>();
  const orgId = route.params?.orgId ?? null;
  const orgName = route.params?.orgName ?? null;
  const list = useDeviceList(orgId, orgName);
  const { items, phase } = list;

  return (
    <View style={[styles.screen, { paddingTop: insets.top + spacing['2'] }]}>
      <Text style={styles.title} accessibilityRole="header">{orgName ?? 'Devices'}</Text>

      <TextInput
        value={list.query}
        onChangeText={list.setQuery}
        placeholder="Search by name"
        placeholderTextColor={palette.dark.textLo}
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
        returnKeyType="search"
        style={styles.search}
        accessibilityLabel="Search devices by name"
      />

      <View style={styles.filters}>
        {CHIPS.map(({ status, word }) => (
          <Chip
            key={status}
            label={chipLabel(word, list.counts[status])}
            active={list.status === status}
            onPress={() => list.setStatus(status)}
          />
        ))}
      </View>

      {phase === 'ready' && items.length > 0 ? (
        <Text style={styles.shown} accessibilityLiveRegion="polite">
          {shownOfTotal(items.length, list.total, list.hasMore)}
        </Text>
      ) : null}
      {phase === 'ready' && list.outdated ? (
        <View style={styles.notice}>
          <RefreshNotice
            text="Could not refresh the devices. What you see may be out of date."
            onRetry={() => void list.refresh()}
            busy={list.refreshing}
          />
        </View>
      ) : null}

      <FlatList
        data={items}
        keyExtractor={(d) => d.id}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <DeviceRow
            device={item}
            onPress={() => navigation.navigate('SystemsDeviceDetail', { device: item })}
          />
        )}
        contentContainerStyle={[styles.list, items.length === 0 && styles.listEmpty]}
        refreshControl={
          <RefreshControl
            refreshing={list.refreshing}
            onRefresh={() => void list.refresh()}
            tintColor={palette.dark.textLo}
          />
        }
        // A page that failed waits for a tap, or the end of the list would ask
        // again and again without a network.
        onEndReached={list.moreFailed ? undefined : () => void list.loadMore()}
        onEndReachedThreshold={0.5}
        ListEmptyComponent={
          phase === 'loading' ? (
            <ActivityIndicator color={palette.brand.base} accessibilityLabel="Loading devices" />
          ) : phase === 'failed' ? (
            <View style={styles.failed}>
              <RefreshNotice text="Could not load devices." onRetry={() => void list.refresh()} />
            </View>
          ) : (
            <Text style={styles.empty}>{emptyListText(list.query, list.status)}</Text>
          )
        }
        ListFooterComponent={
          list.hasMore ? (
            <Pressable
              onPress={() => void list.loadMore()}
              disabled={list.loadingMore}
              accessibilityRole="button"
              accessibilityState={{ disabled: list.loadingMore, busy: list.loadingMore }}
              style={styles.more}
            >
              {list.moreFailed ? <Text style={styles.error}>Could not load more devices.</Text> : null}
              <Text style={styles.moreText}>
                {list.loadingMore ? 'Loading more' : list.moreFailed ? 'Try again' : 'Show more'}
              </Text>
            </Pressable>
          ) : null
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.dark.bg0 },
  title: { ...type.title, color: palette.dark.textHi, paddingHorizontal: spacing['4'] },
  search: {
    ...type.body,
    color: palette.dark.textHi,
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    marginHorizontal: spacing['4'],
    marginTop: spacing['3'],
  },
  filters: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing['2'],
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['3'],
  },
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
  list: { paddingHorizontal: spacing['4'], paddingBottom: spacing['8'] },
  listEmpty: { flexGrow: 1, justifyContent: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing['3'],
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginBottom: spacing['2'],
  },
  statusDot: { width: 10, height: 10, borderRadius: radii.full },
  rowBody: { flex: 1 },
  name: { ...type.bodyMd, color: palette.dark.textHi },
  meta: { ...type.meta, color: palette.dark.textLo, marginTop: spacing['1'] },
  state: { alignItems: 'flex-end', maxWidth: '40%' },
  seen: { ...type.meta, color: palette.dark.textLo, textAlign: 'right' },
  shown: {
    ...type.meta,
    color: palette.dark.textMd,
    paddingHorizontal: spacing['4'],
    paddingBottom: spacing['2'],
  },
  notice: { paddingHorizontal: spacing['4'] },
  failed: { alignItems: 'center' },
  more: { alignItems: 'center', paddingVertical: spacing['4'] },
  moreText: { ...type.bodyMd, color: palette.brand.base },
  error: {
    ...type.meta,
    color: palette.deny.base,
    paddingBottom: spacing['2'],
  },
  empty: { ...type.meta, color: palette.dark.textLo, textAlign: 'center' },
});

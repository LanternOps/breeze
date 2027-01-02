import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, View } from 'react-native';

import {
  getDevice,
  getDeviceMetrics,
  getDeviceOpenCounts,
  sendDeviceAction,
  sendWakeAction,
  type Device,
  type WakeFailureCode,
} from '../../services/api';
import {
  useApprovalTheme,
  palette,
  radii,
  spacing,
  type,
} from '../../theme';
import { Spinner } from '../../components/Spinner';
import { reportInternalError } from '../../lib/errorReporting';
import { osLabel } from '../../lib/osLabel';
import { relativeTime } from '../../lib/relativeTime';
import { RefreshNotice } from '../systems/components/RefreshNotice';
import { useFreshRecord } from '../systems/useFreshRecord';
import { StartChatSheet } from './StartChatSheet';
import { deviceActionFailed, deviceActionQuestion, deviceActionResult, type PageAction } from './deviceActionCopy';
import {
  deviceReadFailure,
  formatCountLabel,
  formatDetailValue,
  formatIpValue,
  formatOsVersionValue,
  formatReadValue,
  mergeDevice,
  type ReadPhase,
} from './deviceDetailFields';
import {
  connectionStatus,
  deviceActionsFor,
  deviceStatusTone,
  deviceStatusWord,
  maintenanceText,
  type DeviceStatusTone,
} from './deviceStatus';

interface Props {
  route: { params: { device: Device } };
}

/**
 * Relative time reads at a glance, but an absolute timestamp is genuinely
 * useful on a detail screen (matching against agent logs, ticket timestamps,
 * etc.), so this keeps both rather than picking one.
 */
function formatTimestamp(iso: string): string {
  const rel = relativeTime(iso);
  const abs = new Date(iso).toLocaleString();
  return rel ? `${rel} · ${abs}` : abs;
}

const TONE_COLOR: Record<DeviceStatusTone, string> = {
  good: palette.approve.base,
  attention: palette.warning.base,
  down: palette.deny.base,
  none: palette.dark.textLo,
};

function DetailRow({
  label,
  value,
  textHi,
  textLo,
  border,
}: {
  label: string;
  value: string;
  textHi: string;
  textLo: string;
  border: string;
}) {
  return (
    <View
      style={{
        paddingVertical: spacing[3],
        borderBottomWidth: 1,
        borderBottomColor: border,
      }}
    >
      <Text style={[type.metaCaps, { color: textLo }]}>{label}</Text>
      <Text
        style={[type.body, { color: textHi, marginTop: spacing[1] }]}
        selectable
      >
        {value}
      </Text>
    </View>
  );
}

/**
 * A single-line row for the Open alerts / Open tickets counts (#5140): the
 * label lives inside the text itself ("Open alerts · 3"). It is text, not a
 * button: the app has no list of one device's alerts that it could open.
 */
function SummaryRow({
  text,
  textHi,
  border,
}: {
  text: string;
  textHi: string;
  border: string;
}) {
  return (
    <View
      style={{
        paddingVertical: spacing[3],
        borderBottomWidth: 1,
        borderBottomColor: border,
      }}
    >
      <Text style={[type.body, { color: textHi }]} selectable>
        {text}
      </Text>
    </View>
  );
}

function MetricTile({
  label,
  value,
  textHi,
  textLo,
  bg,
}: {
  label: string;
  value: string;
  textHi: string;
  textLo: string;
  bg: string;
}) {
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: bg,
        borderRadius: radii.md,
        padding: spacing[4],
      }}
    >
      <Text style={[type.metaCaps, { color: textLo }]}>{label}</Text>
      <Text style={[type.title, { color: textHi, marginTop: spacing[1] }]}>
        {value}
      </Text>
    </View>
  );
}

/** The longest wait a timer holds; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function ActionButton({
  label,
  spoken,
  onPress,
  loading,
  disabled,
  textHi,
  bg,
  border,
  brand,
}: {
  label: string;
  /** For a screen reader, where the label alone does not say which button it is. */
  spoken?: string;
  onPress: () => void;
  loading: boolean;
  disabled: boolean;
  textHi: string;
  bg: string;
  border: string;
  brand: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityRole="button"
      accessibilityLabel={spoken}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      style={({ pressed }) => ({
        flex: 1,
        minWidth: 120,
        paddingVertical: spacing[4],
        borderRadius: radii.lg,
        borderWidth: 1,
        borderColor: pressed ? textHi : border,
        backgroundColor: pressed ? bg : 'transparent',
        alignItems: 'center',
        flexDirection: 'row',
        justifyContent: 'center',
        gap: spacing[2],
        opacity: disabled && !loading ? 0.5 : 1,
      })}
    >
      {loading ? <Spinner color={brand} size={14} /> : null}
      <Text style={[type.bodyMd, { color: textHi }]}>{label}</Text>
    </Pressable>
  );
}

export function DeviceDetailScreen({ route }: Props) {
  const theme = useApprovalTheme('dark');
  // The row this page was opened from: shown at once, and only until the
  // server's own copy lands. Its id is what the page is about.
  const { device: row } = route.params;
  const { record, reading, failure, refresh } = useFreshRecord(row.id, getDevice, 'device-detail');
  // All three are keyed to the device, so that a reused screen never shows the
  // numbers of the device before.
  const [counts, setCounts] = useState<Pick<Device, 'id' | 'openAlertCount' | 'openTicketCount'> | null>(null);
  const [metricsRead, setMetricsRead] = useState<{ id: string; metrics: Device['metrics'] } | null>(null);
  const [metricsState, setMetricsState] = useState({ id: row.id, loading: true, failed: false });
  const [actionLoading, setActionLoading] = useState<PageAction | null>(null);
  // From the question to the answer of the server. A ref, because a second tap
  // can land before the state above is drawn.
  const actionOpen = useRef(false);

  const device = mergeDevice(mergeDevice(row, record), counts?.id === row.id ? counts : null);
  const metrics = metricsRead?.id === row.id ? metricsRead.metrics : device.metrics;
  const ownMetricsState = metricsState.id === row.id;
  const loadingMetrics = !ownMetricsState || metricsState.loading;
  const metricsError = ownMetricsState && metricsState.failed;
  const phase: ReadPhase = record ? 'read' : failure ? 'failed' : 'reading';
  const problem = deviceReadFailure(failure);
  // Reboot and Shut down go by what the server said just now. On an older copy
  // the device may be gone, and the command would wait and run hours later.
  const justRead = record !== null && !reading && !failure;
  const checking = !justRead && !problem?.gone;
  const offered = deviceActionsFor(device);
  const actions = problem?.gone
    ? { reboot: false, shutdown: false, wake: false }
    : { ...offered, reboot: justRead && offered.reboot, shutdown: justRead && offered.shutdown };
  const connection = connectionStatus(device);
  const statusText =
    connection === 'unknown' && phase === 'reading' ? 'Checking' : deviceStatusWord(connection);
  const maintenance = maintenanceText(device);

  // The page does not read the device again by itself, so without this it would
  // show maintenance for as long as it stays open.
  const [, redraw] = useState(0);
  const { maintenanceUntil } = device;
  useEffect(() => {
    const left = maintenanceUntil ? new Date(maintenanceUntil).getTime() - Date.now() : NaN;
    if (!(left > 0)) return;
    const timer = setTimeout(() => redraw((n) => n + 1), Math.min(left + 100, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [maintenanceUntil]);

  // The open counts are in no answer about a single device, so they are asked
  // for once the device itself was read, and again after each later read.
  useEffect(() => {
    if (!record) return;
    let current = true;
    getDeviceOpenCounts(record)
      .then((read) => {
        if (!current) return;
        // A count the server could not give this time keeps its last value.
        setCounts((known) => {
          const before = known?.id === record.id ? known : null;
          return {
            id: record.id,
            openAlertCount: read.openAlertCount ?? before?.openAlertCount,
            openTicketCount: read.openTicketCount ?? before?.openTicketCount,
          };
        });
      })
      // What was known stays on the page.
      .catch((err: unknown) => reportInternalError(err, 'device-open-counts'));
    return () => {
      current = false;
    };
  }, [record]);

  useEffect(() => {
    // After each read of the device, whether it succeeded or not.
    if (!record && !failure) return;
    let current = true;
    setMetricsState({ id: row.id, loading: true, failed: false });
    getDeviceMetrics(row.id)
      .then((data) => {
        if (!current) return;
        setMetricsRead({ id: row.id, metrics: data });
        setMetricsState({ id: row.id, loading: false, failed: false });
      })
      .catch((err: unknown) => {
        // The raw message is internal (function name + HTTP status) — report it
        // to Sentry and keep only the fact in UI state (issue #3141).
        reportInternalError(err, 'device-metrics');
        if (current) setMetricsState({ id: row.id, loading: false, failed: true });
      });
    return () => {
      current = false;
    };
  }, [row.id, record, failure]);

  /** `target` is the device as it was when the question was asked. */
  async function send(action: PageAction, target: Device) {
    setActionLoading(action);
    try {
      if (action === 'wake') {
        const wake = await sendWakeAction(target.id);
        if (wake.delivery) {
          const result = deviceActionResult(action, target.name, wake);
          Alert.alert(result.title, result.message);
          return;
        }
        Alert.alert(
          'Wake sent',
          `Magic packet for ${target.name} sent to ${wake.broadcast} via ${wake.relay.hostname}. Wait up to 5 min for the device to come online.`,
        );
      } else {
        const result = deviceActionResult(action, target.name, await sendDeviceAction(target.id, action));
        Alert.alert(result.title, result.message);
      }
    } catch (err) {
      const friendly = action === 'wake' ? wakeFriendlyMessage((err as { code?: string } | null)?.code) : null;
      const result = deviceActionFailed(action, target.name, err, friendly);
      Alert.alert(result.title, result.message);
    } finally {
      actionOpen.current = false;
      setActionLoading(null);
    }
  }

  function handleAction(action: PageAction) {
    if (actionOpen.current) return;
    // A device in maintenance can have fallen silent since this page was drawn.
    if (action === 'shutdown' && !deviceActionsFor(device).shutdown) {
      void refresh();
      return;
    }
    actionOpen.current = true;
    if (action === 'wake') {
      void send(action, device);
      return;
    }
    const question = deviceActionQuestion(action, device);
    const target = device;
    let answered = false;
    const close = () => {
      if (!answered) actionOpen.current = false;
      answered = true;
    };
    Alert.alert(
      question.title,
      question.message,
      [
        { text: 'Cancel', style: 'cancel', onPress: close },
        {
          text: question.confirm,
          style: 'destructive',
          onPress: () => {
            if (answered) return;
            answered = true;
            void send(action, target);
          },
        },
      ],
      // Android closes the question on Back or a tap outside it.
      { cancelable: true, onDismiss: close },
    );
  }

  function wakeFriendlyMessage(code: WakeFailureCode | string | undefined): string | null {
    switch (code) {
      case 'NO_MACS':
        return 'No MAC address on file. The agent must check in at least once before Wake-on-LAN is available.';
      case 'NO_SUBNET':
        return 'No IPv4 record with a subnet mask is in this device\'s history.';
      case 'IPV6_ONLY':
        return 'Device only has IPv6 history. Wake-on-LAN requires IPv4.';
      case 'NO_RELAY':
        return 'No online peer agent at the same site and subnet to relay the packet.';
      case 'RELAY_OVERRIDE_INVALID':
        return 'Selected relay is not eligible (must be online and at the target site and subnet).';
      case 'WS_SEND_FAILED':
        return 'Relay agent dropped connection during dispatch. Try again.';
      case 'TARGET_NOT_FOUND':
        return 'Device not found.';
      default:
        return null;
    }
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.bg0 }}
      contentContainerStyle={{
        padding: spacing[6],
        paddingBottom: spacing[10],
      }}
    >
      {problem ? (
        <RefreshNotice
          text={problem.text}
          onRetry={problem.gone ? undefined : () => void refresh()}
          busy={reading}
        />
      ) : null}
      <View
        accessible
        accessibilityLabel={`Status: ${statusText}`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: spacing[2] }}
      >
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: TONE_COLOR[deviceStatusTone(connection)],
          }}
        />
        <Text style={[type.metaCaps, { color: theme.textLo }]}>
          {statusText.toUpperCase()}
        </Text>
      </View>
      {maintenance ? (
        <Text style={[type.meta, { color: palette.warning.base, marginTop: spacing[1] }]}>{maintenance}</Text>
      ) : null}

      <Text style={[type.title, { color: theme.textHi, marginTop: spacing[3] }]}>
        {device.name}
      </Text>

      <View style={{ marginTop: spacing[5] }}>
        {device.hostname ? (
          <DetailRow
            label="HOSTNAME"
            value={device.hostname}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
        {/* Device Details v1 fields (#5140, decision #5117-2): IP,
            logged-in user and OS version always render, with "—" for a
            value the device does not have. A count that is not known is
            left out instead: a dash there reads as "none". */}
        <DetailRow
          label="IP ADDRESS"
          value={formatReadValue(formatIpValue(device.lanIp, device.publicIp), Boolean(device.lanIp || device.publicIp), phase)}
          textHi={theme.textHi}
          textLo={theme.textLo}
          border={theme.border}
        />
        <DetailRow
          label="LOGGED-IN USER"
          value={formatReadValue(formatDetailValue(device.lastUser), Boolean(device.lastUser), phase)}
          textHi={theme.textHi}
          textLo={theme.textLo}
          border={theme.border}
        />
        {device.os ? (
          <DetailRow
            label="OPERATING SYSTEM"
            value={formatOsVersionValue(osLabel(device.os), device.osVersion)}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
        {[
          formatCountLabel('Open alerts', device.openAlertCount),
          formatCountLabel('Open tickets', device.openTicketCount),
        ].map((text) =>
          text ? <SummaryRow key={text} text={text} textHi={theme.textHi} border={theme.border} /> : null
        )}
        {device.agentVersion ? (
          <DetailRow
            label="AGENT VERSION"
            value={device.agentVersion}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
        {device.lastSeen ? (
          <DetailRow
            label="LAST SEEN"
            value={formatTimestamp(device.lastSeen)}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
        {device.organizationName ? (
          <DetailRow
            label="ORGANIZATION"
            value={device.organizationName}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
        {device.siteName ? (
          <DetailRow
            label="SITE"
            value={device.siteName}
            textHi={theme.textHi}
            textLo={theme.textLo}
            border={theme.border}
          />
        ) : null}
      </View>

      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          marginTop: spacing[8],
        }}
      >
        <Text style={[type.metaCaps, { color: theme.textLo }]}>METRICS</Text>
        {metricsError ? (
          <Text style={[type.meta, { color: palette.deny.base }]}>
            Could not refresh
          </Text>
        ) : null}
      </View>

      {loadingMetrics && !metrics ? (
        <View style={{ paddingVertical: spacing[4] }}>
          <ActivityIndicator color={theme.brand} />
        </View>
      ) : metrics ? (
        <View
          style={{
            flexDirection: 'row',
            gap: spacing[3],
            marginTop: spacing[3],
          }}
        >
          <MetricTile
            label="CPU"
            value={`${metrics.cpuUsage?.toFixed(0) ?? '–'}%`}
            textHi={theme.textHi}
            textLo={theme.textLo}
            bg={theme.bg2}
          />
          <MetricTile
            label="MEMORY"
            value={`${metrics.memoryUsage?.toFixed(0) ?? '–'}%`}
            textHi={theme.textHi}
            textLo={theme.textLo}
            bg={theme.bg2}
          />
          <MetricTile
            label="DISK"
            value={`${metrics.diskUsage?.toFixed(0) ?? '–'}%`}
            textHi={theme.textHi}
            textLo={theme.textLo}
            bg={theme.bg2}
          />
        </View>
      ) : (
        <Text style={[type.body, { color: theme.textMd, marginTop: spacing[3] }]}>
          No metrics available.
        </Text>
      )}

      <Text
        style={[type.metaCaps, { color: theme.textLo, marginTop: spacing[8] }]}
      >
        ACTIONS
      </Text>
      <View
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          gap: spacing[3],
          marginTop: spacing[3],
        }}
      >
        <ActionButton
          label={checking ? 'Checking' : 'Reboot'}
          spoken={checking ? 'Reboot, checking the device' : undefined}
          onPress={() => handleAction('reboot')}
          loading={actionLoading === 'reboot'}
          disabled={!actions.reboot || actionLoading !== null}
          textHi={theme.textHi}
          bg={theme.bg2}
          border={theme.border}
          brand={theme.brand}
        />
        <ActionButton
          label={checking ? 'Checking' : 'Shut down'}
          spoken={checking ? 'Shut down, checking the device' : undefined}
          onPress={() => handleAction('shutdown')}
          loading={actionLoading === 'shutdown'}
          disabled={!actions.shutdown || actionLoading !== null}
          textHi={theme.textHi}
          bg={theme.bg2}
          border={theme.border}
          brand={theme.brand}
        />
        {actions.wake && (
          <ActionButton
            label="Wake"
            onPress={() => handleAction('wake')}
            loading={actionLoading === 'wake'}
            disabled={actionLoading !== null}
            textHi={theme.textHi}
            bg={theme.bg2}
            border={theme.border}
            brand={theme.brand}
          />
        )}
      </View>
      <StartChatSheet key={device.id} deviceId={device.id} hostname={device.hostname || device.name} offline={device.status === 'offline'} />
    </ScrollView>
  );
}

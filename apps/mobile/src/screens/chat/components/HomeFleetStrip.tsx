import { useCallback, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus, Pressable, Text, View } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';

import { useApprovalTheme, radii, spacing, type } from '../../../theme';
import { haptic } from '../../../lib/motion';
import { safeReportInternalError } from '../../../lib/errorReporting';
import { selectAlerts, useAppSelector } from '../../../store';
import { FleetBar } from '../../../components/FleetBar';
import { getMobileSummary, type MobileSummary } from '../../../services/systems';
import { getFleetFindingCounts } from '../../../services/api';
import type { MainTabParamList } from '../../../navigation/MainNavigator';
import { countIssues } from '../../systems/issueRule';
import { deriveStripFleetSegments, formatFleetStripCopy } from './homeFleetStripCopy';

/**
 * Compact online/offline/issues strip shown above the cold-open chips on a
 * new conversation (#5141, decision 3 of #5117). Devices come from
 * `/mobile/summary`, findings from `/fleet/findings/counts`, and alerts from
 * the store: the list HomeScreen refreshes for the pill in the header, so the
 * pill and the strip never disagree. The parent only mounts this while the
 * conversation is empty, so it disappears the instant the first message lands.
 *
 * Read again each time Home gets the focus or the app comes back to the front,
 * as the pill is. Only the newest read may write.
 *
 * Fails soft: a skeleton covers the first fetch, and a summary rejection hides
 * the strip until a later read succeeds, rather than showing a red banner
 * above the composer or an old number. A findings rejection does NOT hide it:
 * findings are additive, so the strip keeps the last count it had. Silent to
 * the user is not silent to us: either rejection is reported to Sentry even
 * when the strip has already unmounted.
 */
export function HomeFleetStrip() {
  const theme = useApprovalTheme('dark');
  const navigation = useNavigation<BottomTabNavigationProp<MainTabParamList>>();
  const [summary, setSummary] = useState<MobileSummary | null>(null);
  const [findingsCount, setFindingsCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const alerts = useAppSelector(selectAlerts);
  const alertsRead = useAppSelector((s) => s.alerts.lastFetched !== null);
  const issues = useMemo(() => (alertsRead ? countIssues(alerts) : null), [alerts, alertsRead]);
  const runRef = useRef(0);

  const read = useCallback(async () => {
    const run = ++runRef.current;
    // allSettled, not Promise.all: the two fetches fail independently and
    // only the summary is load-bearing. Mirrors useSystemsData.ts.
    const [summaryResult, findingsResult] = await Promise.allSettled([getMobileSummary(), getFleetFindingCounts()]);
    // Only the state writes are gated on being the newest read, the reporting
    // below is not. The strip unmounts the instant the first message lands,
    // which is an ordinary and fast user action, so gating Sentry on it would
    // mean a real outage produces zero signal for every user who types first.
    if (run === runRef.current) {
      if (findingsResult.status === 'fulfilled') setFindingsCount(findingsResult.value.total);
      if (summaryResult.status === 'fulfilled') setSummary(summaryResult.value);
      setFailed(summaryResult.status === 'rejected');
      setLoading(false);
    }
    // `/fleet/findings/counts` 404s against an older API, which must stay a
    // silent degrade (#5177): the breadcrumb is for us, not for the user.
    // `safeReportInternalError` never throws, so one report cannot cancel the other.
    if (findingsResult.status === 'rejected') safeReportInternalError(findingsResult.reason, 'home-fleet-strip-findings');
    if (summaryResult.status === 'rejected') safeReportInternalError(summaryResult.reason, 'home-fleet-strip');
  }, []);

  useFocusEffect(
    useCallback(() => {
      void read();
      let previous: AppStateStatus = AppState.currentState ?? 'active';
      const sub = AppState.addEventListener('change', (next) => {
        const wasBackground = previous === 'background';
        previous = next;
        if (wasBackground && next === 'active') void read();
      });
      return () => {
        sub.remove();
        runRef.current += 1;
      };
    }, [read]),
  );

  if (failed) return null;

  if (loading || !summary) {
    return (
      <View style={{ paddingHorizontal: spacing[6], marginBottom: spacing[4] }}>
        <View
          style={{
            height: 54,
            borderRadius: radii.lg,
            backgroundColor: theme.bg2,
          }}
        />
      </View>
    );
  }

  return (
    <View style={{ paddingHorizontal: spacing[6], marginBottom: spacing[4] }}>
      <Pressable
        onPress={() => {
          haptic.tap();
          navigation.navigate('SystemsTab');
        }}
        accessibilityRole="button"
        accessibilityHint="Opens Systems"
        style={({ pressed }) => ({
          backgroundColor: theme.bg2,
          borderRadius: radii.lg,
          padding: spacing[4],
          borderWidth: 1,
          borderColor: pressed ? theme.brand : 'transparent',
        })}
      >
        <FleetBar segments={deriveStripFleetSegments(summary, issues)} />
        <Text style={[type.bodyMd, { color: theme.textHi, marginTop: spacing[3] }]}>
          {formatFleetStripCopy(summary, issues, findingsCount)}
        </Text>
      </Pressable>
    </View>
  );
}

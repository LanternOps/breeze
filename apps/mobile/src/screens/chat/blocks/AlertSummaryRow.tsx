import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { useApprovalTheme, spacing, type } from '../../../theme';
import { haptic } from '../../../lib/motion';
import { FleetBar, type FleetSegments } from '../../../components/FleetBar';
import { countIssues } from '../../systems/issueRule';
import { AlertCard, type AlertLike } from './AlertCard';

interface Props {
  alerts: AlertLike[];
  total: number;
}

/**
 * The card's line and bar, counted by the rule of Systems and of the pill in
 * Home's header (systems/issueRule.ts): high is a warning, low and info are
 * no issues.
 */
export function alertCardState(
  alerts: AlertLike[],
  totalReported: number,
): { copy: string; segments: FleetSegments } {
  const shown = alerts.length;
  const total = Math.max(totalReported, shown);
  const { critical, warning, total: issues } = countIssues(alerts);
  const parts = [
    shown < total ? `${shown} of ${total} alerts shown` : `${total} alerts`,
    critical > 0 ? `${critical} critical` : null,
    warning > 0 ? `${warning} warning` : null,
  ].filter((part) => part !== null);
  return {
    copy: `${parts.join(' · ')}.`,
    // The rest is green so that a quiet inbox still shows presence.
    segments: { healthy: shown - issues, warning, critical },
  };
}

// Summary row for >2 alerts. Tap expands the top 5 inline as AlertCards.
export function AlertSummaryRow({ alerts, total }: Props) {
  const theme = useApprovalTheme('dark');
  const [expanded, setExpanded] = useState(false);
  const { copy, segments } = alertCardState(alerts, total);

  return (
    <View style={{ marginTop: spacing[4] }}>
      <Pressable
        onPress={() => {
          haptic.tap();
          setExpanded((v) => !v);
        }}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={{ paddingHorizontal: spacing[6] }}
      >
        <FleetBar segments={segments} />
        <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: spacing[2] }}>
          <Text style={[type.body, { color: theme.textHi, flex: 1 }]}>{copy}</Text>
          <Text style={[type.meta, { color: theme.textLo }]}>{expanded ? 'Hide' : 'Show'}</Text>
        </View>
      </Pressable>

      {expanded ? (
        <Animated.View
          entering={FadeIn.duration(240)}
          exiting={FadeOut.duration(180)}
          style={{ marginTop: spacing[2] }}
        >
          {alerts.slice(0, 5).map((a, i) => (
            <AlertCard key={a.id ?? `a-${i}`} alert={a} />
          ))}
        </Animated.View>
      ) : null}
    </View>
  );
}

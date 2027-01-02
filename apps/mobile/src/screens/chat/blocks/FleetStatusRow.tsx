import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { useApprovalTheme, spacing, type } from '../../../theme';
import { haptic } from '../../../lib/motion';
import { FleetBar, type FleetSegments } from '../../../components/FleetBar';
import { deriveFleetBarSegments } from '../../../components/fleetBarSegments';
import type { DeviceLike } from './DeviceCard';
import { DeviceCard } from './DeviceCard';

interface Props {
  devices: DeviceLike[];
  total: number;
}

/**
 * The card's line and bar. They speak for the devices the tool returned; when
 * that is a part of the fleet the line says so. They say "online" and never
 * "healthy": the card does not know which alerts are open.
 * A device is not an "issue" (systems/issueRule.ts: issues are alerts), so its
 * state is named as it is.
 */
export function fleetCardState(
  devices: Pick<DeviceLike, 'status'>[],
  totalReported: number,
): { copy: string; segments: FleetSegments } {
  const shown = devices.length;
  const total = Math.max(totalReported, shown);
  let offline = 0;
  let maintenance = 0;
  let other = 0;
  for (const d of devices) {
    const s = (d.status ?? '').toLowerCase();
    if (s === 'offline') offline++;
    else if (s === 'maintenance') maintenance++;
    else if (s !== 'online' && s !== 'healthy' && s !== 'active') other++;
  }
  const head = shown < total ? `${shown} of ${total} devices shown` : `${total} devices`;
  const states = [
    offline > 0 ? `${offline} offline` : null,
    maintenance > 0 ? `${maintenance} in maintenance` : null,
    other > 0 ? `${other} in another state` : null,
  ].filter((part) => part !== null);
  let copy: string;
  if (states.length > 0) copy = `${[head, ...states].join(' · ')}.`;
  else copy = shown < total ? `${head} · all ${shown} online.` : `${head} · all online.`;
  return {
    copy,
    // The mapping of Home and Systems: a device that is offline is amber there.
    segments: deriveFleetBarSegments({
      total: shown, offline, maintenance: maintenance + other, criticalAlerts: 0, warningAlerts: 0,
    }),
  };
}

// A single horizontal proportion bar (no gaps, no rounding) above one
// declarative line of body text. Tap to expand to show the top 5 devices
// inline; tap again to collapse.
export function FleetStatusRow({ devices, total }: Props) {
  const theme = useApprovalTheme('dark');
  const [expanded, setExpanded] = useState(false);
  const { copy, segments } = fleetCardState(devices, total);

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
          {devices.slice(0, 5).map((d, i) => (
            <DeviceCard key={d.id ?? `dev-${i}`} device={d} />
          ))}
        </Animated.View>
      ) : null}
    </View>
  );
}

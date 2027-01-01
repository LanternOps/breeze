import { useEffect, useRef } from 'react';
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withTiming } from 'react-native-reanimated';
import { useAppSelector } from '../../../store';
import { palette } from '../../../theme';
import { ease } from '../../../lib/motion';

/**
 * The green flash: the server has confirmed an approval. Mounted in
 * ApprovalGate, under the approval page, which closes with the same answer.
 * With another request on screen there is none: that page names the approved
 * one in a line, and green over it would look like its own approval.
 */
export function ApprovedWash() {
  const count = useAppSelector((s) => s.approvals.approvedCount);
  const seen = useRef(count);
  const wash = useSharedValue(0);

  useEffect(() => {
    // Signing out sets the count back; that is no approval.
    if (count > seen.current) {
      wash.value = withSequence(
        withTiming(1, { duration: 200, easing: ease }),
        withTiming(0, { duration: 600, easing: ease })
      );
    }
    seen.current = count;
  }, [count]);

  const style = useAnimatedStyle(() => ({
    opacity: wash.value,
    transform: [{ translateY: (1 - wash.value) * 200 }],
  }));

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        { position: 'absolute', left: 0, right: 0, bottom: 0, top: 0, backgroundColor: palette.approve.wash },
        style,
      ]}
    />
  );
}

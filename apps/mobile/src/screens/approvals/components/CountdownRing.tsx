import { useEffect, type ReactNode } from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import Animated, {
  useSharedValue,
  useAnimatedProps,
  withTiming,
  Easing,
  cancelAnimation,
} from 'react-native-reanimated';
import { useApprovalTheme } from '../../../theme';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

interface Props {
  /** What is left of the request's whole window, 1 to 0. The caller updates it every second. */
  fraction?: number;
  /** Without `fraction` (the onboarding picture): runs from full to empty until this time. */
  expiresAt?: string;
  size?: number;
  stroke?: number;
  /**
   * Content centered inside the ring (#5115). Previously this component
   * rendered as a bare outline with nothing inside it — reported as looking
   * like a stray loading spinner rather than an expiry indicator. Passing
   * the requester avatar here keeps the countdown visual while making the
   * ring read as decoration around an identity, not content of its own.
   */
  children?: ReactNode;
}

export function CountdownRing({ fraction, expiresAt, size = 56, stroke = 3, children }: Props) {
  const theme = useApprovalTheme('dark');
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;

  const progress = useSharedValue(fraction ?? 1);

  // Glides to the next value, so the ring moves evenly between two readings.
  useEffect(() => {
    if (fraction !== undefined) {
      progress.value = withTiming(fraction, { duration: 1_000, easing: Easing.linear });
    } else if (expiresAt !== undefined) {
      const left = Math.max(0, new Date(expiresAt).getTime() - Date.now());
      progress.value = withTiming(0, { duration: left, easing: Easing.linear });
    }
    return () => cancelAnimation(progress);
  }, [fraction, expiresAt]);

  const animatedProps = useAnimatedProps(() => ({
    strokeDashoffset: circumference * (1 - progress.value),
  }));

  return (
    <View style={{ width: size, height: size }}>
      <Svg width={size} height={size}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={theme.bg3}
          strokeWidth={stroke}
          fill="none"
        />
        <AnimatedCircle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={theme.brand}
          strokeWidth={stroke}
          strokeDasharray={`${circumference} ${circumference}`}
          animatedProps={animatedProps}
          fill="none"
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      {children ? (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

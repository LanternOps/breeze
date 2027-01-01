import { useEffect, useRef, type ReactNode } from 'react';
import { AccessibilityInfo, Pressable, Text, View } from 'react-native';

import { spacing, type, type useApprovalTheme } from '../../../theme';
import { listReadState, retryAnnouncement, type ReadPhase } from './settingsReadState';

type Theme = ReturnType<typeof useApprovalTheme>;

/**
 * Wraps a "Try again": the button goes away while the read runs, so a screen
 * reader is told how it ended. Only a retry speaks; opening Settings does not.
 */
export function useAnnouncedRetry(phase: ReadPhase, name: string, retry: () => void): () => void {
  const retried = useRef(false);
  useEffect(() => {
    if (!retried.current) return;
    const message = retryAnnouncement(phase, name);
    if (message === null) return;
    retried.current = false;
    AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
  }, [phase, name]);
  return () => {
    retried.current = true;
    retry();
  };
}

export function HintRow({ text, theme }: { text: string; theme: Theme }) {
  return (
    <View style={{ paddingHorizontal: spacing[6], paddingVertical: spacing[3] }}>
      <Text style={[type.meta, { color: theme.textLo }]}>{text}</Text>
    </View>
  );
}

/** Stacked, not side by side, so large system text wraps instead of clipping. */
export function LoadFailedRow({
  text,
  name,
  onRetry,
  theme,
}: {
  text: string;
  /** What is read again, for the button's spoken name. */
  name: string;
  onRetry: () => void;
  theme: Theme;
}) {
  return (
    <View style={{ paddingHorizontal: spacing[6], paddingVertical: spacing[3] }}>
      <Text style={[type.meta, { color: theme.textMd }]}>{text}</Text>
      <Pressable
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel={`Try again: ${name}`}
        style={{ alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' }}
      >
        <Text style={[type.bodyMd, { color: theme.brand }]}>Try again</Text>
      </Pressable>
    </View>
  );
}

/** A list in Settings: being read, none, could not be read, or its rows. */
export function SettingsList({
  name,
  loaded,
  loading,
  error,
  count,
  emptyText,
  onRetry,
  theme,
  children,
}: {
  name: string;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  count: number;
  emptyText: string;
  onRetry: () => void;
  theme: Theme;
  children: ReactNode;
}) {
  const phase: ReadPhase = loading ? 'reading' : error !== null ? 'failed' : 'read';
  const retry = useAnnouncedRetry(phase, name, onRetry);
  const state = listReadState({ loaded, loading, error, count });

  if (state === 'loading') return <HintRow text={`Loading ${name}…`} theme={theme} />;
  if (state === 'empty') return <HintRow text={emptyText} theme={theme} />;
  if (state === 'list') return <>{children}</>;
  return (
    <>
      <LoadFailedRow
        text={
          state === 'stale'
            ? `Could not refresh ${name}. This list may be out of date.`
            : `Could not load ${name}.`
        }
        name={name}
        onRetry={retry}
        theme={theme}
      />
      {children}
    </>
  );
}

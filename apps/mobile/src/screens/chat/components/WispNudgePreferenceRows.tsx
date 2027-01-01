import { useEffect, useState } from 'react';

import { type useApprovalTheme } from '../../../theme';
import {
  loadWispNudgePrefs,
  saveWispNudgePrefs,
  selectWispNudgePrefs,
  selectWispNudgePrefsSaving,
  useAppDispatch,
  useAppSelector,
} from '../../../store';
import { useNetworkConnected } from '../../../lib/useNetworkConnected';
import { LoadFailedRow, useAnnouncedRetry } from './SettingsReadStates';
import { prefsControlState } from './settingsReadState';
import { SegmentedRow, ToggleRow } from './settingsRows';
import {
  BRIEF_TIME_OPTIONS,
  DIGEST_CADENCE_OPTIONS,
  PROACTIVITY_OPTIONS,
  QUIET_OVERRIDE_OPTIONS,
  WISP_OFFLINE_HINT,
  briefOptionFor,
  briefTimeFromOption,
  cadenceValueFor,
  proactivityDescription,
  quietOverrideDescription,
} from './wispNudgePrefsCopy';

/**
 * Wisp nudge preferences (W06c). The "Wisp" section header is rendered by
 * SettingsSheet (its SectionHeader is file-local). Reads the slice itself, like
 * TicketPushPreferenceRows. Disabled while offline or a save is in flight, and
 * from a failed read until one succeeds; the slice rolls back a failed save and
 * SettingsSheet toasts it.
 */
export function WispNudgePreferenceRows({
  theme,
  pushRegistered,
}: {
  theme: ReturnType<typeof useApprovalTheme>;
  pushRegistered: boolean;
}) {
  const dispatch = useAppDispatch();
  const connected = useNetworkConnected();
  const prefs = useAppSelector(selectWispNudgePrefs);
  const saving = useAppSelector(selectWispNudgePrefsSaving);
  const status = useAppSelector((s) => s.wispPrefs.status);
  // A retry goes through `loading`; the old values stay off limits until it
  // has succeeded.
  const [unread, setUnread] = useState(status === 'error');
  useEffect(() => {
    if (status === 'error') setUnread(true);
    if (status === 'ready') setUnread(false);
  }, [status]);
  const failed = status === 'error';
  const known = !failed && !unread;
  const { disabled, reason } = prefsControlState({ known, failed, connected, saving });
  const blockedReason = reason === 'offline' ? WISP_OFFLINE_HINT : reason ?? undefined;
  const retry = useAnnouncedRetry(
    failed ? 'failed' : status === 'ready' ? 'read' : 'reading',
    'Wisp settings',
    () => void dispatch(loadWispNudgePrefs()),
  );

  const briefOption = known ? briefOptionFor(prefs.briefTimeLocal) : null;
  const briefDetail =
    blockedReason ?? (briefOption === null ? `Custom (${prefs.briefTimeLocal})` : undefined);

  return (
    <>
      {failed ? (
        <LoadFailedRow
          text="Could not load Wisp settings."
          name="Wisp settings"
          onRetry={retry}
          theme={theme}
        />
      ) : null}
      <ToggleRow
        label="In-app nudges"
        description={blockedReason}
        value={known ? prefs.channels.inApp : null}
        onChange={(v) => {
          void dispatch(saveWispNudgePrefs({ channels: { ...prefs.channels, inApp: v } }));
        }}
        disabled={disabled}
        theme={theme}
      />
      {pushRegistered ? (
        <ToggleRow
          label="Push nudges"
          description={blockedReason}
          value={known ? prefs.channels.push : null}
          onChange={(v) => {
            void dispatch(saveWispNudgePrefs({ channels: { ...prefs.channels, push: v } }));
          }}
          disabled={disabled}
          theme={theme}
        />
      ) : null}
      <SegmentedRow
        label="Quiet hours"
        description={blockedReason ?? quietOverrideDescription(prefs.quietOverride)}
        value={known ? prefs.quietOverride : null}
        options={[...QUIET_OVERRIDE_OPTIONS]}
        onChange={(v) => {
          if (v === prefs.quietOverride) return;
          void dispatch(saveWispNudgePrefs({ quietOverride: v }));
        }}
        disabled={disabled}
        theme={theme}
      />
      <SegmentedRow
        label="Digest"
        description={blockedReason}
        value={known ? String(cadenceValueFor(prefs.digestCadenceMinutes)) : null}
        options={DIGEST_CADENCE_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
        onChange={(v) => {
          const minutes = Number(v);
          if (minutes === prefs.digestCadenceMinutes) return;
          void dispatch(saveWispNudgePrefs({ digestCadenceMinutes: minutes }));
        }}
        disabled={disabled}
        theme={theme}
      />
      <SegmentedRow
        label="Morning brief"
        description={briefDetail}
        // A custom time set elsewhere highlights nothing: '' matches no option.
        value={briefOption ?? ''}
        options={BRIEF_TIME_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
        onChange={(v) => {
          const picked = BRIEF_TIME_OPTIONS.find((o) => o.value === v);
          if (!picked || picked.value === briefOption) return;
          void dispatch(saveWispNudgePrefs({ briefTimeLocal: briefTimeFromOption(picked.value) }));
        }}
        disabled={disabled}
        theme={theme}
      />
      <SegmentedRow
        label="Proactivity"
        description={blockedReason ?? proactivityDescription(prefs.proactivity)}
        value={known ? prefs.proactivity : null}
        options={[...PROACTIVITY_OPTIONS]}
        onChange={(v) => {
          if (v === prefs.proactivity) return;
          void dispatch(saveWispNudgePrefs({ proactivity: v }));
        }}
        disabled={disabled}
        theme={theme}
      />
    </>
  );
}

import { type useApprovalTheme } from '../../../theme';
import {
  loadTicketPushPrefs,
  saveTicketPushPrefs,
  selectTicketPushPrefs,
  selectTicketPushPrefsSaving,
  useAppDispatch,
  useAppSelector,
} from '../../../store';
import {
  selectTicketPushPrefsKnown,
  selectTicketPushPrefsStatus,
} from '../../../store/notificationPrefsSlice';
import { useNetworkConnected } from '../../../lib/useNetworkConnected';
import { replyPushCopy } from '../../tickets/ticketCopy';
import { LoadFailedRow, useAnnouncedRetry } from './SettingsReadStates';
import { prefsControlState } from './settingsReadState';
import { SegmentedRow, ToggleRow } from './settingsRows';

/**
 * W10 (#4336). The two ticket push categories.
 *
 * Reads the slice itself rather than taking six more props through SheetBody —
 * it is already at twenty, and none of these values are of any use to the rest
 * of the sheet.
 */
export function TicketPushPreferenceRows({ theme }: { theme: ReturnType<typeof useApprovalTheme> }) {
  const dispatch = useAppDispatch();
  const connected = useNetworkConnected();
  const prefs = useAppSelector(selectTicketPushPrefs);
  const saving = useAppSelector(selectTicketPushPrefsSaving);

  const known = useAppSelector(selectTicketPushPrefsKnown);
  const status = useAppSelector(selectTicketPushPrefsStatus);
  const failed = status === 'error';

  // No offline write queue for preferences: a setting saved into a queue would
  // sit there silently disagreeing with what the server is using to decide what
  // to push. Disabled-with-a-reason is the honest state.
  // The same goes for a value that was not read: the defaults in the slice are
  // not this person's settings.
  const { disabled, reason } = prefsControlState({ known, failed, connected, saving });
  const describe = (text: string, offline = 'Offline — reconnect to change') =>
    reason === 'offline' ? offline : reason ?? text;
  const retry = useAnnouncedRetry(
    failed ? 'failed' : status === 'ready' ? 'read' : 'reading',
    'ticket notification settings',
    () => void dispatch(loadTicketPushPrefs()),
  );

  return (
    <>
      {failed ? (
        <LoadFailedRow
          text="Could not load ticket notification settings."
          name="ticket notification settings"
          onRetry={retry}
          theme={theme}
        />
      ) : null}
      <ToggleRow
        label="Assigned to me"
        description={describe('Push when a ticket is assigned to you')}
        value={known ? prefs.assignedEnabled : null}
        onChange={(next) => {
          void dispatch(saveTicketPushPrefs({ assignedEnabled: next }));
        }}
        disabled={disabled}
        theme={theme}
      />
      <ToggleRow
        label={replyPushCopy.label}
        description={describe(replyPushCopy.description, replyPushCopy.offline)}
        value={known ? prefs.repliesEnabled : null}
        onChange={(next) => {
          void dispatch(saveTicketPushPrefs({ repliesEnabled: next }));
        }}
        disabled={disabled}
        theme={theme}
      />
      <SegmentedRow
        label="SLA breaches"
        // These controls govern PUSH ONLY. "Off" must not read as "hide it
        // entirely" — the in-app inbox row and the email are still written on
        // every breach, and the worker implements exactly that. A toggle that
        // quietly means more than it says is how support tickets get filed
        // against the notification system.
        description={describe(
          'Push when a ticket misses its response or resolution SLA. Your in-app inbox still records every breach.'
        )}
        value={known ? prefs.slaScope : null}
        options={[
          { value: 'off', label: 'Off' },
          { value: 'owned', label: 'My tickets' },
          { value: 'any', label: 'All tickets' },
        ]}
        onChange={(scope) => {
          if (scope === prefs.slaScope) return;
          void dispatch(saveTicketPushPrefs({ slaScope: scope }));
        }}
        disabled={disabled}
        theme={theme}
      />
    </>
  );
}

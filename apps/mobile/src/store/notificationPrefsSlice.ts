import { createAsyncThunk, createSlice } from '@reduxjs/toolkit';

import {
  getTicketPushPrefs,
  TICKET_PUSH_PREFERENCE_DEFAULTS,
  updateTicketPushPrefs,
  type TicketPushPreferences,
  type UpdateTicketPushPreferences,
} from '../services/ticketPushPrefs';

/**
 * W10 (#4336). The technician's ticket push preferences.
 *
 * Saves are optimistic with a rollback: these controls are switches, and a
 * switch that waits on a round-trip before moving reads as broken on a slow
 * link. The cost is that a failed save must put the old value back — leaving
 * the optimistic one on screen would tell the technician they had turned SLA
 * pushes on for every ticket when the server still has `owned`.
 */
export interface NotificationPrefsState {
  prefs: TicketPushPreferences;
  status: 'idle' | 'loading' | 'ready' | 'error';
  /**
   * `prefs` is what the server holds for this person, not the defaults. False
   * until the first answer and again after a failed read: Settings then shows
   * no value, and a save is refused.
   */
  known: boolean;
  /** The newest read; any other answer is dropped (an older read, or one from before a sign-out). */
  loadRequestId: string | null;
  saving: boolean;
  /** The save on its way, so that an answer from before a sign-out is dropped. */
  saveRequestId: string | null;
  /**
   * Snapshot taken on save.pending so save.rejected can restore it.
   *
   * A single slot is only sound because at most one save is ever outstanding —
   * see the `condition` on `saveTicketPushPrefs`. Overlapping saves would let
   * the second snapshot the first one's *unconfirmed* optimistic value as
   * "last known good".
   */
  rollback: TicketPushPreferences | null;
  error: string | null;
  /**
   * Which operation produced `error`. Both thunks write the same field, and the
   * Settings sheet toasts only a failed save: a failed read stands in the
   * sheet itself, with a "Try again".
   */
  errorKind: 'load' | 'save' | null;
}

const initialState: NotificationPrefsState = {
  // Keep the pre-load switches aligned with normalization on older servers that omit repliesEnabled.
  prefs: { ...TICKET_PUSH_PREFERENCE_DEFAULTS },
  status: 'idle',
  known: false,
  loadRequestId: null,
  saving: false,
  saveRequestId: null,
  rollback: null,
  error: null,
  errorKind: null,
};

function messageOf(err: unknown, fallback: string): string {
  return (err as { message?: string } | null)?.message ?? fallback;
}

export const loadTicketPushPrefs = createAsyncThunk(
  'notificationPrefs/load',
  async (_: void, { rejectWithValue }) => {
    try {
      return await getTicketPushPrefs();
    } catch (err: unknown) {
      return rejectWithValue(messageOf(err, 'Failed to load notification settings'));
    }
  },
  {
    // A read beside a save could answer with the value from before it. The
    // save's own answer carries every setting, so the read adds nothing.
    condition: (_: void, { getState }) =>
      !(getState() as { notificationPrefs: NotificationPrefsState }).notificationPrefs.saving,
  }
);

export const saveTicketPushPrefs = createAsyncThunk(
  'notificationPrefs/save',
  async (patch: UpdateTicketPushPreferences, { rejectWithValue }) => {
    try {
      return await updateTicketPushPrefs(patch);
    } catch (err: unknown) {
      return rejectWithValue(messageOf(err, 'Failed to save notification settings'));
    }
  },
  {
    /**
     * One save at a time. The single `rollback` slot is only truthful while no
     * other save is outstanding, and the Settings controls already disable
     * themselves during a save — but a tap landing inside that render tick
     * would still get through, so the invariant is enforced here rather than
     * trusted to the component.
     *
     * `dispatchConditionRejection` stays at its default (false), so a refused
     * save dispatches nothing at all: no optimistic move, no error, no toast.
     */
    condition: (_patch, { getState }) => {
      const { known, saving } = (getState() as { notificationPrefs: NotificationPrefsState })
        .notificationPrefs;
      return known && !saving;
    },
  }
);

const notificationPrefsSlice = createSlice({
  name: 'notificationPrefs',
  initialState,
  reducers: {
    clearError: (state) => {
      state.error = null;
      state.errorKind = null;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(loadTicketPushPrefs.pending, (state, action) => {
        state.loadRequestId = action.meta.requestId;
        state.status = 'loading';
      })
      .addCase(loadTicketPushPrefs.fulfilled, (state, action) => {
        if (state.loadRequestId !== action.meta.requestId) return;
        state.loadRequestId = null;
        state.known = true;
        state.prefs = action.payload;
        state.status = 'ready';
        state.error = null;
        state.errorKind = null;
      })
      .addCase(loadTicketPushPrefs.rejected, (state, action) => {
        if (state.loadRequestId !== action.meta.requestId) return;
        state.loadRequestId = null;
        // `prefs` stays, but it is no longer shown as the person's setting.
        state.known = false;
        state.status = 'error';
        state.error = (action.payload as string) ?? action.error.message ?? 'Failed to load';
        state.errorKind = 'load';
      })
      .addCase(saveTicketPushPrefs.pending, (state, action) => {
        state.rollback = { ...state.prefs };
        state.prefs = { ...state.prefs, ...action.meta.arg };
        state.saving = true;
        state.saveRequestId = action.meta.requestId;
        // A read that began earlier must not put the old value back.
        state.loadRequestId = null;
        state.status = 'ready';
        state.error = null;
        state.errorKind = null;
      })
      .addCase(saveTicketPushPrefs.fulfilled, (state, action) => {
        if (state.saveRequestId !== action.meta.requestId) return;
        state.saveRequestId = null;
        // Adopt the echo rather than keeping the optimistic value: the server
        // is the authority on what was actually stored.
        state.prefs = action.payload;
        state.saving = false;
        state.rollback = null;
        state.status = 'ready';
      })
      .addCase(saveTicketPushPrefs.rejected, (state, action) => {
        if (state.saveRequestId !== action.meta.requestId) return;
        state.saveRequestId = null;
        if (state.rollback) state.prefs = state.rollback;
        state.rollback = null;
        state.saving = false;
        state.error = (action.payload as string) ?? action.error.message ?? 'Failed to save';
        state.errorKind = 'save';
      });
  },
});

export const { clearError } = notificationPrefsSlice.actions;
export default notificationPrefsSlice.reducer;

export const selectTicketPushPrefs = (state: { notificationPrefs: NotificationPrefsState }) =>
  state.notificationPrefs.prefs;
export const selectTicketPushPrefsSaving = (state: { notificationPrefs: NotificationPrefsState }) =>
  state.notificationPrefs.saving;
export const selectTicketPushPrefsError = (state: { notificationPrefs: NotificationPrefsState }) =>
  state.notificationPrefs.error;
export const selectTicketPushPrefsErrorKind = (state: {
  notificationPrefs: NotificationPrefsState;
}) => state.notificationPrefs.errorKind;
export const selectTicketPushPrefsKnown = (state: { notificationPrefs: NotificationPrefsState }) =>
  state.notificationPrefs.known;
export const selectTicketPushPrefsStatus = (state: { notificationPrefs: NotificationPrefsState }) =>
  state.notificationPrefs.status;

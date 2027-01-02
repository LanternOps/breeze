/**
 * What a new connection must bring back (#14905): the one place that remembers
 * the user and the screen the operator chose, the limits of the stream, and
 * whether the keyboard and mouse at the remote computer were blocked.
 *
 * A new connection of the agent starts from nothing: on the first screen,
 * without limits, without the block. And when the session that is asked for does
 * not exist any more, the agent takes another one without saying so. Therefore
 * the list of sessions it sends next is compared with the user that was asked for.
 */

/** A session at the remote computer. `username` is null (or empty) when it is not known. */
export interface RemoteUser {
  sessionId: number;
  username: string | null;
}

export interface RemoteMonitor {
  index: number;
  name: string;
}

/** What the operator chose for the picture over WebSocket. `maxFps` null: no limit was chosen. */
export interface PictureChoice {
  quality: number;
  scale: number;
  maxFps: number | null;
}

/** How long the remote computer has to say who and what it shows, from the moment it can be asked. */
export const BRING_BACK_LIMIT_MS = 5_000;

/**
 * Whether the connection shows the user it asked for.
 * `none`: it asked for nobody. `missing`: it shows somebody else.
 * `silent`: no list came in time; a later one can still settle it.
 * `unknown`: there is no user to ask for, but the one before was only accepted.
 */
type UserCheck = 'none' | 'waiting' | 'there' | 'missing' | 'silent' | 'unknown';

interface MonitorRequest extends RemoteMonitor {
  /** Asked for by the viewer after a new connection, not by the operator. */
  again: boolean;
}

function isSameUser(known: RemoteUser, now: RemoteUser): boolean {
  return known.sessionId === now.sessionId && (!known.username || known.username === now.username);
}

export class BringBack {
  /** The user the operator chose, or whose session the link names. */
  user: RemoteUser | null = null;
  /** In kbit/s. Null: not chosen, the agent decides. */
  bitrate: number | null = null;
  picture: PictureChoice | null = null;

  private check: UserCheck = 'none';
  /** The operator went on with a picture although the chosen user was not there. */
  private accepted = false;
  private monitor: RemoteMonitor | null = null;
  /** Requests the agent has not answered. It answers them in order. */
  private requests: MonitorRequest[] = [];
  /** A request that another screen seemed to answer. The secure desktop of Windows says the same unasked. */
  private missed: MonitorRequest | null = null;
  /** The chosen screen is still to be asked for on this connection. */
  private monitorIsDue = false;
  private blocked = false;
  private blockEnded = false;

  /** Another viewer session. `sessionId`: the one its link names. */
  reset(sessionId: number | undefined): void {
    this.user = sessionId === undefined ? null : { sessionId, username: null };
    this.bitrate = null;
    this.picture = null;
    this.check = 'none';
    this.accepted = false;
    this.forgetMonitor();
    this.blocked = false;
    this.blockEnded = false;
  }

  /** A new connection is installed. What the old one still had open is settled. */
  newConnection(): void {
    // For nobody the agent can choose anybody, also somebody else than last time.
    this.check = this.user ? 'waiting' : this.accepted ? 'unknown' : 'none';
    // The last click counts, answered or not.
    const last = this.requests[this.requests.length - 1];
    if (last) this.monitor = { index: last.index, name: last.name };
    this.requests = [];
    this.missed = null;
    this.monitorIsDue = this.monitor !== null;
    this.endBlock();
  }

  /** A WebSocket cannot ask for a user and sends no list. It shows the session its agent runs in. */
  newWebSocket(): void {
    this.check = this.user ? 'silent' : 'none';
    this.endBlock();
  }

  /** The session goes on over VNC, which shows the one screen of whoever is there. */
  leaveWebRTC(): void {
    this.user = null;
    this.check = 'none';
    this.accepted = false;
    this.forgetMonitor();
    this.endBlock();
  }

  // ── The user ──

  userToAskFor(): number | undefined {
    return this.user?.sessionId;
  }

  /** The operator chose a user. Returns what undoes it when the switch fails. */
  switchUser(user: RemoteUser): () => void {
    const before = { user: this.user, accepted: this.accepted, monitor: this.monitor, requests: this.requests };
    if (this.user?.sessionId !== user.sessionId) this.forgetMonitor();
    this.user = user;
    this.accepted = false;
    return () => {
      this.user = before.user;
      this.accepted = before.accepted;
      this.monitor = before.monitor;
      this.requests = before.requests;
    };
  }

  /** The operator goes on with the picture as it is, until the next connection. */
  acceptUser(): void {
    this.user = null;
    this.accepted = true;
    this.check = 'none';
  }

  /** The list of sessions of the current connection. Returns whether it settled anything. */
  onSessions(sessions: readonly RemoteUser[]): boolean {
    if (!this.user || (this.check !== 'waiting' && this.check !== 'silent')) return false;
    const known = this.user;
    const now = sessions.find((session) => isSameUser(known, session));
    if (!now) {
      this.check = 'missing';
      return true;
    }
    this.check = 'there';
    if (!known.username && now.username) this.user = { sessionId: now.sessionId, username: now.username };
    return true;
  }

  /** Whether the connection may show somebody else than the user that was chosen. */
  holdsInput(): boolean {
    return this.check === 'waiting' || this.userIsAway();
  }

  /** The same, and there is nothing more to wait for: the operator decides. */
  userIsAway(): boolean {
    return this.check === 'missing' || this.check === 'silent' || this.check === 'unknown';
  }

  userIsSilent(): boolean {
    return this.check === 'silent';
  }

  // ── The screen ──

  /** The operator chose a screen; the request for it goes out now. */
  askForMonitor(monitor: RemoteMonitor): void {
    this.monitorIsDue = false;
    for (const request of this.requests) request.again = false;
    this.requests.push({ index: monitor.index, name: monitor.name, again: false });
  }

  /** The viewer asks for the chosen screen after `onMonitors` named it. */
  askAgain(index: number): void {
    this.requests.push({ index, name: this.monitor?.name ?? '', again: true });
  }

  /** The screens of a new connection: the index to ask for, `gone`, or null for nothing to do. */
  onMonitors(monitors: readonly RemoteMonitor[]): number | 'gone' | null {
    const chosen = this.monitor;
    if (!this.monitorIsDue || !chosen) return null;
    this.monitorIsDue = false;
    const atIndex = monitors.find((m) => m.index === chosen.index);
    const byName = monitors.filter((m) => m.name === chosen.name);
    const found = atIndex && (!chosen.name || atIndex.name === chosen.name) ? atIndex
      : chosen.name && byName.length === 1 ? byName[0] : undefined;
    if (!found) {
      this.monitor = null;
      return 'gone';
    }
    this.monitor = { index: found.index, name: found.name };
    // A connection starts on the first screen.
    return found.index === 0 ? null : found.index;
  }

  /**
   * Every `monitor_switched`. `restored` and `refused` answer a request of the
   * viewer itself; the operator sees the answer to their own.
   */
  onMonitorSwitched(msg: Record<string, unknown>): 'restored' | 'refused' | null {
    // With a reason it is the new size or place of the screen that is shown.
    if (msg.reason !== undefined) return null;
    const at = this.requests.findIndex((request) => request.index === msg.index);
    const late = this.missed;
    if (at === -1 && late && late.index === msg.index) {
      this.missed = null;
      this.monitor = { index: late.index, name: late.name };
      return 'restored';
    }
    const [answered] = at === -1 ? this.requests.splice(0, 1) : this.requests.splice(0, at + 1).slice(-1);
    if (!answered) return null;
    this.missed = at === -1 ? answered : null;
    if (at !== -1) {
      this.monitor = { index: answered.index, name: answered.name };
      return answered.again ? 'restored' : null;
    }
    if (!answered.again) return null;
    this.monitor = null;
    return 'refused';
  }

  // ── The block ──

  /** Asked for, or what the agent says about it. */
  onBlock(blocked: boolean): void {
    this.blocked = blocked;
  }

  /** Whether the block ended with an older connection. True once. */
  takeEndedBlock(): boolean {
    const ended = this.blockEnded;
    this.blockEnded = false;
    return ended;
  }

  // ── The limits ──

  /** What a new control channel is told. */
  webrtcMessages(): Array<Record<string, unknown>> {
    return this.bitrate === null ? [] : [{ type: 'set_bitrate', value: this.bitrate * 1000 }];
  }

  /** What a new WebSocket is told; null when nothing was chosen. */
  webSocketConfig(): Record<string, unknown> | null {
    if (!this.picture) return null;
    const { quality, scale, maxFps } = this.picture;
    return { type: 'config', quality, scaleFactor: scale, ...(maxFps === null ? {} : { maxFps }) };
  }

  /** BRING_BACK_LIMIT_MS are over. Says what the remote computer did not answer. */
  timeIsUp(): { user: boolean; monitor: boolean } {
    const user = this.check === 'waiting';
    if (user) this.check = 'silent';
    const monitor = this.monitorIsDue || this.requests.some((request) => request.again);
    return { user, monitor };
  }

  private forgetMonitor(): void {
    this.monitor = null;
    this.requests = [];
    this.missed = null;
    this.monitorIsDue = false;
  }

  private endBlock(): void {
    this.blockEnded ||= this.blocked;
    this.blocked = false;
  }
}

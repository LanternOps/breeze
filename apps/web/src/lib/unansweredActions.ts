/**
 * Hyper-V actions and restore starts whose answer has not come. Kept outside the
 * page, per organization, and mirrored to sessionStorage: a page that is left,
 * an organization switch or a reload must not turn a button on again while the
 * action may still run. An entry is only ever handed to its own organization.
 *
 * Cleared at sign-out: auth.ts's logout() calls clearUnansweredActions()
 * directly, because session expiry reaches logout() without the logout hooks.
 * A tab can also reach the sign-in page without logout(), so login() names the
 * user, and what another user left is dropped. Imports nothing from auth.ts.
 */

export type PowerAction = 'start' | 'stop' | 'force_stop' | 'pause' | 'resume' | 'save';
export type CheckpointAction = 'create' | 'delete' | 'apply';
export type VmActionKey = PowerAction | `checkpoint-${CheckpointAction}`;

export type VmActionRequest = {
  vmId: string;
  deviceId: string;
  vmName: string;
  key: VmActionKey;
  /** The id the host itself gives the machine; a discovery answers with it. */
  hostVmId?: string;
  /** Checkpoint actions only. */
  checkpointName?: string;
  /** Before a create: the checkpoints that already had this name. Missing when that is not known. */
  knownCheckpointIds?: string[];
};

/**
 * `running`: no answer yet, until the time limit makes it `unknown`. `unknown`:
 * it may have run, may still run, or may never have started. `done`: it ran, and
 * only the new state of the machine is still awaited.
 */
export type VmAction = VmActionRequest & {
  orgId: string;
  /** When it was sent; also its id. */
  at: number;
  until: number;
  status: 'running' | 'unknown' | 'done';
  /** The discovery that follows the answer still runs. */
  refreshing: boolean;
};

export type RestoreKind = 'files' | 'vm';
/** A start of a restore that has no answer. */
export type RestoreStart = { orgId: string; kind: RestoreKind; device: string | null; at: number };

/** What a discovery says about a machine. */
export type DiscoveredVm = { id?: unknown; state?: unknown; checkpoints?: unknown };

type HostRef = { orgId: string; deviceId: string };
export type UnansweredState = {
  readonly actions: readonly VmAction[];
  readonly restores: readonly RestoreStart[];
  /** Hosts whose stored state is older than an action on them. */
  readonly staleHosts: readonly HostRef[];
};

const STORAGE_KEY = 'breeze.unansweredActions.v1';
const EMPTY: UnansweredState = { actions: [], restores: [], staleHosts: [] };

let state: UnansweredState = EMPTY;
let owner: string | null = null;
let restored = false;
let lastAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const clearListeners = new Set<() => void>();

const isText = (value: unknown): value is string => typeof value === 'string';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const listOf = <T>(value: unknown, isItem: (item: Record<string, unknown>) => boolean): T[] =>
  (Array.isArray(value) ? value.filter((item) => isRecord(item) && isItem(item)) as T[] : []);

const isSame = (a: VmAction, b: VmAction) => a.orgId === b.orgId && a.vmId === b.vmId && a.key === b.key;

/** `running` past its limit becomes `unknown`, in place of an older one of the same kind. */
function expire(current: UnansweredState): UnansweredState {
  const now = Date.now();
  const late = current.actions.filter((action) => action.status === 'running' && action.until <= now);
  if (late.length === 0) return current;
  return {
    ...current,
    actions: current.actions.flatMap((action): VmAction[] => {
      if (late.includes(action)) return [{ ...action, status: 'unknown' }];
      return action.status === 'unknown' && late.some((other) => isSame(other, action)) ? [] : [action];
    }),
  };
}

function restoreOnce(): void {
  if (restored || typeof window === 'undefined') return;
  restored = true;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    const stored: unknown = raw ? JSON.parse(raw) : null;
    if (!isRecord(stored)) return;
    owner = isText(stored.owner) ? stored.owner : null;
    state = expire({
      // A page that is gone waits for no discovery any more.
      actions: listOf<VmAction>(stored.actions, (item) => [item.orgId, item.deviceId, item.vmId, item.vmName, item.key].every(isText)
        && typeof item.at === 'number' && typeof item.until === 'number'
        && (item.status === 'running' || item.status === 'unknown'))
        .map((action) => ({ ...action, refreshing: false })),
      restores: listOf<RestoreStart>(stored.restores, (item) => isText(item.orgId) && isText(item.kind) && typeof item.at === 'number'),
      staleHosts: listOf<HostRef>(stored.staleHosts, (item) => isText(item.orgId) && isText(item.deviceId)),
    });
    lastAt = Math.max(0, ...state.actions.map((action) => action.at), ...state.restores.map((start) => start.at));
    schedule();
  } catch { /* Storage disabled or unreadable: memory only. */ }
}

function persist(): void {
  try {
    if (state === EMPTY && owner === null) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ owner, ...state }));
  } catch { /* Storage disabled or full: memory only. */ }
}

function schedule(): void {
  clearTimeout(timer);
  const limits = state.actions.filter((action) => action.status === 'running').map((action) => action.until);
  if (limits.length > 0) timer = setTimeout(() => update((current) => current), Math.max(0, Math.min(...limits) - Date.now()) + 1);
}

function update(change: (current: UnansweredState) => UnansweredState): void {
  restoreOnce();
  const next = expire(change(state));
  if (next !== state) {
    state = next;
    persist();
    for (const listener of [...listeners]) listener();
  }
  schedule();
}

export function subscribeUnanswered(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getUnanswered(): UnansweredState {
  restoreOnce();
  return state;
}
export const getServerUnanswered = (): UnansweredState => EMPTY;

/** Runs when everything is cleared: for what waits on an entry. */
export function onUnansweredCleared(listener: () => void): void {
  clearListeners.add(listener);
}

/** A time that never repeats and never runs back: it orders actions and discoveries. */
export function nextMoment(): number {
  restoreOnce();
  lastAt = Math.max(Date.now(), lastAt + 1);
  return lastAt;
}

/** Null when an action of this machine still runs. */
export function beginVmAction(orgId: string, request: VmActionRequest, limitMs: number): number | null {
  const busy = getUnanswered().actions.some((action) =>
    action.orgId === orgId && action.vmId === request.vmId && (action.status === 'running' || action.refreshing));
  if (busy) return null;
  const at = nextMoment();
  update((current) => ({
    ...current,
    actions: [...current.actions, { ...request, orgId, at, until: Date.now() + limitMs, status: 'running', refreshing: false }],
  }));
  return at;
}

/** The API said that the action did not run. */
export function dropVmAction(at: number): void {
  update((current) => ({ ...current, actions: current.actions.filter((action) => action.at !== at) }));
}

/**
 * The action ran (`done`), or its answer will not come (`unknown`). A discovery
 * follows. False when the entry is gone: the user signed out meanwhile.
 */
export function settleVmAction(at: number, status: 'done' | 'unknown'): boolean {
  const own = getUnanswered().actions.find((action) => action.at === at);
  if (!own) return false;
  update((current) => ({
    ...current,
    actions: current.actions.flatMap((action): VmAction[] => {
      if (action.at === at) return [{ ...action, status, refreshing: true }];
      return isSame(action, own) ? [] : [action];
    }),
  }));
  return true;
}

/** The discovery after the answer has ended, well or not. */
export function endVmActionRefresh(at: number): void {
  update((current) => ({
    ...current,
    actions: current.actions.flatMap((action): VmAction[] => {
      if (action.at !== at) return [action];
      return action.status === 'done' ? [] : [{ ...action, refreshing: false }];
    }),
  }));
}

const STATE_AFTER: Partial<Record<VmActionKey, string>> = {
  start: 'running',
  resume: 'running',
  stop: 'off',
  force_stop: 'off',
  pause: 'paused',
  save: 'saved',
};

type SeenCheckpoint = { id: string; name: string };
/** Every checkpoint of a tree; null when the list itself is missing. */
export function flattenCheckpoints(value: unknown): SeenCheckpoint[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(isRecord).flatMap((item) => [
    { id: isText(item.id) ? item.id : '', name: isText(item.name) ? item.name : '' },
    ...(flattenCheckpoints(item.children) ?? []),
  ]);
}
/** The host compares names in any case. */
export const isCheckpointNamed = (name: string) => (checkpoint: { name: string }) =>
  checkpoint.name.trim().toLowerCase() === name.trim().toLowerCase();

/**
 * True when the machine is as the action leaves it. An applied checkpoint leaves
 * nothing to see. The host reports a missing list both for "no checkpoints" and
 * for "could not read them", so that says nothing.
 */
function showsEffect(action: VmAction, vms: readonly DiscoveredVm[]): boolean {
  const wantedId = action.hostVmId?.toLowerCase();
  const vm = wantedId ? vms.find((item) => isText(item?.id) && item.id.toLowerCase() === wantedId) : undefined;
  if (!vm) return false;
  const wantedState = STATE_AFTER[action.key];
  if (wantedState) return isText(vm.state) && vm.state.toLowerCase() === wantedState;
  const checkpoints = flattenCheckpoints(vm.checkpoints);
  if (!checkpoints || !action.checkpointName) return false;
  const named = checkpoints.filter(isCheckpointNamed(action.checkpointName));
  if (action.key === 'checkpoint-delete') return named.length === 0;
  const known = action.knownCheckpointIds;
  return action.key === 'checkpoint-create' && known !== undefined
    && named.some(({ id }) => id !== '' && !known.includes(id));
}

/** Clears the unknown actions of a host whose effect this discovery shows. `askedAt`: when it was asked. */
export function applyDiscovery(orgId: string, deviceId: string, askedAt: number, vms: readonly DiscoveredVm[]): void {
  update((current) => ({
    ...current,
    actions: current.actions.filter((action) => !(action.status === 'unknown'
      && action.orgId === orgId && action.deviceId === deviceId && action.at < askedAt && showsEffect(action, vms))),
  }));
}

export function setHostStale(orgId: string, deviceId: string, stale: boolean): void {
  update((current) => {
    const others = current.staleHosts.filter((host) => host.orgId !== orgId || host.deviceId !== deviceId);
    return { ...current, staleHosts: stale ? [...others, { orgId, deviceId }] : others };
  });
}

export function beginRestoreStart(orgId: string, kind: RestoreKind, device: string | null): number {
  const at = nextMoment();
  update((current) => ({ ...current, restores: [...current.restores, { orgId, kind, device, at }] }));
  return at;
}

/** The answer came, or the user looked and wants to start again. */
export function endRestoreStart(at: number): void {
  update((current) => ({ ...current, restores: current.restores.filter((start) => start.at !== at) }));
}

/** At sign-out: nothing may reach the next user of this tab. */
export function clearUnansweredActions(): void {
  restored = true;
  owner = null;
  state = EMPTY;
  clearTimeout(timer);
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage disabled. */ }
  for (const listener of [...clearListeners, ...listeners]) listener();
}

/** At sign-in: keeps what this user left, drops what anybody else did. */
export function claimUnansweredActions(userId: string): void {
  restoreOnce();
  if (owner !== userId) clearUnansweredActions();
  owner = userId;
  persist();
}

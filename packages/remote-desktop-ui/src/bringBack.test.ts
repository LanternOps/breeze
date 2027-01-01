import { beforeEach, describe, expect, it } from 'vitest';
import { BringBack } from './bringBack';

// What a new connection must bring back: one test for each item, and for two losses in a row.

const OLIVE = { sessionId: 2, username: 'olive' };
const MAX = { sessionId: 3, username: 'max' };
const LEFT = { index: 0, name: 'Left' };
const RIGHT = { index: 1, name: 'Right' };
const switched = (index: number, more: object = {}) => ({ type: 'monitor_switched', index, ...more });

let back: BringBack;
beforeEach(() => { back = new BringBack(); });
/** The line is lost and a new connection is up. */
const loss = () => back.newConnection();

describe('the user', () => {
  it('is nobody until one is chosen: nothing is asked for and nothing is held', () => {
    loss();
    expect(back.userToAskFor()).toBeUndefined();
    expect(back.onSessions([MAX])).toBe(false);
    expect(back.holdsInput()).toBe(false);
  });

  it('is asked for again after one loss and after two, and input waits until the user is there', () => {
    back.switchUser(OLIVE);
    for (let i = 0; i < 3; i++) {
      expect(back.userToAskFor()).toBe(2);
      loss();
      expect(back.holdsInput()).toBe(true);
      expect(back.onSessions([MAX, OLIVE])).toBe(true);
      expect(back.holdsInput()).toBe(false);
      expect(back.userIsAway()).toBe(false);
    }
  });

  it('is still asked for when the second loss comes before the first answer', () => {
    back.switchUser(OLIVE);
    loss();
    loss();
    expect(back.userToAskFor()).toBe(2);
    expect(back.holdsInput()).toBe(true);
  });

  it.each([
    ['is not in the list', [MAX]],
    ['is another one with the same number', [{ sessionId: 2, username: 'max' }]],
    ['is the sign-in screen now', [{ sessionId: 2, username: '' }]],
    ['is in no list', []],
  ])('holds input when the session %s, also after a later list', (_name, list) => {
    back.switchUser(OLIVE);
    loss();
    expect(back.onSessions(list)).toBe(true);
    expect(back.holdsInput()).toBe(true);
    expect(back.userIsAway()).toBe(true);
    // This connection shows somebody else, also when the user signs in again.
    expect(back.onSessions([OLIVE])).toBe(false);
    expect(back.holdsInput()).toBe(true);
    // The next connection asks for the same user.
    expect(back.userToAskFor()).toBe(2);
    loss();
    back.onSessions([OLIVE]);
    expect(back.holdsInput()).toBe(false);
  });

  it('holds input when the computer says nothing, until a list comes after all', () => {
    back.switchUser(OLIVE);
    loss();
    expect(back.timeIsUp().user).toBe(true);
    expect(back.userIsAway()).toBe(true);
    expect(back.holdsInput()).toBe(true);
    expect(back.onSessions([OLIVE])).toBe(true);
    expect(back.userIsAway()).toBe(false);
    expect(back.timeIsUp().user).toBe(false);
  });

  it('takes the picture as it is when the operator accepts it', () => {
    back.switchUser(OLIVE);
    loss();
    back.onSessions([MAX]);
    back.acceptUser();
    expect(back.holdsInput()).toBe(false);
    expect(back.userIsAway()).toBe(false);
    expect(back.userToAskFor()).toBeUndefined();
  });

  it('learns a name that was not known, and holds input when it is another one later', () => {
    back.switchUser({ sessionId: 2, username: null });
    loss();
    back.onSessions([OLIVE]);
    expect(back.holdsInput()).toBe(false);
    expect(back.user).toEqual(OLIVE);
    loss();
    back.onSessions([{ sessionId: 2, username: 'max' }]);
    expect(back.holdsInput()).toBe(true);
  });

  it('goes back to the user before when a switch fails, with the screen', () => {
    back.switchUser(OLIVE);
    loss();
    back.onSessions([OLIVE]);
    back.askForMonitor(RIGHT);
    back.onMonitorSwitched(switched(1));
    const undo = back.switchUser(MAX);
    expect(back.userToAskFor()).toBe(3);
    undo();
    expect(back.userToAskFor()).toBe(2);
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
  });

  it('is nobody any more after a change to VNC', () => {
    back.switchUser(OLIVE);
    back.askForMonitor(RIGHT);
    back.leaveWebRTC();
    expect(back.holdsInput()).toBe(false);
    loss();
    expect(back.userToAskFor()).toBeUndefined();
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });
});

describe('the screen', () => {
  const choose = (monitor: typeof LEFT) => {
    back.askForMonitor(monitor);
    back.onMonitorSwitched(switched(monitor.index));
  };

  it('stays the first one when none was chosen', () => {
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });

  it('is asked for again after one loss and after two', () => {
    choose(RIGHT);
    for (let i = 0; i < 2; i++) {
      loss();
      expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
      back.askAgain(1);
      expect(back.onMonitorSwitched(switched(1))).toBe('restored');
    }
  });

  it('is still asked for when the second loss comes before the answer', () => {
    choose(RIGHT);
    loss();
    back.onMonitors([LEFT, RIGHT]);
    back.askAgain(1);
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
  });

  it('is asked for once in one connection', () => {
    choose(RIGHT);
    loss();
    back.onMonitors([LEFT, RIGHT]);
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });

  it('is found by its name at another place', () => {
    choose(RIGHT);
    loss();
    expect(back.onMonitors([LEFT, { index: 1, name: 'New' }, { index: 2, name: 'Right' }])).toBe(2);
  });

  it('is asked for when the line was lost before the answer', () => {
    back.askForMonitor(RIGHT);
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
  });

  it('needs no request when it is the one a connection starts on', () => {
    choose(RIGHT);
    choose(LEFT);
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });

  it.each([
    ['is not there', [LEFT]],
    ['has another one in its place', [LEFT, { index: 1, name: 'Other' }]],
    ['is in no list', []],
  ])('is gone when it %s, and is then forgotten', (_name, list) => {
    choose(RIGHT);
    loss();
    expect(back.onMonitors(list)).toBe('gone');
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });

  it('is refused when the computer stays where it was', () => {
    choose(RIGHT);
    loss();
    back.onMonitors([LEFT, RIGHT]);
    back.askAgain(1);
    expect(back.onMonitorSwitched(switched(0))).toBe('refused');
    loss();
    expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  });

  it('is not the one of a refused click', () => {
    choose(RIGHT);
    back.askForMonitor({ index: 2, name: 'Third' });
    expect(back.onMonitorSwitched(switched(1))).toBeNull();
    loss();
    expect(back.onMonitors([LEFT, RIGHT, { index: 2, name: 'Third' }])).toBe(1);
  });

  it('is the last one of several quick clicks', () => {
    back.askForMonitor(RIGHT);
    back.askForMonitor({ index: 2, name: 'Third' });
    back.onMonitorSwitched(switched(1));
    loss();
    expect(back.onMonitors([LEFT, RIGHT, { index: 2, name: 'Third' }])).toBe(2);
  });

  it('does not take a new size for an answer', () => {
    choose(RIGHT);
    loss();
    back.onMonitors([LEFT, RIGHT]);
    back.askAgain(1);
    expect(back.onMonitorSwitched(switched(0, { reason: 'resolution_change' }))).toBeNull();
    expect(back.onMonitorSwitched(switched(1))).toBe('restored');
  });

  it('follows a click of the operator, who does not hear of the older choice', () => {
    choose(RIGHT);
    loss();
    back.onMonitors([LEFT, RIGHT]);
    back.askAgain(1);
    back.askForMonitor(LEFT);
    expect(back.onMonitorSwitched(switched(1))).toBeNull();
    expect(back.onMonitorSwitched(switched(0))).toBeNull();
    expect(back.timeIsUp().monitor).toBe(false);
  });

  it('is missed when the computer does not answer in time, and found when it answers late', () => {
    choose(RIGHT);
    loss();
    expect(back.timeIsUp().monitor).toBe(true);
    back.onMonitors([LEFT, RIGHT]);
    back.askAgain(1);
    expect(back.timeIsUp().monitor).toBe(true);
    expect(back.onMonitorSwitched(switched(1))).toBe('restored');
    expect(back.timeIsUp().monitor).toBe(false);
  });
});

describe('the block of the keyboard and mouse at the remote computer', () => {
  it('is off after a loss, which is said once', () => {
    back.onBlock(true);
    loss();
    expect(back.takeEndedBlock()).toBe(true);
    expect(back.takeEndedBlock()).toBe(false);
    loss();
    expect(back.takeEndedBlock()).toBe(false);
  });

  it('is said after two losses in a row, when the first connection never came up', () => {
    back.onBlock(true);
    loss();
    loss();
    expect(back.takeEndedBlock()).toBe(true);
  });

  it('is not said when it was off already', () => {
    back.onBlock(true);
    back.onBlock(false);
    loss();
    expect(back.takeEndedBlock()).toBe(false);
  });

  it('is off on VNC too', () => {
    back.onBlock(true);
    back.leaveWebRTC();
    expect(back.takeEndedBlock()).toBe(true);
  });
});

describe('the limits of the stream', () => {
  it('are not sent until the operator chose one', () => {
    expect(back.webrtcMessages()).toEqual([]);
    expect(back.webSocketConfig()).toBeNull();
  });

  it('are sent to each new connection', () => {
    back.bitrate = 4000;
    for (let i = 0; i < 3; i++) {
      expect(back.webrtcMessages()).toEqual([{ type: 'set_bitrate', value: 4_000_000 }]);
      loss();
    }
  });

  it('are sent to each new WebSocket, without a limit that was not chosen', () => {
    back.picture = { quality: 80, scale: 0.5, maxFps: null };
    for (let i = 0; i < 2; i++) {
      expect(back.webSocketConfig()).toEqual({ type: 'config', quality: 80, scaleFactor: 0.5 });
      loss();
    }
    back.picture = { quality: 80, scale: 0.5, maxFps: 10 };
    expect(back.webSocketConfig()).toEqual({ type: 'config', quality: 80, scaleFactor: 0.5, maxFps: 10 });
  });
});

it('keeps nothing for another session', () => {
  back.switchUser(OLIVE);
  back.askForMonitor(RIGHT);
  back.onBlock(true);
  back.bitrate = 4000;
  back.picture = { quality: 80, scale: 1, maxFps: 5 };
  back.reset(undefined);
  expect(back.userToAskFor()).toBeUndefined();
  loss();
  expect(back.onMonitors([LEFT, RIGHT])).toBeNull();
  expect(back.takeEndedBlock()).toBe(false);
  expect(back.webrtcMessages()).toEqual([]);
  expect(back.webSocketConfig()).toBeNull();
  back.reset(7);
  expect(back.userToAskFor()).toBe(7);
});

describe('a user the operator only accepted', () => {
  it('is not known after the next loss, so input waits for the operator again, each time', () => {
    back.switchUser(OLIVE);
    loss();
    back.onSessions([MAX]);
    back.acceptUser();
    expect(back.holdsInput()).toBe(false);
    for (let i = 0; i < 2; i++) {
      loss();
      expect(back.userToAskFor()).toBeUndefined();
      expect([back.holdsInput(), back.userIsAway()]).toEqual([true, true]);
      expect(back.onSessions([MAX])).toBe(false);
      back.acceptUser();
      expect(back.holdsInput()).toBe(false);
    }
  });

  it('is waited for again when a change of the user failed', () => {
    back.acceptUser();
    back.switchUser(OLIVE)();
    loss();
    expect(back.userIsAway()).toBe(true);
  });

  it('is settled by a choice, a new session and VNC', () => {
    for (const settle of [() => back.switchUser(OLIVE), () => back.reset(undefined), () => back.leaveWebRTC()]) {
      back.acceptUser();
      settle();
      loss();
      expect(back.userIsAway()).toBe(false);
    }
  });
});

describe('over WebSocket, which cannot ask for a user', () => {
  it('input waits for the operator when one was chosen, and only then', () => {
    back.newWebSocket();
    expect(back.holdsInput()).toBe(false);
    back.switchUser(OLIVE);
    back.newWebSocket();
    expect(back.userIsAway()).toBe(true);
    back.acceptUser();
    // This agent shows its own session, always the same one.
    back.newWebSocket();
    expect(back.holdsInput()).toBe(false);
  });
});

it('a message of the secure desktop before the answer does not lose the screen', () => {
  back.askForMonitor(RIGHT);
  expect(back.onMonitorSwitched(switched(0))).toBeNull(); // the computer shows its sign-in desktop
  back.onMonitorSwitched(switched(1)); // the answer
  loss();
  expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
  back.askAgain(1);
  expect(back.onMonitorSwitched(switched(0))).toBe('refused');
  expect(back.onMonitorSwitched(switched(1))).toBe('restored');
  loss();
  expect(back.onMonitors([LEFT, RIGHT])).toBe(1);
});

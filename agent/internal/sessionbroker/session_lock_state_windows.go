//go:build windows

package sessionbroker

import "strconv"

// SessionLockState reads a Windows session's lock state and connection state,
// as SYSTEM, for any session. The lock state comes from WTSSessionInfoEx's
// SessionFlags (the reader the session detector uses); the connection state
// from WTSConnectState (wtsInfoConnectState, info class 8). Each read is
// fresh, so a caller polling it sees a session that disconnects or reconnects
// on its latest state.
func SessionLockState(winSessionID string) SessionLockReading {
	id, err := strconv.ParseUint(winSessionID, 10, 32)
	if err != nil {
		return SessionLockReading{}
	}
	d := &windowsDetector{}
	var r SessionLockReading
	if _, flags, ok := d.querySessionLastInput(uint32(id)); ok {
		r.Locked, r.LockKnown = wtsLockState(flags)
	}
	if state, ok := d.querySessionUint32(uint32(id), wtsInfoConnectState); ok {
		r.Disconnected, r.ConnectKnown = state == wtsDisconnected, true
	}
	return r
}

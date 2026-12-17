//go:build windows

package sessionbroker

import "strconv"

// SessionLockState reads whether a Windows session's desktop is locked, from
// WTSSessionInfoEx's SessionFlags (the reader the session detector uses).
// known is false when the session cannot be read or reports
// WTS_SESSIONSTATE_UNKNOWN. Callable from SYSTEM for any session.
func SessionLockState(winSessionID string) (locked, known bool) {
	id, err := strconv.ParseUint(winSessionID, 10, 32)
	if err != nil {
		return false, false
	}
	_, flags, ok := (&windowsDetector{}).querySessionLastInput(uint32(id))
	if !ok {
		return false, false
	}
	return wtsLockState(flags)
}

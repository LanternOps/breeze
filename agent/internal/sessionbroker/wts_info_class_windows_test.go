//go:build windows

package sessionbroker

import (
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Reads this test process's own session with the real API, no fake. A wrong
// info class does not fail the call, it returns another field (class 4 returns
// the session id), so the value is checked against the connect state that
// WTSEnumerateSessions reports for the same session.
func TestConnectStateInfoClassReadsTheConnectState(t *testing.T) {
	var sid uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &sid); err != nil {
		t.Fatalf("ProcessIdToSessionId: %v", err)
	}
	d := &windowsDetector{}

	gotID, ok := d.querySessionUint32(sid, wtsInfoSessionID)
	if !ok || gotID != sid {
		t.Fatalf("WTSSessionId class: got %d (ok=%v), want this process's session %d", gotID, ok, sid)
	}

	state, ok := d.querySessionUint32(sid, wtsInfoConnectState)
	if !ok {
		t.Fatalf("WTSConnectState class: query for session %d failed", sid)
	}
	// A session running a process is Active, Connected, ConnectQuery, Shadow,
	// Disconnected (session 0 is) or Idle; never Listen, Reset, Down or Init.
	if state > 5 {
		t.Fatalf("WTSConnectState class returned %d for session %d: not a connect state of a session running a process", state, sid)
	}

	enumState, found := enumeratedConnectState(t, sid)
	if !found {
		t.Fatalf("WTSEnumerateSessions does not list this process's session %d", sid)
	}
	// If the session id equals its connect state (session 1 Connected,
	// session 4 Disconnected), the session-id class would read the same value
	// and the comparison below could not tell the classes apart.
	if sid == enumState {
		t.Skipf("session %d has connect state %d: the classes cannot be told apart here", sid, enumState)
	}
	if state != enumState {
		t.Fatalf("WTSConnectState class returned %d for session %d; WTSEnumerateSessions reports state %d", state, sid, enumState)
	}
}

func enumeratedConnectState(t *testing.T, sid uint32) (uint32, bool) {
	t.Helper()
	var info *wtsSessionInfo
	var count uint32
	r1, _, err := procWTSEnumerateSessions.Call(wtsCurrentServerHandle, 0, 1,
		uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&count)))
	if r1 == 0 {
		t.Fatalf("WTSEnumerateSessions: %v", err)
	}
	defer func() { _, _, _ = procWTSFreeMemory.Call(uintptr(unsafe.Pointer(info))) }()
	size := unsafe.Sizeof(wtsSessionInfo{})
	for i := uint32(0); i < count; i++ {
		s := (*wtsSessionInfo)(unsafe.Add(unsafe.Pointer(info), uintptr(i)*size))
		if s.SessionID == sid {
			return s.State, true
		}
	}
	return 0, false
}

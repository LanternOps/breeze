package sessionbroker

import "testing"

// The WTS info classes the agent passes to WTSQuerySessionInformationW, pinned
// to the documented WTS_INFO_CLASS and WTS_CONNECTSTATE_CLASS values
// (wtsapi32.h; the same values as windows-sys Win32::System::RemoteDesktop).
// A wrong class does not fail the call: it returns another field's value, so
// nothing else catches it. Runs on every OS: the constants carry no build tag.
func TestWTSInfoClassValuesMatchTheDocumentedEnum(t *testing.T) {
	for _, c := range []struct {
		name      string
		got, want int
	}{
		{"WTSSessionId", wtsInfoSessionID, 4},
		{"WTSUserName", wtsUserName, 5},
		{"WTSDomainName", wtsDomainName, 7},
		{"WTSConnectState", wtsInfoConnectState, 8},
		{"WTSClientProtocolType", wtsClientProtocolType, 16},
		{"WTSSessionInfoEx", wtsSessionInfoEx, 25},
		{"WTSDisconnected (WTS_CONNECTSTATE_CLASS)", wtsDisconnected, 4},
		// Remote desktop's legacy read, kept on purpose (see its comment).
		{"IsSessionDisconnected's class (WTSSessionId)", isSessionDisconnectedInfoClass, 4},
	} {
		if c.got != c.want {
			t.Errorf("%s = %d, want %d", c.name, c.got, c.want)
		}
	}
}

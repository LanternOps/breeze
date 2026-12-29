package sessionbroker

// WTS_INFO_CLASS values (wtsapi32.h): the info class passed to
// WTSQuerySessionInformationW. Pinned by wts_info_class_test.go. No build tag,
// so the pin runs on every OS.
const (
	wtsInfoSessionID      = 4  // WTSSessionId
	wtsUserName           = 5  // WTSUserName
	wtsDomainName         = 7  // WTSDomainName
	wtsInfoConnectState   = 8  // WTSConnectState
	wtsClientProtocolType = 16 // WTSClientProtocolType
	wtsSessionInfoEx      = 25 // WTSSessionInfoEx
)

// wtsDisconnected is WTS_CONNECTSTATE_CLASS WTSDisconnected.
const wtsDisconnected = 4

// isSessionDisconnectedInfoClass is the class IsSessionDisconnected has
// always passed: WTSSessionId (4), not WTSConnectState (8). So it compares the
// session id with WTSDisconnected: session 4 always reads as disconnected, and
// other disconnected sessions read as connected. It is kept for remote desktop
// session selection, its only user: reading the real connect state there
// changes which session remote desktop picks (it would stop picking
// disconnected sessions it picks today), which needs its own change and lab
// check. SessionLockState reads wtsInfoConnectState.
const isSessionDisconnectedInfoClass = wtsInfoSessionID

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

package sessionbroker

import (
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// maxSessionIdleMinutes caps reported idle at one week, mirroring the
// collectors/sessions.go device-session cap.
const maxSessionIdleMinutes = 10080

// BuildSessionInfoItems converts detector output to the list_sessions wire
// shape. It drops the services pseudo-session, sessions with no logged-in user
// (pre-allocated RDP sessions on an RD Session Host), and sessions whose ID
// doesn't parse. helperByWinSession marks sessions with a connected helper
// (keyed by the DetectedSession.Session string); nil means "unknown/none".
//
// The one user-less session it keeps is the physical console at the sign-in
// screen, marked SignInScreen, so a technician can connect to a host nobody
// has signed in to since a reboot (#13072). consoleSessionID is the
// WTSGetActiveConsoleSessionId result (SignInConsoleSessionID); "" or "0"
// means unknown and keeps the old behavior. Type is no tell: the detector
// types every session whose WTSClientProtocolType is not RDP as "console",
// and a disconnected RDP session reverts to protocol 0 (see
// retainDisconnectedSystemHelper). A pre-allocated RDP session with no client
// attached presumably reports 0 as well. The console session id is reliable
// either way.
func BuildSessionInfoItems(detected []DetectedSession, helperByWinSession map[string]bool, consoleSessionID string) []ipc.SessionInfoItem {
	items := make([]ipc.SessionInfoItem, 0, len(detected))
	for _, ds := range detected {
		if ds.Type == "services" {
			continue
		}
		signInScreen := false
		if ds.Username == "" {
			if !isSignInConsole(ds, consoleSessionID) {
				continue
			}
			signInScreen = true
		}
		sessionNum, err := ParseWindowsSessionIDForHeartbeat(ds.Session)
		if err != nil {
			continue
		}
		item := ipc.SessionInfoItem{
			SessionID:       sessionNum,
			Username:        ds.Username,
			State:           ds.State,
			Type:            ds.Type,
			HelperConnected: helperByWinSession[ds.Session],
			SignInScreen:    signInScreen,
		}
		if ds.IdleKnown {
			m := int(ds.IdleFor / time.Minute)
			if m < 0 {
				m = 0
			}
			if m > maxSessionIdleMinutes {
				m = maxSessionIdleMinutes
			}
			item.IdleMinutes = &m
		}
		items = append(items, item)
	}
	return items
}

// isSignInConsole reports whether a session with an empty username is the
// physical console showing the sign-in screen. It mirrors the console test in
// heartbeat.activeRemoteSessionOverSignInConsole (keep the two in step): a
// username that could not
// be read is not "nobody signed in", and a disconnected console is not
// showing the sign-in screen.
func isSignInConsole(ds DetectedSession, consoleSessionID string) bool {
	if consoleSessionID == "" || consoleSessionID == "0" {
		return false
	}
	return ds.Session == consoleSessionID &&
		ds.Username == "" &&
		!ds.UsernameUnknown &&
		ds.State != "disconnected"
}

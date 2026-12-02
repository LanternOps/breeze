//go:build windows

package desktop

import (
	"log/slog"

	"golang.org/x/sys/windows"
)

// platformWallpaperRecordOwner resolves the user whose wallpaper this process
// suppresses, from what Windows reports about the process; the decision
// itself is wallpaperOwnerFor. Lookup failures are logged: they decide
// whether this process ever recovers a wallpaper.
func platformWallpaperRecordOwner() (string, bool) {
	var session uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session); err != nil {
		slog.Warn("Cannot read this process's Windows session; wallpaper crash recovery is off for it", "error", err.Error())
		return wallpaperOwnerFor(windowsSessionFacts{sessionKnown: false})
	}
	facts := windowsSessionFacts{sessionKnown: true, session: session}
	if session == 0 {
		return wallpaperOwnerFor(facts)
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(session, &token); err != nil {
		// Expected at the logon screen (no user) and for an agent run by a
		// user (no SeTcbPrivilege); the process token decides below.
		slog.Info("No session user token for wallpaper crash recovery", "session", session, "error", err.Error())
	} else {
		if user, err := token.GetTokenUser(); err == nil {
			facts.sessionUserSID = user.User.Sid.String()
		} else {
			slog.Warn("Cannot read the session user for wallpaper crash recovery", "session", session, "error", err.Error())
		}
		_ = token.Close()
	}
	if user, err := windows.GetCurrentProcessToken().GetTokenUser(); err == nil {
		facts.processSID = user.User.Sid.String()
		facts.processIsSystem = user.User.Sid.IsWellKnown(windows.WinLocalSystemSid)
	} else {
		slog.Warn("Cannot read this process's user for wallpaper crash recovery", "error", err.Error())
	}
	return wallpaperOwnerFor(facts)
}

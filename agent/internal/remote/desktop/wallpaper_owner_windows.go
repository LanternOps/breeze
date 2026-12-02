//go:build windows

package desktop

import "golang.org/x/sys/windows"

// platformWallpaperRecordOwner resolves the user whose wallpaper this process
// suppresses: the user signed in to its session (#13043).
//
// The service runs in session 0, which has no interactive window station:
// SPI_SETDESKWALLPAPER fails there, so it owns no record and recovers none.
// The desktop helper is SYSTEM in the user's session and reads the user from
// the session's logon token (it holds SeTcbPrivilege). An agent run directly
// by a user has no SeTcbPrivilege, so its own token names the user. A SYSTEM
// process in a session with no user signed in (the logon screen) owns none.
func platformWallpaperRecordOwner() (string, bool) {
	var session uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session); err != nil || session == 0 {
		return "", false
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(session, &token); err == nil {
		defer func() { _ = token.Close() }()
		if user, err := token.GetTokenUser(); err == nil {
			return user.User.Sid.String(), true
		}
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user.User.Sid.IsWellKnown(windows.WinLocalSystemSid) {
		return "", false
	}
	return user.User.Sid.String(), true
}

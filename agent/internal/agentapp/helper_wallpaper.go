package agentapp

import "github.com/breeze-rmm/agent/internal/ipc"

// helperRecoversWallpaper reports whether this helper process runs wallpaper
// crash recovery at start (#13043).
//
// On Windows the wallpaper is suppressed and restored by the SYSTEM helper in
// the user's session, and only a process there can set it: the service runs
// in session 0, which has no interactive window station. So when a reboot
// mid-session leaves the record behind, the SYSTEM helper that starts at the
// user's next sign-in is the one that restores it, for that session's user
// (desktop.GetWallpaperManager names the record for that user). The
// login-window context has no signed-in user, and the user-role helper never
// suppresses.
//
// macOS recovers in the standalone breeze-desktop-helper binary
// (cmd/breeze-desktop-helper, #10870), and Linux in the agent itself.
func helperRecoversWallpaper(goos string, role ipc.HelperRole, desktopContext string) bool {
	return goos == "windows" && role == ipc.HelperRoleSystem && desktopContext != ipc.DesktopContextLoginWindow
}

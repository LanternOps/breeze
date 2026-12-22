package agentapp

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #13043: on Windows the wallpaper is suppressed by the SYSTEM helper in the
// user's session, so that helper, not the session-0 service, must put back a
// wallpaper a reboot mid-session left black.
func TestHelperRecoversWallpaper(t *testing.T) {
	tests := []struct {
		name    string
		goos    string
		role    ipc.HelperRole
		context string
		want    bool
	}{
		{name: "windows system helper (user-helper --role system)", goos: "windows", role: ipc.HelperRoleSystem, context: "", want: true},
		{name: "windows desktop helper in the user session", goos: "windows", role: ipc.HelperRoleSystem, context: ipc.DesktopContextUserSession, want: true},
		{name: "windows login window has no user to restore for", goos: "windows", role: ipc.HelperRoleSystem, context: ipc.DesktopContextLoginWindow, want: false},
		{name: "windows user-role helper does not capture", goos: "windows", role: ipc.HelperRoleUser, context: "", want: false},
		// macOS recovers in the standalone breeze-desktop-helper binary
		// (cmd/breeze-desktop-helper, #10870); Linux in the agent itself.
		{name: "darwin unchanged", goos: "darwin", role: ipc.HelperRoleUser, context: ipc.DesktopContextUserSession, want: false},
		{name: "linux unchanged", goos: "linux", role: ipc.HelperRoleUser, context: ipc.DesktopContextUserSession, want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := helperRecoversWallpaper(tt.goos, tt.role, tt.context); got != tt.want {
				t.Fatalf("helperRecoversWallpaper(%q, %q, %q) = %v, want %v", tt.goos, tt.role, tt.context, got, tt.want)
			}
		})
	}
}

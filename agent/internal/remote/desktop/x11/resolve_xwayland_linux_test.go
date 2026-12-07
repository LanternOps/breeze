//go:build linux

package x11

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #13515: the server findXServerProcAt finds for a display is what
// newXDisplayTarget classifies, so an Xwayland process must come back from
// the /proc scan and make the display wayland.
func TestFindXServerProcAtClassifiesXwayland(t *testing.T) {
	for _, tc := range []struct {
		name    string
		cmdline string
		want    string
	}{
		{"mutter Xwayland", "/usr/bin/Xwayland :0 -rootless -noreset -auth /run/user/1000/.mutter-Xwaylandauth.Q2ZXR2 -listenfd 4", sessionTypeWayland},
		{"Xorg", "/usr/lib/xorg/Xorg :0 vt2 -auth /run/user/1000/gdm/Xauthority", sessionTypeX11},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, "100"), 0755); err != nil {
				t.Fatal(err)
			}
			cmdline := strings.Join(strings.Fields(tc.cmdline), "\x00") + "\x00"
			if err := os.WriteFile(filepath.Join(root, "100", "cmdline"), []byte(cmdline), 0644); err != nil {
				t.Fatal(err)
			}
			pid, argv, uid, ok := findXServerProcAt(root, "0")
			if !ok || pid != 100 {
				t.Fatalf("findXServerProcAt = %d, %q, %d, %v; want pid 100", pid, argv, uid, ok)
			}
			if got := newXDisplayTarget(":0", argv, uid, nil).SessionType; got != tc.want {
				t.Fatalf("SessionType = %q, want %q", got, tc.want)
			}
		})
	}
}

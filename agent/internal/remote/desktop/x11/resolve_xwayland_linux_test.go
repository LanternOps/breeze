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
			pid, argv, uid, ok := findXServerProcAt(root, "0", -1)
			if !ok || pid != 100 {
				t.Fatalf("findXServerProcAt = %d, %q, %d, %v; want pid 100", pid, argv, uid, ok)
			}
			if got := newXDisplayTarget(":0", argv, uid, uid, nil).SessionType; got != tc.want {
				t.Fatalf("SessionType = %q, want %q", got, tc.want)
			}
		})
	}
}

// Strix finding on #13519: a process merely named Xorg with ":1" in its argv
// must not stand in for the real server of :1. An argv match counts only when
// its uid owns the socket; otherwise the scan goes on to the process actually
// holding the listening socket.
func TestFindXServerProcAtSkipsArgvMatchNotOwningSocket(t *testing.T) {
	root := t.TempDir()
	write := func(name, contents string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(contents), 0644); err != nil {
			t.Fatal(err)
		}
	}
	cmd := func(s string) string { return strings.Join(strings.Fields(s), "\x00") + "\x00" }
	// pid 100: the real GDM Xorg, found only through its listening socket.
	write("100/cmdline", cmd("/usr/lib/xorg/Xorg vt2 -displayfd 3 -auth /run/user/1001/gdm/Xauthority"))
	write("100/net/unix", "Num RefCount Protocol Flags Type St Inode Path\n"+
		"0000000000000000: 00000002 00000000 00010000 0001 01 12345 /tmp/.X11-unix/X1\n")
	if err := os.MkdirAll(filepath.Join(root, "100", "fd"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("socket:[12345]", filepath.Join(root, "100", "fd", "3")); err != nil {
		t.Fatal(err)
	}
	// pid 50: a process named Xorg naming :1, holding no socket.
	write("50/cmdline", cmd("/tmp/Xorg :1 -auth /tmp/a"))

	// The fake /proc entries are all owned by the test's uid, so a socket
	// owned by another uid makes pid 50's argv match not count.
	pid, _, _, ok := findXServerProcAt(root, "1", os.Getuid()+1)
	if !ok || pid != 100 {
		t.Fatalf("findXServerProcAt = %d, %v; want the socket holder, pid 100", pid, ok)
	}
	// Socket owner unknown (-1) or matching: the argv match stands, as before.
	if pid, _, _, ok := findXServerProcAt(root, "1", -1); !ok || pid != 50 {
		t.Fatalf("findXServerProcAt(owner unknown) = %d, %v; want pid 50", pid, ok)
	}
	if pid, _, _, ok := findXServerProcAt(root, "1", os.Getuid()); !ok || pid != 50 {
		t.Fatalf("findXServerProcAt(owner matches) = %d, %v; want pid 50", pid, ok)
	}
}

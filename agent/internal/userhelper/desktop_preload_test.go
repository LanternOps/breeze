package userhelper

import (
	"reflect"
	"runtime"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

var openH264PreloadCases = []struct {
	goos string
	role ipc.HelperRole
	want bool
}{
	{"windows", ipc.HelperRoleUser, false},
	{"windows", ipc.HelperRoleSystem, true},
	{"darwin", ipc.HelperRoleUser, true},
	{"darwin", ipc.HelperRoleSystem, true},
	{"linux", ipc.HelperRoleUser, true},
	{"linux", ipc.HelperRoleSystem, true},
}

func TestHelperPreloadsOpenH264(t *testing.T) {
	for _, tc := range openH264PreloadCases {
		t.Run(tc.goos+"/"+string(tc.role), func(t *testing.T) {
			if got := helperPreloadsOpenH264(tc.goos, tc.role); got != tc.want {
				t.Fatalf("helperPreloadsOpenH264(%q, %q) = %v, want %v", tc.goos, tc.role, got, tc.want)
			}
		})
	}
}

// The test below replaces these, so pin what production starts with.
func TestOpenH264PreloadDefaults(t *testing.T) {
	if openH264PreloadGOOS != runtime.GOOS {
		t.Errorf("openH264PreloadGOOS = %q, want %q", openH264PreloadGOOS, runtime.GOOS)
	}
	same := func(a, b func() *desktop.SessionManager) bool {
		return reflect.ValueOf(a).Pointer() == reflect.ValueOf(b).Pointer()
	}
	if !same(newSessionManager, desktop.NewSessionManager) {
		t.Error("newSessionManager is not desktop.NewSessionManager")
	}
	if !same(newSessionManagerWithoutPreload, desktop.NewSessionManagerWithoutPreload) {
		t.Error("newSessionManagerWithoutPreload is not desktop.NewSessionManagerWithoutPreload")
	}
}

// The client must hand its own role to the decision. An empty role means the
// system role, so it keeps the preload.
func TestNewWithOptionsChoosesOpenH264PreloadByRole(t *testing.T) {
	cases := append(openH264PreloadCases[:len(openH264PreloadCases):len(openH264PreloadCases)], struct {
		goos string
		role ipc.HelperRole
		want bool
	}{"windows", "", true})

	for _, tc := range cases {
		t.Run(tc.goos+"/"+string(tc.role), func(t *testing.T) {
			origGOOS, origWith, origWithout := openH264PreloadGOOS, newSessionManager, newSessionManagerWithoutPreload
			t.Cleanup(func() {
				openH264PreloadGOOS, newSessionManager, newSessionManagerWithoutPreload = origGOOS, origWith, origWithout
			})
			with, without := 0, 0
			openH264PreloadGOOS = tc.goos
			newSessionManager = func() *desktop.SessionManager { with++; return origWith() }
			newSessionManagerWithoutPreload = func() *desktop.SessionManager { without++; return origWithout() }

			c := NewWithOptions("unused.sock", tc.role, "", ipc.DesktopContextUserSession)
			if c.desktopMgr == nil || c.desktopMgr.mgr == nil {
				t.Fatal("client has no desktop session manager")
			}
			if got := c.desktopMgr.mgr.CaptureConfig().DesktopContext; got != ipc.DesktopContextUserSession {
				t.Fatalf("desktop context = %q, want %q", got, ipc.DesktopContextUserSession)
			}
			wantWith, wantWithout := 1, 0
			if !tc.want {
				wantWith, wantWithout = 0, 1
			}
			if with != wantWith || without != wantWithout {
				t.Fatalf("managers built with preload = %d, without = %d; want %d and %d", with, without, wantWith, wantWithout)
			}
		})
	}
}

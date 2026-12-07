package x11

import (
	"errors"
	"strings"
	"testing"
)

// #13515: a display served by Xwayland belongs to a Wayland session. Mirroring
// it shows only X11 application windows (a black frame), so it must not be
// attachable.
func TestXDisplaySessionType(t *testing.T) {
	mutterXwayland := strings.Fields("/usr/bin/Xwayland :0 -rootless -noreset -accessx -core -auth /run/user/1000/.mutter-Xwaylandauth.Q2ZXR2 -listenfd 4 -listenfd 5 -displayfd 6")
	gdmXorg := strings.Fields("/usr/lib/xorg/Xorg vt2 -displayfd 3 -auth /run/user/1000/gdm/Xauthority -nolisten tcp")
	for _, tc := range []struct {
		name       string
		argv       []string
		logindType string
		want       string
	}{
		{"mutter Xwayland", mutterXwayland, "wayland", sessionTypeWayland},
		{"Xwayland, no logind session", mutterXwayland, "", sessionTypeWayland},
		{"bare Xwayland", []string{"Xwayland", ":1"}, "", sessionTypeWayland},
		{"gdm Xorg", gdmXorg, "x11", sessionTypeX11},
		{"Xorg, no logind session", gdmXorg, "", sessionTypeX11},
		{"startx X", []string{"/usr/bin/X", ":0", "vt1"}, "tty", sessionTypeX11},
		// A found server outranks logind.
		{"Xorg found, logind says wayland", gdmXorg, "wayland", sessionTypeX11},
		// No server found: logind's record of a Wayland session's display.
		{"no server, wayland session display", nil, "wayland", sessionTypeWayland},
		{"no server, x11 session display", nil, "x11", sessionTypeX11},
		// Nothing known: keep the x11 classification it always had.
		{"no server, no session", nil, "", sessionTypeX11},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := xDisplaySessionType(tc.argv, tc.logindType); got != tc.want {
				t.Fatalf("xDisplaySessionType(%q, %q) = %q, want %q", tc.argv, tc.logindType, got, tc.want)
			}
		})
	}
}

func TestNewXDisplayTarget(t *testing.T) {
	xwayland := []string{"/usr/bin/Xwayland", ":0", "-rootless"}
	xorg := []string{"/usr/lib/xorg/Xorg", "vt2", "-displayfd", "3"}
	for _, tc := range []struct {
		name      string
		argv      []string
		serverUID int
		session   *loginctlDisplaySession
		want      DisplayTarget
	}{
		{
			name: "Xwayland in a Wayland session", argv: xwayland, serverUID: 1000,
			session: &loginctlDisplaySession{user: "alice", uid: 1000, active: true, sessionType: "wayland"},
			want:    DisplayTarget{Display: ":0", OwnerUID: 1000, OwnerName: "alice", Active: true, SessionType: sessionTypeWayland},
		},
		{
			name: "Xwayland, no logind session", argv: xwayland, serverUID: 1000,
			want: DisplayTarget{Display: ":0", OwnerUID: 1000, SessionType: sessionTypeWayland},
		},
		{
			name:    "no server found, Wayland session's display",
			session: &loginctlDisplaySession{user: "alice", uid: 1000, active: true, sessionType: "wayland"},
			want:    DisplayTarget{Display: ":0", OwnerUID: 1000, OwnerName: "alice", Active: true, SessionType: sessionTypeWayland},
		},
		{
			name: "Xorg session", argv: xorg, serverUID: 1001,
			session: &loginctlDisplaySession{user: "bob", uid: 1001, active: true, sessionType: "x11"},
			want:    DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11},
		},
		{
			name: "server uid outranks session uid", argv: xorg, serverUID: 120,
			session: &loginctlDisplaySession{user: "bob", uid: 1001, sessionType: "x11"},
			want:    DisplayTarget{Display: ":0", OwnerUID: 120, OwnerName: "bob", SessionType: sessionTypeX11},
		},
		{
			name: "root-owned Xorg falls back to the session uid", argv: xorg, serverUID: 0,
			session: &loginctlDisplaySession{user: "bob", uid: 1001, sessionType: "x11"},
			want:    DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", SessionType: sessionTypeX11},
		},
		{
			name: "nothing known",
			want: DisplayTarget{Display: ":0", SessionType: sessionTypeX11},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := newXDisplayTarget(":0", tc.argv, tc.serverUID, tc.session); got != tc.want {
				t.Fatalf("newXDisplayTarget = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestParseLoginctlShowSession(t *testing.T) {
	for _, tc := range []struct {
		name        string
		out         string
		wantDisplay string
		wantType    string
		wantActive  bool
	}{
		{"wayland session with Xwayland display", "Display=:0\nType=wayland\nActive=yes\nState=active\n", ":0", "wayland", true},
		{"x11 session", "Type=x11\nDisplay=:1\nActive=no\n", ":1", "x11", false},
		{"tty session", "Display=\nType=tty\nActive=yes\n", "", "tty", true},
		{"empty", "", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			display, sessionType, active := parseLoginctlShowSession(tc.out)
			if display != tc.wantDisplay || sessionType != tc.wantType || active != tc.wantActive {
				t.Fatalf("parseLoginctlShowSession = %q, %q, %v; want %q, %q, %v",
					display, sessionType, active, tc.wantDisplay, tc.wantType, tc.wantActive)
			}
		})
	}
}

func TestPickX11Target(t *testing.T) {
	xwayland := strings.Fields("/usr/bin/Xwayland :0 -rootless -auth /run/user/1000/.mutter-Xwaylandauth.Q2ZXR2")
	xorg := strings.Fields("/usr/lib/xorg/Xorg vt2 -displayfd 3 -auth /run/user/1001/gdm/Xauthority")
	// xDisplay builds an X display target through the same constructor
	// ResolveDisplayTargets uses, with the server found and the Xauthority
	// already resolved.
	xDisplay := func(display string, argv []string, uid int, xauth string, active bool) DisplayTarget {
		logindType := sessionTypeX11
		if argv[0] == "/usr/bin/Xwayland" {
			logindType = sessionTypeWayland
		}
		t := newXDisplayTarget(display, argv, uid, &loginctlDisplaySession{uid: uid, active: active, sessionType: logindType})
		t.XauthPath = xauth
		return t
	}
	waylandSocket := DisplayTarget{Display: "wayland-0", OwnerUID: 1000, SessionType: sessionTypeWayland}

	for _, tc := range []struct {
		name        string
		targets     []DisplayTarget
		wantDisplay string
		wantErr     error
	}{
		{
			name: "GNOME Wayland with Xwayland running",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", true),
				waylandSocket,
			},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name: "Xwayland display only, no Wayland socket visible",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", true),
			},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name:    "Wayland socket only",
			targets: []DisplayTarget{waylandSocket},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name: "Xorg session",
			targets: []DisplayTarget{
				xDisplay(":0", xorg, 1001, "/run/user/1001/gdm/Xauthority", true),
			},
			wantDisplay: ":0",
		},
		{
			name: "Xorg beside another user's Wayland session with Xwayland",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", true),
				xDisplay(":1", xorg, 1001, "/run/user/1001/gdm/Xauthority", false),
				waylandSocket,
			},
			wantDisplay: ":1",
		},
		{
			name: "Xorg without an Xauthority",
			targets: []DisplayTarget{
				xDisplay(":0", xorg, 1001, "", true),
			},
			wantErr: ErrNoDisplay,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			targets := append([]DisplayTarget(nil), tc.targets...)
			orderDisplayTargets(targets)
			got, err := pickX11Target(targets)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("pickX11Target = %+v, %v; want %v", got, err, tc.wantErr)
				}
				return
			}
			if err != nil || got.Display != tc.wantDisplay || got.SessionType != sessionTypeX11 {
				t.Fatalf("pickX11Target = %+v, %v; want x11 display %s", got, err, tc.wantDisplay)
			}
		})
	}
}

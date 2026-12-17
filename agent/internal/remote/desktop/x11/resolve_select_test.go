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

// Session fixtures. aliceWayland and bobX11 sit at seat0 (alice in front,
// bob switched away); malloryTTY is a remote (ssh) login with no seat.
var (
	aliceWayland = logindSession{user: "alice", uid: 1000, display: ":0", sessionType: "wayland", class: "user", seat: "seat0", state: "active", active: true}
	bobX11       = logindSession{user: "bob", uid: 1001, sessionType: "x11", class: "user", seat: "seat0", state: "online"}
	malloryTTY   = logindSession{user: "mallory", uid: 1002, sessionType: "tty", class: "user", state: "active", active: true}
)

func TestNewXDisplayTarget(t *testing.T) {
	xwayland := []string{"/usr/bin/Xwayland", ":0", "-rootless"}
	xorg := []string{"/usr/lib/xorg/Xorg", "vt2", "-displayfd", "3"}
	bobAt := func(display string) logindSession {
		s := bobX11
		s.display, s.active, s.state = display, true, "active"
		return s
	}
	for _, tc := range []struct {
		name      string
		argv      []string
		serverUID int
		socketUID int
		sessions  []logindSession
		want      DisplayTarget
	}{
		{
			name: "Xwayland in a Wayland session", argv: xwayland, serverUID: 1000, socketUID: 1000,
			sessions: []logindSession{aliceWayland},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1000, OwnerName: "alice", Active: true, SessionType: sessionTypeWayland, InSession: true},
		},
		{
			name: "Xwayland, no logind session", argv: xwayland, serverUID: 1000, socketUID: 1000,
			want: DisplayTarget{Display: ":0", OwnerUID: 1000, SessionType: sessionTypeWayland},
		},
		{
			name: "no server found, Wayland session's display", socketUID: 1000,
			sessions: []logindSession{aliceWayland},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1000, OwnerName: "alice", Active: true, SessionType: sessionTypeWayland, InSession: true},
		},
		{
			name: "Xorg session recorded on the display", argv: xorg, serverUID: 1001, socketUID: 1001,
			sessions: []logindSession{bobAt(":0")},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11, InSession: true},
		},
		{
			name: "root-owned Xorg takes the recorded session's uid", argv: xorg, serverUID: 0, socketUID: 0,
			sessions: []logindSession{bobAt(":0")},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11, InSession: true},
		},
		{
			name: "rootless Xorg owned through its user's seat session", argv: xorg, serverUID: 1001, socketUID: 1001,
			sessions: []logindSession{bobX11},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", SessionType: sessionTypeX11, InSession: true},
		},
		{
			name: "stray Xorg, no session at all", argv: xorg, serverUID: 1002, socketUID: 1002,
			sessions: []logindSession{aliceWayland},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1002, SessionType: sessionTypeX11},
		},
		{
			name: "nothing known", socketUID: -1,
			want: DisplayTarget{Display: ":0", SessionType: sessionTypeX11},
		},
		{
			// A process named Xorg with ":0" in its argv is not the server when
			// it does not own the socket: bob's display stays bob's.
			name: "argv match by another user is ignored", argv: []string{"/tmp/Xorg", ":0", "-auth", "/tmp/a"}, serverUID: 1002, socketUID: 1001,
			sessions: []logindSession{bobAt(":0")},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11, InSession: true},
		},
		{
			name: "spoofed Xwayland argv does not reclassify an Xorg display", argv: xwayland, serverUID: 1002, socketUID: 1001,
			sessions: []logindSession{bobAt(":0")},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11, InSession: true},
		},
		{
			// Without the record, only a found server that owns the socket
			// ties a display to a seat session.
			name: "ignored argv match leaves a seat user's display without a server", argv: []string{"/tmp/Xorg", ":0"}, serverUID: 1002, socketUID: 1001,
			sessions: []logindSession{bobX11},
			want:     DisplayTarget{Display: ":0", SessionType: sessionTypeX11},
		},
		{
			// The session type comes from the session that owns the display,
			// not from another record of the same display.
			name: "session type from the owning session", socketUID: 1001,
			sessions: []logindSession{
				{user: "mallory", uid: 1002, display: ":0", sessionType: "wayland", class: "user", state: "online"},
				bobAt(":0"),
			},
			want: DisplayTarget{Display: ":0", OwnerUID: 1001, OwnerName: "bob", Active: true, SessionType: sessionTypeX11, InSession: true},
		},
		{
			name: "spoofed Xorg argv does not unmask a Wayland session's Xwayland display", argv: xorg, serverUID: 1002, socketUID: 1000,
			sessions: []logindSession{aliceWayland},
			want:     DisplayTarget{Display: ":0", OwnerUID: 1000, OwnerName: "alice", Active: true, SessionType: sessionTypeWayland, InSession: true},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := newXDisplayTarget(":0", tc.argv, tc.serverUID, tc.socketUID, tc.sessions); got != tc.want {
				t.Fatalf("newXDisplayTarget = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// The Strix finding on #13519: an X display is a capture target only when it
// belongs to a real logind session. One that a local account started on its
// own is not, whatever its server is named.
func TestXDisplayInSession(t *testing.T) {
	xorgLiteral := func(display string) []string {
		return []string{"/usr/lib/xorg/Xorg", display, "-auth", "/tmp/serverauth"}
	}
	gdmXorg := []string{"/usr/lib/xorg/Xorg", "vt2", "-displayfd", "3", "-auth", "/run/user/1001/gdm/Xauthority"}
	with := func(s logindSession, edit func(*logindSession)) logindSession { edit(&s); return s }
	for _, tc := range []struct {
		name      string
		display   string
		argv      []string
		serverUID int
		socketUID int
		sessions  []logindSession
		want      bool
	}{
		// Kept: every case main attached to through a real session.
		{"display manager root Xorg, display recorded (LightDM, SDDM)", ":0", xorgLiteral(":0"), 0, 0,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":0" })}, true},
		{"GDM rootless Xorg, user's x11 seat session, no display recorded", ":1", gdmXorg, 1001, 1001,
			[]logindSession{bobX11}, true},
		{"GDM login screen on Xorg (greeter session)", ":0", gdmXorg, 120, 120,
			[]logindSession{{user: "gdm", uid: 120, sessionType: "x11", class: "greeter", seat: "seat0", state: "active", active: true}}, true},
		{"LightDM login screen on root Xorg", ":0", xorgLiteral(":0"), 0, 0,
			[]logindSession{{user: "lightdm", uid: 110, display: ":0", sessionType: "x11", class: "greeter", seat: "seat0", state: "online"}}, true},
		{"startx from the active console tty login", ":0", xorgLiteral(":0"), 1001, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.sessionType, s.active, s.state = "tty", true, "active" })}, true},
		{"xrdp Xorg, display recorded, no seat", ":10", xorgLiteral(":10"), 1001, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":10"; s.seat = "" })}, true},
		{"server not found (Xvnc), display recorded, user's socket", ":5", nil, 0, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5"; s.seat = "" })}, true},

		// Refused: no owning session.
		{"stray Xorg, no logind session", ":5", xorgLiteral(":5"), 1002, 1002,
			[]logindSession{aliceWayland}, false},
		{"stray Xorg from an ssh login", ":5", xorgLiteral(":5"), 1002, 1002,
			[]logindSession{aliceWayland, malloryTTY}, false},
		{"stray Xorg by a user whose seat session is Wayland", ":5", xorgLiteral(":5"), 1000, 1000,
			[]logindSession{aliceWayland}, false},
		{"root Xorg, no session records it", ":5", xorgLiteral(":5"), 0, 0,
			[]logindSession{aliceWayland}, false},
		{"server uid differs from the recorded session's", ":5", xorgLiteral(":5"), 1002, 1002,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5" })}, false},
		{"server not found, display recorded, socket owned by someone else", ":5", nil, 0, 1002,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5" })}, false},
		{"recorded session's server, socket owned by someone else", ":5", xorgLiteral(":5"), 1001, 1002,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5" })}, false},
		{"socket owner unknown", ":1", gdmXorg, 1001, -1,
			[]logindSession{bobX11}, false},
		{"recorded session is closing", ":5", xorgLiteral(":5"), 1001, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5"; s.state = "closing" })}, false},
		{"seat session is closing", ":1", gdmXorg, 1001, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.state = "closing" })}, false},
		{"recorded session is not a user or greeter session", ":5", xorgLiteral(":5"), 1001, 1001,
			[]logindSession{with(bobX11, func(s *logindSession) { s.display = ":5"; s.class = "background" })}, false},
		{"tty session without a seat does not own the server", ":5", xorgLiteral(":5"), 1002, 1002,
			[]logindSession{malloryTTY}, false},
		{"console tty session switched away from does not own the server", ":5", xorgLiteral(":5"), 1002, 1002,
			[]logindSession{aliceWayland, with(malloryTTY, func(s *logindSession) { s.seat, s.active, s.state = "seat0", false, "online" })}, false},
		{"user's server on a root-owned socket with no session record", ":1", gdmXorg, 1001, 0,
			[]logindSession{bobX11}, false},
		{"argv match by a console user on another user's root socket", ":0", xorgLiteral(":0"), 1002, 0,
			[]logindSession{with(malloryTTY, func(s *logindSession) { s.seat = "seat0" })}, false},
		{"process named Xorg owning nothing, socket a stray user's", ":5", xorgLiteral(":5"), 1001, 1002,
			[]logindSession{bobX11}, false},
		// A seat session owns only the Xorg it runs, not every socket its user
		// created (an Xvfb or nested server has no found server process).
		{"seat user's socket with no X server found", ":99", nil, 0, 1001,
			[]logindSession{bobX11}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := newXDisplayTarget(tc.display, tc.argv, tc.serverUID, tc.socketUID, tc.sessions)
			if got.InSession != tc.want {
				t.Fatalf("InSession = %v, want %v (target %+v)", got.InSession, tc.want, got)
			}
		})
	}
}

func TestParseLoginctlShowSession(t *testing.T) {
	for _, tc := range []struct {
		name string
		out  string
		want logindSession
	}{
		{"wayland session with Xwayland display", "Display=:0\nType=wayland\nActive=yes\nState=active\nClass=user\nSeat=seat0\n",
			logindSession{display: ":0", sessionType: "wayland", active: true, state: "active", class: "user", seat: "seat0"}},
		{"x11 session", "Type=x11\nDisplay=:1\nActive=no\nClass=user\n",
			logindSession{display: ":1", sessionType: "x11", class: "user"}},
		{"greeter", "Display=\nType=x11\nActive=yes\nClass=greeter\nSeat=seat0\nState=active\n",
			logindSession{sessionType: "x11", active: true, class: "greeter", seat: "seat0", state: "active"}},
		{"tty session", "Display=\nType=tty\nActive=yes\n", logindSession{sessionType: "tty", active: true}},
		{"empty", "", logindSession{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseLoginctlShowSession(tc.out); got != tc.want {
				t.Fatalf("parseLoginctlShowSession = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestPickX11Target(t *testing.T) {
	xwayland := strings.Fields("/usr/bin/Xwayland :0 -rootless -auth /run/user/1000/.mutter-Xwaylandauth.Q2ZXR2")
	gdmXorg := strings.Fields("/usr/lib/xorg/Xorg vt2 -displayfd 3 -auth /run/user/1001/gdm/Xauthority")
	strayXorg := strings.Fields("/usr/lib/xorg/Xorg :5 -auth /tmp/serverauth")
	// xDisplay builds an X display target through the same constructor
	// ResolveDisplayTargets uses, with the server found, its socket owned by
	// the server's uid and the Xauthority already resolved.
	xDisplay := func(display string, argv []string, uid int, xauth string, sessions ...logindSession) DisplayTarget {
		t := newXDisplayTarget(display, argv, uid, uid, sessions)
		t.XauthPath = xauth
		return t
	}
	bobFront := bobX11
	bobFront.active, bobFront.state = true, "active"
	aliceBack := aliceWayland
	aliceBack.active, aliceBack.state = false, "online"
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
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", aliceWayland),
				waylandSocket,
			},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name: "Xwayland display only, no Wayland socket visible",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", aliceWayland),
			},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name:    "Wayland socket only",
			targets: []DisplayTarget{waylandSocket},
			wantErr: ErrWaylandUnsupported,
		},
		{
			// The Strix finding: the stray server must not stand in for the
			// refused Xwayland display.
			name: "Wayland session and a stray X server with no logind session",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", aliceWayland),
				xDisplay(":5", strayXorg, 1002, "/tmp/serverauth", aliceWayland, malloryTTY),
				waylandSocket,
			},
			wantErr: ErrWaylandUnsupported,
		},
		{
			name: "stray X server alone",
			targets: []DisplayTarget{
				xDisplay(":5", strayXorg, 1002, "/tmp/serverauth", malloryTTY),
			},
			wantErr: ErrNoDisplay,
		},
		{
			name: "Xorg session",
			targets: []DisplayTarget{
				xDisplay(":0", gdmXorg, 1001, "/run/user/1001/gdm/Xauthority", bobFront),
			},
			wantDisplay: ":0",
		},
		{
			name: "Xorg session ranks above a stray X server",
			targets: []DisplayTarget{
				xDisplay(":5", strayXorg, 1002, "/tmp/serverauth", bobFront, malloryTTY),
				xDisplay(":0", gdmXorg, 1001, "/run/user/1001/gdm/Xauthority", bobFront, malloryTTY),
			},
			wantDisplay: ":0",
		},
		{
			name: "Xorg in the background beside another user's Wayland session with Xwayland",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", aliceWayland, bobX11),
				xDisplay(":1", gdmXorg, 1001, "/run/user/1001/gdm/Xauthority", aliceWayland, bobX11),
				waylandSocket,
			},
			wantDisplay: ":1",
		},
		{
			name: "Xorg in front, another user's Wayland session in the background",
			targets: []DisplayTarget{
				xDisplay(":0", xwayland, 1000, "/run/user/1000/.mutter-Xwaylandauth.Q2ZXR2", aliceBack, bobFront),
				xDisplay(":1", gdmXorg, 1001, "/run/user/1001/gdm/Xauthority", aliceBack, bobFront),
			},
			wantDisplay: ":1",
		},
		{
			name: "Xorg without an Xauthority",
			targets: []DisplayTarget{
				xDisplay(":0", gdmXorg, 1001, "", bobFront),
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

// The connection itself is bound too: the agent talks to an X socket only
// when the process listening on it is root or the display's owner.
func TestXServerPeerAllowed(t *testing.T) {
	for _, tc := range []struct {
		name     string
		peerUID  int
		ownerUID int
		want     bool
	}{
		{"root server", 0, 1001, true},
		{"owner's server", 1001, 1001, true},
		{"someone else's server", 1002, 1001, false},
		{"owner unknown, user server", 1002, 0, false},
		{"owner unknown, root server", 0, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := xServerPeerAllowed(tc.peerUID, tc.ownerUID); got != tc.want {
				t.Fatalf("xServerPeerAllowed(%d, %d) = %v, want %v", tc.peerUID, tc.ownerUID, got, tc.want)
			}
		})
	}
}

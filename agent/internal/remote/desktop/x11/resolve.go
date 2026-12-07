package x11

import (
	"errors"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

var (
	// ErrNoDisplay is returned when no attachable X11 display session exists.
	ErrNoDisplay = errors.New("no attachable X11 display session")
	// ErrWaylandUnsupported is returned when no attachable X11 display exists
	// and a Wayland session, or an Xwayland display belonging to one, is
	// present.
	ErrWaylandUnsupported = errors.New("wayland session present but X11 capture unsupported")
	// ErrConnectFailed is returned when a resolved display cannot be reached at
	// the socket level (the X unix socket refuses or fails the dial).
	ErrConnectFailed = errors.New("x11 connect failed")
	// ErrAuthFailed is returned when the socket is reached but the X server
	// rejects the connection handshake/authentication (e.g. a stale cookie).
	ErrAuthFailed = errors.New("x11 authentication failed")
)

// DisplayTarget describes a resolved X (or Wayland) session the agent may mirror.
type DisplayTarget struct {
	Display     string
	XauthPath   string
	OwnerUID    int
	OwnerName   string
	SessionType string // sessionTypeX11 | sessionTypeWayland
	Active      bool
}

const (
	sessionTypeX11     = "x11"
	sessionTypeWayland = "wayland"
)

// xDisplaySessionType classifies an X display. A display served by Xwayland
// belongs to a Wayland session: mirroring it shows only the X11 application
// windows over a black root, so it counts as Wayland and is never attached
// (#13515).
//
// serverArgv is the argv of the X server process listening on the display,
// nil when none was found. A found server decides: Xwayland is wayland, any
// other server (Xorg, X) is x11. With no server found, logindType decides: it
// is the Type of the logind session whose Display is this display ("" when
// none), and logind records a Wayland session's Xwayland display as its
// Display. Anything else is x11.
func xDisplaySessionType(serverArgv []string, logindType string) string {
	if len(serverArgv) > 0 {
		if filepath.Base(serverArgv[0]) == "Xwayland" {
			return sessionTypeWayland
		}
		return sessionTypeX11
	}
	if logindType == sessionTypeWayland {
		return sessionTypeWayland
	}
	return sessionTypeX11
}

// loginctlDisplaySession is what logind reports for the session whose
// Display is a given X display.
type loginctlDisplaySession struct {
	user        string
	uid         int
	active      bool
	sessionType string // logind Type: "x11", "wayland", "tty", ...
}

// newXDisplayTarget builds the target for X display `display` from the X
// server found listening on it (serverArgv nil and serverUID 0 when none was
// found) and the logind session whose Display it is (nil when none). The
// server's uid owns the display; the session's uid is used only when no
// server uid is known. Xauthority and username lookups are left to the
// caller.
func newXDisplayTarget(display string, serverArgv []string, serverUID int, session *loginctlDisplaySession) DisplayTarget {
	t := DisplayTarget{Display: display, OwnerUID: serverUID}
	logindType := ""
	if session != nil {
		logindType = session.sessionType
		t.OwnerName = session.user
		t.Active = session.active
		if t.OwnerUID == 0 {
			t.OwnerUID = session.uid
		}
	}
	t.SessionType = xDisplaySessionType(serverArgv, logindType)
	return t
}

// parseLoginctlShowSession parses `loginctl show-session <id> -p Display -p
// Type -p Active ...` output: the session's Display ("" when it has none),
// its logind Type ("x11", "wayland", "tty", ...) and whether it is active.
func parseLoginctlShowSession(out string) (display, sessionType string, active bool) {
	for line := range strings.SplitSeq(out, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch k {
		case "Display":
			display = v
		case "Type":
			sessionType = v
		case "Active":
			active = v == "yes"
		}
	}
	return display, sessionType, active
}

// orderDisplayTargets ranks targets in place: active x11 first, then any
// x11, then everything else. The sort is stable.
func orderDisplayTargets(targets []DisplayTarget) {
	sort.SliceStable(targets, func(i, j int) bool {
		return rank(targets[i]) < rank(targets[j])
	})
}

func rank(t DisplayTarget) int {
	switch {
	case t.SessionType == sessionTypeX11 && t.Active:
		return 0
	case t.SessionType == sessionTypeX11:
		return 1
	default:
		return 2
	}
}

// pickX11Target returns the first attachable X11 target (an x11 display with
// an Xauthority) from ordered targets. With none, it reports
// ErrWaylandUnsupported when a Wayland target was seen, else ErrNoDisplay.
func pickX11Target(targets []DisplayTarget) (DisplayTarget, error) {
	sawWayland := false
	for _, t := range targets {
		if t.SessionType == sessionTypeX11 && t.XauthPath != "" {
			return t, nil
		}
		if t.SessionType == sessionTypeWayland {
			sawWayland = true
		}
	}
	if sawWayland {
		return DisplayTarget{}, ErrWaylandUnsupported
	}
	return DisplayTarget{}, ErrNoDisplay
}

type loginctlSession struct {
	id   string
	uid  int
	user string
}

// parseXSocketInodes reads listening X socket inodes from /proc/<pid>/net/unix.
func parseXSocketInodes(out, displayNum string) map[string]struct{} {
	inodes := map[string]struct{}{}
	want := "/tmp/.X11-unix/X" + displayNum
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 8 || (fields[7] != want && fields[7] != "@"+want) {
			continue
		}
		flags, err := strconv.ParseUint(fields[3], 16, 32)
		if err != nil || flags&0x10000 == 0 || fields[4] != "0001" {
			continue
		}
		if inode, err := strconv.ParseUint(fields[6], 10, 64); err == nil && inode > 0 {
			inodes[fields[6]] = struct{}{}
		}
	}
	return inodes
}

func hasXSocket(links []string, inodes map[string]struct{}) bool {
	for _, link := range links {
		inode, ok := strings.CutPrefix(link, "socket:[")
		if !ok {
			continue
		}
		inode, ok = strings.CutSuffix(inode, "]")
		if _, found := inodes[inode]; ok && found {
			return true
		}
	}
	return false
}

// parseAuthArg returns the value of the "-auth <path>" argument in an X server
// argv, or "" if absent.
func parseAuthArg(argv []string) string {
	for i := 0; i < len(argv)-1; i++ {
		if argv[i] == "-auth" {
			return argv[i+1]
		}
	}
	return ""
}

// parseLoginctlSessions parses `loginctl list-sessions --no-legend` output. The
// column layout is: SESSION UID USER [SEAT] [TTY]. We only need session id, uid,
// and user; extra columns are ignored.
func parseLoginctlSessions(out string) []loginctlSession {
	var sessions []loginctlSession
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		uid, err := strconv.Atoi(fields[1])
		if err != nil {
			continue
		}
		sessions = append(sessions, loginctlSession{id: fields[0], uid: uid, user: fields[2]})
	}
	return sessions
}

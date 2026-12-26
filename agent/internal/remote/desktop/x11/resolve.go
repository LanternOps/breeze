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
	// InSession is set when a real logind session owns the display (see
	// newXDisplayTarget). Only such a display is ever captured.
	InSession bool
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

// logindSession is one logind session as `loginctl show-session` reports it.
type logindSession struct {
	user        string
	uid         int
	display     string // X display ("" when none)
	sessionType string // logind Type: "x11", "wayland", "tty", ...
	class       string // logind Class: "user", "greeter", "background", ...
	seat        string // "" for a remote session
	state       string // "online", "active", "closing"
	active      bool
}

// live reports whether the session can own a desktop: a user or login-screen
// (greeter) session that is not closing.
func (s logindSession) live() bool {
	return (strings.HasPrefix(s.class, "user") || s.class == "greeter") && s.state != "closing"
}

// serverOwnsSocket reports whether the X server process found for a display
// (by name and argv, see findXServerProc) can be the one serving its socket:
// it runs as the uid that owns the socket file. The socket file's owner is
// the identity that counts, since no one but its creator (or root) can own a
// file in the sticky /tmp/.X11-unix. A found process that fails this test
// says nothing about the display: its argv, uid and -auth path are ignored.
func serverOwnsSocket(serverFound bool, serverUID, socketUID int) bool {
	return serverFound && socketUID >= 0 && serverUID == socketUID
}

// newXDisplayTarget builds the target for X display `display` from the X
// server process found for it (serverArgv nil and serverUID 0 when none was
// found), the owner of the display's socket file (-1 when unknown) and every
// logind session. Xauthority and username lookups are left to the caller.
//
// The display is InSession, and so may be captured, only when a real logind
// session owns it (Strix finding on #13519). Ownership is decided by the
// socket file's owner, never by a process name or argv:
//   - a live session records the display as its Display (what display
//     managers and xrdp register) and the socket is root's or that session
//     user's; or
//   - an X server process serving the socket was found, and the socket's
//     (non-root) owner has a live local seat session of Type x11 (GDM starts
//     Xorg as the user without recording a Display, its login screen
//     included), or the active tty session on a seat (startx from a console
//     login).
//
// An X server a local account started on its own, including one belonging
// to a user whose seat session is Wayland, is not in a session whatever its
// name. The server's uid owns the display; the owning session's uid is used
// when the server is root's or unknown.
func newXDisplayTarget(display string, serverArgv []string, serverUID, socketUID int, sessions []logindSession) DisplayTarget {
	if !serverOwnsSocket(len(serverArgv) > 0, serverUID, socketUID) {
		serverArgv, serverUID = nil, 0
	}
	t := DisplayTarget{Display: display, OwnerUID: serverUID}
	// recordedType is the Type of the first live session recording this
	// display; the owning session's Type replaces it below.
	recordedType := ""
	var owner *logindSession
	prefer := func(s *logindSession) {
		if owner == nil || (s.active && !owner.active) {
			owner = s
		}
	}
	for i := range sessions {
		s := &sessions[i]
		if s.display != display || !s.live() {
			continue
		}
		if recordedType == "" {
			recordedType = s.sessionType
		}
		if socketUID == 0 || (socketUID > 0 && s.uid == socketUID) {
			prefer(s)
		}
	}
	logindType := recordedType
	if owner != nil {
		logindType = owner.sessionType
	}
	// The seat-session rule covers only the Xorg/X server its user runs
	// (found, and serving the socket); not any other socket that user made.
	if owner == nil && socketUID > 0 && len(serverArgv) > 0 {
		for i := range sessions {
			s := &sessions[i]
			if s.uid != socketUID || s.seat == "" || !s.live() {
				continue
			}
			if s.sessionType == sessionTypeX11 || (s.sessionType == "tty" && s.active) {
				prefer(s)
			}
		}
	}
	if owner != nil {
		t.OwnerName = owner.user
		t.Active = owner.active
		if t.OwnerUID == 0 {
			t.OwnerUID = owner.uid
		}
		t.InSession = true
	}
	t.SessionType = xDisplaySessionType(serverArgv, logindType)
	return t
}

// xServerPeerAllowed reports whether the agent may talk to the X server
// listening on a display's socket: the listener (SO_PEERCRED uid) must be
// root or the display's owner. This binds the connection itself to the
// target ResolveDisplayTargets chose, so the session user's cookie is never
// offered to, and input never sent to, a server someone else put there.
func xServerPeerAllowed(peerUID, ownerUID int) bool {
	return peerUID == 0 || (ownerUID > 0 && peerUID == ownerUID)
}

// parseLoginctlShowSession parses `loginctl show-session <id> -p Display -p
// Type -p Class -p Seat -p State -p Active` output. user and uid are left to
// the caller.
func parseLoginctlShowSession(out string) logindSession {
	var s logindSession
	for line := range strings.SplitSeq(out, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch k {
		case "Display":
			s.display = v
		case "Type":
			s.sessionType = v
		case "Class":
			s.class = v
		case "Seat":
			s.seat = v
		case "State":
			s.state = v
		case "Active":
			s.active = v == "yes"
		}
	}
	return s
}

// orderDisplayTargets ranks targets in place: active x11 displays in a
// session first, then any x11 display in a session, then everything else.
// The sort is stable.
func orderDisplayTargets(targets []DisplayTarget) {
	sort.SliceStable(targets, func(i, j int) bool {
		return rank(targets[i]) < rank(targets[j])
	})
}

func rank(t DisplayTarget) int {
	switch {
	case t.SessionType == sessionTypeX11 && t.InSession && t.Active:
		return 0
	case t.SessionType == sessionTypeX11 && t.InSession:
		return 1
	default:
		return 2
	}
}

// pickX11Target returns the first attachable X11 target (an x11 display that
// a logind session owns and that has an Xauthority) from ordered targets.
// With none, it reports ErrWaylandUnsupported when a Wayland target was seen,
// else ErrNoDisplay: an X display outside any session never stands in for a
// Wayland session.
func pickX11Target(targets []DisplayTarget) (DisplayTarget, error) {
	sawWayland := false
	for _, t := range targets {
		if t.SessionType == sessionTypeX11 && t.InSession && t.XauthPath != "" {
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

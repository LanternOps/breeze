//go:build linux

package x11

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

// ResolveDisplayTargets enumerates X sockets under /tmp/.X11-unix and Wayland
// sockets under /run/user/<uid>, resolving each X display to its owner and
// Xauthority. A display served by Xwayland is reported as wayland (see
// xDisplaySessionType), and only a display a logind session owns is marked
// InSession (see newXDisplayTarget). Results are ranked: active x11 in a
// session first, then any x11 in a session, then everything else.
func ResolveDisplayTargets() ([]DisplayTarget, error) {
	sessions := loginctlDetails() // best-effort
	var targets []DisplayTarget

	// X11 displays from /tmp/.X11-unix/X<N>
	if entries, err := os.ReadDir("/tmp/.X11-unix"); err == nil {
		for _, e := range entries {
			name := e.Name() // "X10"
			if !strings.HasPrefix(name, "X") {
				continue
			}
			num := strings.TrimPrefix(name, "X")
			if _, err := strconv.Atoi(num); err != nil {
				continue
			}
			display := ":" + num
			// The socket file's owner, -1 when unknown. Only its creator or
			// root can own a file in the sticky /tmp/.X11-unix.
			socketUID := -1
			if fi, err := os.Lstat(filepath.Join("/tmp/.X11-unix", name)); err == nil && fi.Mode()&fs.ModeSocket != 0 {
				if st, ok := fi.Sys().(*syscall.Stat_t); ok {
					socketUID = int(st.Uid)
				}
			}
			// Not found: serverArgv nil, serverUID 0.
			pid, serverArgv, serverUID, found := findXServerProc(num, socketUID)
			t := newXDisplayTarget(display, serverArgv, serverUID, socketUID, sessions)
			// The server's -auth argument and environment are read only from a
			// process that can be the one serving the socket.
			if serverOwnsSocket(found, serverUID, socketUID) {
				t.XauthPath = resolveXauthPath(parseAuthArg(serverArgv), serverUID, pid)
			}
			if t.OwnerName == "" && t.OwnerUID > 0 {
				if u := lookupUsername(t.OwnerUID); u != "" {
					t.OwnerName = u
				}
			}
			if t.XauthPath == "" {
				t.XauthPath = defaultXauthGuess(t.OwnerUID, t.OwnerName)
			}
			targets = append(targets, t)
		}
	}

	// Wayland sockets. Like the Xwayland displays classified above, they are
	// reported but never attachable.
	if userDirs, err := os.ReadDir("/run/user"); err == nil {
		for _, ud := range userDirs {
			uid, err := strconv.Atoi(ud.Name())
			if err != nil {
				continue
			}
			matches, _ := filepath.Glob(filepath.Join("/run/user", ud.Name(), "wayland-*"))
			// Exclude .lock files.
			for _, m := range matches {
				if strings.HasSuffix(m, ".lock") {
					continue
				}
				targets = append(targets, DisplayTarget{
					Display:     filepath.Base(m),
					OwnerUID:    uid,
					OwnerName:   lookupUsername(uid),
					SessionType: sessionTypeWayland,
				})
				break
			}
		}
	}

	if len(targets) == 0 {
		return nil, ErrNoDisplay
	}
	orderDisplayTargets(targets)
	return targets, nil
}

// SelectX11Target returns the best attachable X11 target.
func SelectX11Target() (DisplayTarget, error) {
	targets, err := ResolveDisplayTargets()
	if err != nil {
		return DisplayTarget{}, err
	}
	return pickX11Target(targets)
}

// findXServerProc scans /proc for the Xorg/X/Xwayland process owning display :N,
// returning its pid, argv, and uid. Xwayland must stay in the match set:
// xDisplaySessionType reads the returned argv to refuse an Xwayland display.
// socketUID is the owner of the display's socket file (-1 when unknown): a
// process that names the display in its argv is taken at its word only when
// it runs as that owner; otherwise it must be found holding the socket like
// any other candidate, so a process that merely names the display cannot
// hide the real server.
func findXServerProc(displayNum string, socketUID int) (pid int, argv []string, uid int, ok bool) {
	return findXServerProcAt("/proc", displayNum, socketUID)
}

func findXServerProcAt(procRoot, displayNum string, socketUID int) (pid int, argv []string, uid int, ok bool) {
	procs, err := os.ReadDir(procRoot)
	if err != nil {
		return 0, nil, 0, false
	}
	want := ":" + displayNum
	type xServerProc struct {
		pid  int
		argv []string
		uid  int
	}
	var candidates []xServerProc
	for _, p := range procs {
		pidN, err := strconv.Atoi(p.Name())
		if err != nil {
			continue
		}
		cmdline, err := os.ReadFile(filepath.Join(procRoot, p.Name(), "cmdline"))
		if err != nil {
			continue
		}
		args := splitCmdline(cmdline)
		if len(args) == 0 {
			continue
		}
		base := filepath.Base(args[0])
		if base != "Xorg" && base != "X" && base != "Xwayland" {
			continue
		}
		hasDisplay := false
		for _, a := range args {
			if a == want {
				hasDisplay = true
				break
			}
		}
		var st struct{ uid int }
		if fi, err := os.Stat(filepath.Join(procRoot, p.Name())); err == nil {
			st.uid = statUID(fi)
		}
		if hasDisplay && (socketUID < 0 || st.uid == socketUID) {
			return pidN, args, st.uid, true
		}
		candidates = append(candidates, xServerProc{pidN, args, st.uid})
	}

	// GDM uses -displayfd instead of a literal :N argument, so match the X
	// server by the socket it listens on. Unix sockets are per network
	// namespace: read each candidate's own /proc/<pid>/net/unix.
	var lastErr error
	skipped := 0
	for _, c := range candidates {
		unix, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(c.pid), "net", "unix"))
		if err != nil {
			lastErr = err
			skipped++
			continue
		}
		inodes := parseXSocketInodes(string(unix), displayNum)
		if len(inodes) == 0 {
			continue
		}
		fdRoot := filepath.Join(procRoot, strconv.Itoa(c.pid), "fd")
		fds, err := os.ReadDir(fdRoot)
		if err != nil {
			lastErr = err
			skipped++
			continue
		}
		var links []string
		var fdErr error
		for _, fd := range fds {
			if link, err := os.Readlink(filepath.Join(fdRoot, fd.Name())); err == nil {
				links = append(links, link)
			} else if !errors.Is(err, fs.ErrNotExist) {
				// A descriptor closing between ReadDir and Readlink is normal
				// (ENOENT); any other failure may hide the matching socket.
				fdErr = err
			}
		}
		if hasXSocket(links, inodes) {
			return c.pid, c.argv, c.uid, true
		}
		if fdErr != nil {
			lastErr = fdErr
			skipped++
		}
	}
	if skipped > 0 {
		logging.L("desktop.x11").Debug("no X server matched the display socket; some candidates could not be read",
			"display", want, "unreadable", skipped, "candidates", len(candidates), "error", lastErr.Error())
	}
	return 0, nil, 0, false
}

func splitCmdline(b []byte) []string {
	parts := strings.Split(string(b), "\x00")
	out := parts[:0]
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// resolveXauthPath applies the resolution order: X server -auth arg → session
// leader environ XAUTHORITY → ~owner/.Xauthority → /run/user/<uid>/gdm/Xauthority.
func resolveXauthPath(authArg string, uid, pid int) string {
	if authArg != "" && filepath.IsAbs(authArg) {
		if _, err := os.Stat(authArg); err == nil {
			return authArg
		}
	}
	if pid > 0 {
		if x := environXAuthority(pid); x != "" {
			if _, err := os.Stat(x); err == nil {
				return x
			}
		}
	}
	return defaultXauthGuess(uid, "")
}

func environXAuthority(pid int) string {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "environ"))
	if err != nil {
		return ""
	}
	for _, kv := range strings.Split(string(b), "\x00") {
		if strings.HasPrefix(kv, "XAUTHORITY=") {
			return strings.TrimPrefix(kv, "XAUTHORITY=")
		}
	}
	return ""
}

func defaultXauthGuess(uid int, name string) string {
	candidates := []string{}
	if uid > 0 {
		candidates = append(candidates,
			filepath.Join("/run/user", strconv.Itoa(uid), "gdm", "Xauthority"),
		)
	}
	if name != "" {
		candidates = append(candidates, filepath.Join("/home", name, ".Xauthority"))
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return ""
}

// loginctlDetails returns every logind session with the properties
// newXDisplayTarget needs to decide which X displays a session owns.
// Best-effort: a session whose properties cannot be read is left out, so it
// owns no display.
func loginctlDetails() []logindSession {
	out, err := procspawn.Command("loginctl", "list-sessions", "--no-legend", "--no-pager").Output()
	if err != nil {
		return nil
	}
	var result []logindSession
	for _, s := range parseLoginctlSessions(string(out)) {
		det, err := procspawn.Command("loginctl", "show-session", s.id,
			"-p", "Display", "-p", "Type", "-p", "Class", "-p", "Seat", "-p", "State", "-p", "Active").Output()
		if err != nil {
			continue
		}
		ls := parseLoginctlShowSession(string(det))
		ls.user, ls.uid = s.user, s.uid
		result = append(result, ls)
	}
	return result
}

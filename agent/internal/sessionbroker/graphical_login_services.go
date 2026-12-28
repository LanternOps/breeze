package sessionbroker

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The further graphical login services root may list in
// LinuxGraphicalLoginServicesPath, and the names it can never list. Untagged
// so the tests run on every runner; only Linux reads the file.

// refusedLoginServiceReasons are PAM service names that open sessions for
// accounts that have not signed in to a desktop. The session's own user, or
// the caller of a user-switching program, can make such a session report a
// graphical type, so listing one of these names would let every account that
// uses it join the breeze group. They are never graphical login services,
// whatever the list file says.
var refusedLoginServiceReasons = map[string]string{
	"login":  reasonGeneralLogin,
	"remote": reasonGeneralLogin,
	"other":  "the fallback for programs that have no login service configuration of their own",

	"sshd": "a remote-shell service: it opens SSH logins, whatever display they forward",

	"su":           reasonUserSwitching,
	"su-l":         reasonUserSwitching,
	"sudo":         reasonUserSwitching,
	"sudo-i":       reasonUserSwitching,
	"runuser":      reasonUserSwitching,
	"runuser-l":    reasonUserSwitching,
	"doas":         reasonUserSwitching,
	"systemd-run0": reasonUserSwitching,

	"cron":  reasonScheduledJob,
	"crond": reasonScheduledJob,
	"atd":   reasonScheduledJob,

	"systemd-user": "the user's own service manager, which every kind of login starts",

	"gdm-launch-environment": reasonLoginScreen,
}

const (
	reasonGeneralLogin  = "a general login service: it opens text-console and remote-terminal logins, and the session's own user can change its type"
	reasonUserSwitching = "a user-switching service: the caller's environment can set the type of the session it opens"
	reasonScheduledJob  = "a scheduled-job service: it opens sessions for jobs, not for a person at a desktop"
	reasonLoginScreen   = "a login screen's own session, never a user's sign-in"
)

// RefusedGraphicalLoginService reports whether name can never be a graphical
// login service, and why: the empty name, the general login, remote-shell,
// user-switching, scheduled-job and user-manager services in
// refusedLoginServiceReasons, and every login screen service (a name ending
// in "-greeter").
func RefusedGraphicalLoginService(name string) (reason string, refused bool) {
	if name == "" {
		return "no login service", true
	}
	if r, ok := refusedLoginServiceReasons[name]; ok {
		return r, true
	}
	if strings.HasSuffix(name, "-greeter") {
		return reasonLoginScreen, true
	}
	return "", false
}

// LoginServiceListNotice is a line of the list file that was not used.
type LoginServiceListNotice struct {
	// Line is the 1-based line number.
	Line int
	// Text is a bounded, cleaned piece of the line: printable ASCII only,
	// at most maxListNoticeText bytes before "...".
	Text   string
	Reason string
}

// maxListNoticeText bounds the piece of a line a notice repeats.
const maxListNoticeText = 32

// cleanListNoticeText returns at most maxListNoticeText bytes of line, with
// every byte outside printable ASCII replaced by '?'.
func cleanListNoticeText(line string) string {
	truncated := len(line) > maxListNoticeText
	if truncated {
		line = line[:maxListNoticeText]
	}
	b := []byte(line)
	for i, c := range b {
		if c < 0x20 || c > 0x7e {
			b[i] = '?'
		}
	}
	if truncated {
		return string(b) + "..."
	}
	return string(b)
}

// beforeOpenGraphicalLoginServices runs between the checks on the list file
// and its open; tests use it to replace the file in that gap.
var beforeOpenGraphicalLoginServices = func() {}

// graphicalLoginServices returns DefaultGraphicalLoginServices plus the
// services root lists in path, with the notices and the error of
// loadGraphicalLoginServices. On an error only the defaults are returned.
func graphicalLoginServices(path string) ([]string, []LoginServiceListNotice, error) {
	services := append([]string(nil), DefaultGraphicalLoginServices...)
	extra, notices, err := loadGraphicalLoginServices(path)
	return append(services, extra...), notices, err
}

// loadGraphicalLoginServices reads the further graphical login services root
// listed in path. A missing file lists none.
//
// The file is read only when it is a regular file (not a link) owned by the
// agent's user (root) with one link and writable by no one else, its
// directory is a directory (not a link) owned by the agent's user and
// writable by no one else, and the file opened is the one checked. Otherwise
// the error says why and nothing is used.
//
// Blank lines and '#' comments are skipped. A line that cannot be a PAM
// service name, or that names a service RefusedGraphicalLoginService refuses,
// is left out and reported in a notice; the other lines are still used. A
// line longer than the scanner's limit fails the whole read.
func loadGraphicalLoginServices(path string) ([]string, []LoginServiceListNotice, error) {
	before, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, nil
		}
		return nil, nil, err
	}
	if err := trustedRecordFile(before); err != nil {
		return nil, nil, fmt.Errorf("%s: %w", path, err)
	}
	if err := trustedConfigDir(filepath.Dir(path)); err != nil {
		return nil, nil, err
	}
	beforeOpenGraphicalLoginServices()
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = f.Close() }()
	after, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !os.SameFile(before, after) {
		return nil, nil, fmt.Errorf("%s changed while it was opened", path)
	}
	seen := map[string]bool{}
	var notices []LoginServiceListNotice
	scanner := bufio.NewScanner(f)
	for n := 1; scanner.Scan(); n++ {
		line := trimASCIISpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		reason := ""
		switch {
		case len(line) > maxLoginServiceName:
			reason = fmt.Sprintf("longer than %d bytes, so not a login service name", maxLoginServiceName)
		case !validLogindValue(line):
			reason = "holds a character a login service name cannot have"
		default:
			if r, refused := RefusedGraphicalLoginService(line); refused {
				reason = "can never be a graphical login service: " + r
			}
		}
		if reason != "" {
			notices = append(notices, LoginServiceListNotice{Line: n, Text: cleanListNoticeText(line), Reason: reason})
			continue
		}
		seen[line] = true
	}
	if err := scanner.Err(); err != nil {
		return nil, nil, fmt.Errorf("read %s: %w", path, err)
	}
	return sortedKeys(seen), notices, nil
}

// trustedConfigDir accepts only a directory, not a link to one, owned by this
// process's user (root in production) and writable by no one else. In a
// directory someone else can write, a file that passes its own checks may
// still have been put there, or swapped, by them.
func trustedConfigDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s: not a directory (%s)", dir, info.Mode().Type())
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s: group or world writable (%#o)", dir, info.Mode().Perm())
	}
	if !dirOwnedByCurrentUser(info) {
		return fmt.Errorf("%s: not owned by the agent's user", dir)
	}
	return nil
}

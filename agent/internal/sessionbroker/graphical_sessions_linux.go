//go:build linux

package sessionbroker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

// logindQueryTimeout bounds each loginctl call; logind answers in
// milliseconds.
const logindQueryTimeout = 5 * time.Second

// gpasswdTimeout bounds each gpasswd call.
const gpasswdTimeout = 10 * time.Second

// logindSeatsDir is created by systemd-logind when it starts; without it there
// is no login service to ask.
const logindSeatsDir = "/run/systemd/seats"

// etcGroupFile is the local group database the breeze group lives in
// (groupadd --system breeze).
const etcGroupFile = "/etc/group"

// toolEnv is the whole environment loginctl and gpasswd run with: a fixed
// PATH and the C locale, nothing inherited.
var toolEnv = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}

// linuxLogindSystem asks the real systemd-logind through loginctl, resolved
// from the root-owned system directories only (never PATH).
type linuxLogindSystem struct{}

func runSystemTool(timeout time.Duration, name string, args ...string) (string, error) {
	path, err := linuxsession.ResolveSystemBinary(name)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, path, args...)
	cmd.Env = toolEnv
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return string(out), fmt.Errorf("%s: %w", name, err)
	}
	return string(out), nil
}

func (linuxLogindSystem) ListSessions() (string, error) {
	if info, err := os.Stat(logindSeatsDir); err != nil || !info.IsDir() {
		return "", fmt.Errorf("%s is missing: %w", logindSeatsDir, ErrNoLoginService)
	}
	out, err := runSystemTool(logindQueryTimeout, "loginctl", "list-sessions", "--no-legend", "--no-pager")
	if errors.Is(err, linuxsession.ErrBinaryNotFound) {
		return "", fmt.Errorf("loginctl is not installed: %w", ErrNoLoginService)
	}
	return out, err
}

func (linuxLogindSystem) ShowSession(id string) (string, error) {
	if !validLogindSessionID(id) {
		return "", fmt.Errorf("invalid logind session id")
	}
	args := []string{"show-session", id, "--all", "--no-pager"}
	for _, p := range LogindSessionProperties {
		args = append(args, "--property="+p)
	}
	return runSystemTool(logindQueryTimeout, "loginctl", args...)
}

// UsernameForUID asks the account database through getent, which answers
// for directory accounts (sssd, LDAP, winbind) too.
func (linuxLogindSystem) UsernameForUID(uid int) (string, error) {
	name, gotUID, err := systemAccountEntry(strconv.Itoa(uid))
	if err != nil {
		return "", err
	}
	if gotUID != strconv.Itoa(uid) {
		return "", errors.New("the account database answered for another uid")
	}
	return name, nil
}

func (linuxLogindSystem) UIDForUsername(name string) (int, bool, error) {
	gotName, gotUID, err := systemAccountEntry(name)
	if err != nil {
		if errors.Is(err, errAccountNotFound) {
			return -1, false, nil
		}
		return -1, false, err
	}
	if gotName != name {
		return -1, false, errors.New("the account database answered for another name")
	}
	uid, err := strconv.Atoi(gotUID)
	if err != nil {
		return -1, false, fmt.Errorf("account has a non-numeric uid")
	}
	return uid, true, nil
}

// gpasswdPaths are where shadow-utils installs gpasswd. It is setuid root on
// most distributions, which linuxsession.ResolveSystemBinary refuses for the
// programs it runs as a session user; the agent runs it as root, so the bit
// grants nothing here, and only ownership and write access are checked.
var gpasswdPaths = []string{"/usr/bin/gpasswd", "/bin/gpasswd", "/usr/sbin/gpasswd"}

// resolveRootOwnedTool returns the first path that is a regular file owned by
// root and writable by nobody else.
func resolveRootOwnedTool(paths []string) (string, error) {
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o022 != 0 {
			continue
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid == 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("%s: %w", filepath.Base(paths[0]), linuxsession.ErrBinaryNotFound)
}

func runGpasswd(args []string) (string, error) {
	path, err := resolveRootOwnedTool(gpasswdPaths)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), gpasswdTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, path, args...)
	cmd.Env = toolEnv
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("gpasswd: %w", err)
	}
	return string(out), nil
}

func hostEtcGroupMembers() etcGroupMembers {
	return etcGroupMembers{
		group: IPCGroupName,
		readGroupFile: func() (string, error) {
			b, err := os.ReadFile(etcGroupFile)
			return string(b), err
		},
		gpasswd: runGpasswd,
	}
}

// hostLinuxReconcile serializes reconciles in this process and keeps the
// accounts awaiting removal between them; a new process starts with none.
var hostLinuxReconcile = struct {
	sync.Mutex
	confirm RemovalConfirmation
}{confirm: RemovalConfirmation{MinInterval: IPCGroupRemovalConfirmInterval}}

// ReconcileIPCGroupMembersOnHost applies ReconcileLinuxIPCGroupMembers to this
// machine: owners of a graphical user session according to systemd-logind
// join the breeze group at once and stay in it; an account the agent added
// leaves it once two complete answers in this process find that the account
// no longer exists (IPCGroupAccountGoneConfirmInterval apart) or that its
// name now belongs to another uid (IPCGroupRemovalConfirmInterval apart). An error wrapping ErrNoLoginService means there is no logind;
// nothing is changed.
//
// The graphical login services are DefaultGraphicalLoginServices plus those
// root lists in LinuxGraphicalLoginServicesPath, read again on every
// reconcile; a list file that cannot be trusted is reported in Warnings and
// only the default list is used, and the lines of a trusted file that were
// not used are reported in ServiceListNotices.
func ReconcileIPCGroupMembersOnHost() (IPCGroupReconcileResult, error) {
	hostLinuxReconcile.Lock()
	defer hostLinuxReconcile.Unlock()
	services, notices, listErr := graphicalLoginServices(LinuxGraphicalLoginServicesPath)
	res, err := ReconcileLinuxIPCGroupMembers(
		linuxLogindSystem{},
		services,
		hostEtcGroupMembers(),
		fileAddedAccountRecord{path: LinuxIPCGroupAddedRecordPath},
		&hostLinuxReconcile.confirm,
	)
	res.ServiceListNotices = notices
	if listErr != nil {
		res.Warnings = append(res.Warnings, fmt.Errorf("read the further graphical login services; using the default list: %w", listErr))
	}
	return res, err
}

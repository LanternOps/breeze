//go:build darwin

package sessionbroker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/user"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// scutilTimeout bounds the session-list read; configd answers in milliseconds
// and this runs before a desktop helper starts.
const scutilTimeout = 5 * time.Second

// launchctlPrintTimeout bounds each launchd graphical-session check.
const launchctlPrintTimeout = 5 * time.Second

// darwinGraphicalSessionSystem reads the real console owner and session list.
type darwinGraphicalSessionSystem struct{}

func (darwinGraphicalSessionSystem) ConsoleOwnerUID() (int, error) {
	info, err := os.Stat("/dev/console")
	if err != nil {
		return -1, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return -1, fmt.Errorf("stat /dev/console: no owner information")
	}
	return int(st.Uid), nil
}

func (darwinGraphicalSessionSystem) ConsoleUserState() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), scutilTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, "/usr/sbin/scutil")
	cmd.Stdin = strings.NewReader("show State:/Users/ConsoleUser\n")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("scutil: %w", err)
	}
	return string(out), nil
}

func (darwinGraphicalSessionSystem) UsernameForUID(uid int) (string, error) {
	u, err := user.LookupId(strconv.Itoa(uid))
	if err != nil {
		return "", err
	}
	return u.Username, nil
}

func (darwinGraphicalSessionSystem) UIDForUsername(name string) (int, bool, error) {
	u, err := user.Lookup(name)
	if err != nil {
		if _, ok := errors.AsType[user.UnknownUserError](err); ok {
			return -1, false, nil
		}
		return -1, false, err
	}
	uid, err := strconv.Atoi(u.Uid)
	if err != nil {
		return -1, false, fmt.Errorf("account %q has a non-numeric uid %q", name, u.Uid)
	}
	return uid, true, nil
}

// GUISession asks launchd whether it holds the graphical session domain
// gui/<uid>. Only the exit status is read; the output, which lists the
// domain's services, is discarded.
func (darwinGraphicalSessionSystem) GUISession(uid int) GUISessionState {
	if uid < 0 {
		return GUISessionAbsent
	}
	ctx, cancel := context.WithTimeout(context.Background(), launchctlPrintTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, "/bin/launchctl", "print", "gui/"+strconv.Itoa(uid))
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	return guiSessionStateFromRun(err, ctx.Err() != nil)
}

// dsclIPCGroupMembers edits the real breeze group through dscl.
type dsclIPCGroupMembers struct{}

func (dsclIPCGroupMembers) IsMember(username string) (bool, error) {
	return isGroupMemberViaDscl(runDscl, IPCGroupName, username)
}

func (dsclIPCGroupMembers) Add(username string) (IPCGroupAddResult, error) {
	outcome, err := ensureIPCGroupMemberOutcome(username)
	return IPCGroupAddResult{Added: outcome.Added, PriorUnknown: outcome.PriorUnknown}, err
}

func (dsclIPCGroupMembers) Remove(username string) error {
	return removeGroupMemberViaDscl(runDscl, IPCGroupName, username)
}

// hostReconcile serializes reconciles in this process and keeps the accounts
// awaiting removal between them. A new process (a daemon restart, or the
// one-shot `breeze-agent service install`) starts with none, so its first
// answers can only add or start a wait.
var hostReconcile = struct {
	sync.Mutex
	confirm RemovalConfirmation
}{confirm: RemovalConfirmation{MinInterval: IPCGroupRemovalConfirmInterval}}

// ReconcileIPCGroupMembersOnHost applies ReconcileIPCGroupMembers to this Mac:
// accounts with a graphical login session join the breeze group at once, and
// accounts the agent or an installer added leave it once two complete answers
// in this process, IPCGroupRemovalConfirmInterval apart, show them without a
// graphical session. Callers run it before starting a desktop helper so that
// a newly added account's helper starts with the group.
func ReconcileIPCGroupMembersOnHost() (IPCGroupReconcileResult, error) {
	hostReconcile.Lock()
	defer hostReconcile.Unlock()
	return ReconcileIPCGroupMembers(
		darwinGraphicalSessionSystem{},
		dsclIPCGroupMembers{},
		fileAddedMemberRecord{path: DarwinIPCGroupAddedRecordPath},
		&hostReconcile.confirm,
	)
}

//go:build darwin

package sessionbroker

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// dsclTimeout bounds every dscl invocation. These run on the daemon startup
// path (setupSocket) and a wedged opendirectoryd is a real macOS failure mode,
// so a hung lookup must not hold the session broker — and therefore remote
// desktop, backup IPC and the watchdog link — hostage indefinitely.
const dsclTimeout = 10 * time.Second

func init() {
	ipcGroupIDLookup = lookupGroupIDDarwin
}

// lookupGroupIDDarwin resolves a group name via Directory Services first,
// falling back to os/user.
//
// dscl is the primary source because it is the store the installers write to.
// cgo-less os/user (how release darwin binaries are built) only parses
// /etc/group, which never contains the dscl-created `breeze` group, so relying
// on os/user first would fail on exactly the shipped configuration.
func lookupGroupIDDarwin(name string) (int, error) {
	return lookupGroupIDViaDscl(runDscl, name, lookupGroupIDStdlib)
}

// runDscl executes dscl with args and returns its combined output.
func runDscl(args []string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), dsclTimeout)
	defer cancel()
	out, err := procspawn.CommandContext(ctx, "dscl", args...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("dscl %s: %w: %s",
			strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// EnsureIPCGroup creates the breeze group if it does not exist, and repairs one
// that exists without a valid PrimaryGroupID (#7829). Idempotent: a group with
// a numeric GID is never touched. The rule lives in ensure_ipc_group.sh.
//
// This runs on every daemon start (from setupSocket) rather than at install
// time only. Hosts installed by an agent build that predates the group, where
// an admin removed it, or where a failed install left a GID-less record, would
// otherwise never get a group for the socket to belong to and would stay
// broken forever.
func EnsureIPCGroup() error {
	ctx, cancel := context.WithTimeout(context.Background(), dsclTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, "/bin/sh", "-c", ensureIPCGroupScript)
	// The context kills only sh. A dscl it spawned that is wedged on
	// opendirectoryd would keep the output pipe open and block Wait past
	// dsclTimeout; WaitDelay bounds that so daemon startup cannot hang here.
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.CombinedOutput()
	msg := strings.TrimSpace(string(out))
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			err = fmt.Errorf("%w (%w after %s)", err, ctxErr, dsclTimeout)
		}
		return fmt.Errorf("ensure %q group: %w: %s", IPCGroupName, err, msg)
	}
	if msg != "" {
		// Silent on the steady-state path; only a create or a repair prints.
		log.Info("ensured IPC socket group", "group", IPCGroupName, "detail", msg)
	}
	return nil
}

// EnsureIPCGroupMember adds username to the breeze group if absent, so that
// user's desktop helper can dial the 0660 root:breeze socket. Reports whether
// the membership was added (false when it already existed).
//
// The append is verified by re-reading the membership rather than trusting
// dscl's exit status, so a caller that sees a nil error knows the user really
// is a member.
func EnsureIPCGroupMember(username string) (bool, error) {
	outcome, err := ensureIPCGroupMemberOutcome(username)
	return outcome.Added, err
}

// ensureIPCGroupMemberOutcome is EnsureIPCGroupMember with the whole outcome.
func ensureIPCGroupMemberOutcome(username string) (groupMemberOutcome, error) {
	outcome, err := ensureGroupMemberViaDscl(runDscl, IPCGroupName, username)
	if outcome.PriorUnknown {
		// A real read failure (wedged opendirectoryd, a directory-bound node, a
		// permissions problem); dscl's "No such key" answer for a group with no
		// members is not one. Nothing was appended: an addition made without
		// knowing the prior membership could never be recorded or removed. A
		// later pass whose read succeeds adds the account.
		log.Warn("could not read IPC group membership; not adding the account this pass",
			"group", IPCGroupName, "user", username, "error", outcome.ReadErr.Error())
	}
	return outcome, err
}

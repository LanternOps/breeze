//go:build linux

package sessionbroker

import (
	"fmt"
	"os"
	"strings"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// Seams for tests: the group-admin command and the root check.
var (
	runGroupAdmin = func(name string, args ...string) error {
		out, err := procspawn.Command(name, args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	isRoot = func() bool { return os.Geteuid() == 0 }
)

// EnsureIPCGroup creates the breeze system group when it is missing. It runs on
// every daemon start, so a host whose install never created the group (or an
// image-based distro that dropped it) gets one without a reinstall (#13075).
// Membership is ReconcileLinuxIPCGroupMembers' job. A non-root process cannot
// create groups and leaves this to the daemon.
func EnsureIPCGroup() error {
	if !isRoot() {
		return nil
	}
	if _, err := ipcGroupIDLookup(IPCGroupName); err == nil {
		return nil
	}
	if err := runGroupAdmin("groupadd", "--system", IPCGroupName); err != nil {
		return fmt.Errorf("ensure %q group: %w", IPCGroupName, err)
	}
	log.Info("created IPC socket group", "group", IPCGroupName)
	return nil
}

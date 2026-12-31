//go:build windows

package patching

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"

	"github.com/shirou/gopsutil/v3/host"
	"golang.org/x/sys/windows/registry"

	"github.com/breeze-rmm/agent/internal/config"
)

// DetectPendingReboot checks multiple sources to determine if a reboot is pending.
// Returns true if any source indicates a pending reboot, along with the reasons.
// Pending file renames that a restart already failed to apply are not counted
// (see reboot_renames.go).
func DetectPendingReboot() (bool, []string) {
	return detectWindowsPendingReboot(systemRebootRegistry{}, systemRenameTracker())
}

// systemRenameTracker is the process-wide tracker, with its state in the agent
// data directory. The file is read only through readTrustedRecordFile: a state
// file anyone but SYSTEM or Administrators could have written would let them
// hide a pending restart, so one in an unverified directory is not used.
var systemRenameTracker = sync.OnceValue(func() *renameTracker {
	store := fileRenameStore{
		path: filepath.Join(config.GetDataDir(), pendingRenameStateFile),
		read: readTrustedRecordFile,
	}
	return newRenameTracker(store, currentRenameBoot)
})

// currentRenameBoot is this boot's identity: the boot counter Windows keeps
// under PrefetchParameters (Windows 8+) and the boot time. Without either,
// renames are counted as before (the tracker logs that once).
func currentRenameBoot() (renameBoot, bool) {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`, registry.QUERY_VALUE)
	if err != nil {
		return renameBoot{}, false
	}
	defer k.Close()
	id, _, err := k.GetIntegerValue("BootId")
	if err != nil {
		return renameBoot{}, false
	}
	secs, err := host.BootTime()
	if err != nil || secs == 0 {
		return renameBoot{}, false
	}
	return renameBoot{ID: fmt.Sprintf("windows:%d", id), Time: int64(secs)}, true
}

// systemRebootRegistry reads the live registry.
type systemRebootRegistry struct{}

// KeyExists checks if an HKLM registry key exists.
func (systemRebootRegistry) KeyExists(path string) bool {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	k.Close()
	return true
}

// PendingFileRenames reads a pending rename value under Session Manager.
func (systemRebootRegistry) PendingFileRenames(value string) ([]string, error) {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, sessionManagerKey, registry.QUERY_VALUE)
	if err != nil {
		return nil, err
	}
	defer k.Close()

	val, _, err := k.GetStringsValue(value)
	if errors.Is(err, registry.ErrNotExist) {
		return nil, nil
	}
	return val, err
}

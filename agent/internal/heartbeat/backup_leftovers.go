package heartbeat

import (
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
)

// backupLeftoverDelay gives a lost helper time to exit: the next one keeps
// the folders of a helper that still runs.
const backupLeftoverDelay = 20 * time.Second

// backupLeftoverPlace replaces where and when clearBackupLeftovers looks. A
// test seam; nil in production.
var backupLeftoverPlace atomic.Pointer[leftoverPlace]

type leftoverPlace struct {
	dir   string
	delay time.Duration
}

// clearBackupLeftovers starts the backup helper when an earlier one was killed
// and left temporary files, which can be large. The helper removes them as it
// starts; otherwise it would start only with the next backup command.
func (h *Heartbeat) clearBackupLeftovers() {
	place := backupLeftoverPlace.Load()
	if place == nil {
		place = &leftoverPlace{filepath.Join(config.GetDataDir(), "backup", "restore-work"), backupLeftoverDelay}
	}
	select {
	case <-h.stopChan:
		return
	case <-time.After(place.delay):
	}
	// newRestoreScratch in internal/backup names the folders.
	found, err := filepath.Glob(filepath.Join(place.dir, "restore-run-*"))
	broker := h.backupForwarder()
	if err != nil || len(found) == 0 || broker == nil || h.upgradeInProgress.Load() {
		return
	}
	// A helper that is already connected owns these folders or has kept them.
	if _, err := broker.GetOrSpawnBackupHelper(h.backupBinaryPath); err != nil {
		log.Warn("could not start the backup helper to remove temporary files", "folders", len(found), "error", err.Error())
	}
}

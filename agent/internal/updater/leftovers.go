package updater

import (
	"os"
	"path/filepath"
	"time"
)

// Names of the files this package downloads into the OS temp folder.
const (
	downloadTempPattern = "breeze-agent-dev-*"
	pkgTempPattern      = "breeze-agent-*.pkg"
)

// leftoverMinAge keeps the sweep away from a download that is still in use: on
// macOS `installer` may still be reading its .pkg while the agent it has just
// restarted is already running.
const leftoverMinAge = time.Hour

// SweepLeftoverDownloads removes downloads that an earlier update left in the
// temp folder. The update removes its own download, but the restart it asks
// for ends the agent before that cleanup can run on macOS and Linux (#14382).
func SweepLeftoverDownloads(stop <-chan struct{}) {
	sweepLeftoversIn(os.TempDir(), time.Now())
	// The download of the update that has just restarted this agent is too
	// young for the first pass.
	timer := time.NewTimer(leftoverMinAge + 5*time.Minute)
	defer timer.Stop()
	select {
	case <-stop:
	case <-timer.C:
		sweepLeftoversIn(os.TempDir(), time.Now())
	}
}

func sweepLeftoversIn(dir string, now time.Time) {
	var removed int
	var freed int64
	for _, pattern := range []string{downloadTempPattern, pkgTempPattern} {
		paths, err := filepath.Glob(filepath.Join(dir, pattern))
		if err != nil {
			log.Warn("failed to look for leftover update downloads", "dir", dir, "error", err.Error())
			return
		}
		for _, path := range paths {
			// Lstat: the temp folder is writable for everyone, so only a plain
			// file is taken, never a link or a folder with such a name.
			info, err := os.Lstat(path)
			if err != nil || !info.Mode().IsRegular() || now.Sub(info.ModTime()) < leftoverMinAge {
				continue
			}
			if err := os.Remove(path); err != nil {
				if !os.IsNotExist(err) {
					log.Warn("failed to remove a leftover update download", "path", path, "error", err.Error())
				}
				continue
			}
			removed++
			freed += info.Size()
		}
	}
	if removed > 0 {
		log.Info("removed leftover update downloads", "files", removed, "bytes", freed)
	}
}

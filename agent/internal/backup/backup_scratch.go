package backup

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Path-based transfers need a trusted parent separate from the configurable
// sort workspace. Share the restore and verify lock and startup cleanup.
type backupScratchKey struct{}

func backupScratch(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	dir, _ := ctx.Value(backupScratchKey{}).(string)
	return dir
}

func runManifestOptions(dir, key string, expected *providers.UploadDigest) manifestsource.Options {
	return manifestsource.Options{Key: key, RootDir: dir, StagingDir: dir, Expected: expected}
}

func newBackupScratch() (dir string, ephemeral bool, release func(), err error) {
	data := journalDataDirFn()
	if data != "" {
		data = filepath.Join(data, "backup")
	}
	root, ephemeral, err := prepareRestoreWorkRoot(data)
	if err != nil {
		return "", false, nil, fmt.Errorf("Breeze could not prepare the private backup folder. Check available space and service permissions, then run the backup again. %w", err)
	}
	dir, cleanup, err := newRestoreScratch(root)
	if err != nil {
		if ephemeral {
			removeRestoreScratch(root)
		}
		return "", false, nil, fmt.Errorf("Breeze could not create temporary backup files. Check available space and service permissions, then run the backup again. %w", err)
	}
	return dir, ephemeral, func() {
		cleanup()
		if ephemeral {
			removeRestoreScratch(root)
		}
	}, nil
}

func (m *BackupManager) runExclusions(ctx context.Context) []string {
	dirs := m.journalExclusions()
	if scratch := backupScratch(ctx); scratch != "" {
		dirs = append(dirs, scratch)
	}
	return dirs
}

// SetDataDirForTest isolates helper tests from the installed service's
// backup state. Call only during test process setup before starting workers.
func SetDataDirForTest(dir string) {
	journalDataDirFn = func() string { return dir }
}

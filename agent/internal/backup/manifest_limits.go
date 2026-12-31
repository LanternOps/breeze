package backup

import (
	"encoding/json"
	"errors"
	"path"
)

var errManifestOverCap = errors.New("manifest_over_server_cap: update the Breeze server to back up this selection")

// The zero value implements the single-object rows of the writer table.
// Overrides are per run so boundary tests need no multi-GiB fixture.
type manifestLimits struct {
	capBytes    int64
	logicalSize func(int64) int64
}

func (l manifestLimits) serverCap() int64 {
	if l.capBytes > 0 {
		return l.capBytes
	}
	return 1 << 31
}

func (l manifestLimits) check(size int64) error {
	if l.logicalSize != nil {
		size = l.logicalSize(size)
	}
	if size > l.serverCap() {
		return errManifestOverCap
	}
	return nil
}

// Leave estimates up to 10% above the cap to the closed spool. This is
// a tolerance, not a guaranteed bound: references, case twins and churn can
// shorten paths, and the envelope and distinct descriptor table add bytes.
func (l manifestLimits) project(size int64) error {
	limit := l.serverCap()
	if size > limit+limit/10 {
		return errManifestOverCap
	}
	return nil
}

// Measure every row of the fidelity walk, including already covered paths
// and contentless entries absent from pending inventory. JSON escaping,
// shadow paths and file metadata contribute their actual encoded lengths.
func projectedEntryBytes(prefix string, f backupFile) (int64, error) {
	e := contentlessEntry(f)
	if f.kind == "" {
		e.BackupPath = ensureGzipExtension(path.Join(prefix, snapshotFilesDir, f.snapshotPath))
		if !objectKeyFitsStore(e.BackupPath) {
			e.BackupPath = longNameBackupPath(prefix, f.snapshotPath)
		}
		e.Checksum = "0000000000000000000000000000000000000000000000000000000000000000"
		e.Size = f.size
		e.Mode = uint32(f.mode.Perm())
	}
	if len(f.sd) > 0 {
		e.SDIndex = 1
	}
	stampSeedEntry(&e, f)
	data, err := json.Marshal(&e)
	return int64(len(data) + 1), err // include the array separator
}

// The server reads the last line first. Even on one line, paths in the
// logged scan or source errors can contain staging_volume_low or disk_full:
// and outrank the cap. Keep those errors available only through Unwrap.
type manifestCapError struct{ causes error }

func (e manifestCapError) Error() string { return errManifestOverCap.Error() }
func (e manifestCapError) Unwrap() error { return e.causes }

func joinManifestError(detail, publish error) error {
	if errors.Is(publish, errManifestOverCap) {
		return manifestCapError{errors.Join(publish, detail)}
	}
	return errors.Join(detail, publish)
}

func failedPartialManifest(snapshot *Snapshot, detail, publish error) (*Snapshot, error) {
	if errors.Is(publish, errManifestOverCap) {
		snapshot = nil
	}
	return snapshot, joinManifestError(detail, publish)
}

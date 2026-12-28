package backup

import (
	"encoding/json"
	"errors"
	"path"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

var (
	errManifestOverCap = errors.New("manifest_over_server_cap: update the Breeze server to back up this selection")
	// No update helps here: the segmented format itself ends at 16 GiB.
	errManifestOverFormat = errors.New("manifest_over_format_limit: this selection has too many files for one backup. The list of its files is larger than the limit of 16 GB. Split the selected folders into two or more backups")
)

// The zero value is the writer table of the manifest format contract.
// Overrides are per run so boundary tests need no multi-GiB fixture.
type manifestLimits struct {
	capBytes    int64 // largest single object a server reads
	threshold   int64 // above it a manifest is stored in parts, if the session allows that
	totalBytes  int64 // largest document the segmented format holds
	partBytes   int64 // decoded length of every part but the last
	storedBytes int64 // largest compressed part
	logicalSize func(int64) int64
}

func limitOr(override, production int64) int64 {
	if override > 0 {
		return override
	}
	return production
}

func (l manifestLimits) serverCap() int64 { return limitOr(l.capBytes, 1<<31) }
func (l manifestLimits) formatCap() int64 { return limitOr(l.totalBytes, segmentTotalBytes) }

// writesSegments reports whether the server behind provider accepts a
// manifest stored in parts. Only a storage session can offer that.
func writesSegments(provider providers.BackupProvider) bool {
	w, ok := unwrapProvider(provider).(interface{ CanWriteManifestSegments() bool })
	return ok && w.CanWriteManifestSegments()
}

// ceiling is the size no manifest of this run may exceed. A folder or a
// server disk has no session, so nothing could lift a limit there: those
// destinations keep the single object they always had.
func (l manifestLimits) ceiling(provider providers.BackupProvider) (limit int64, over error) {
	if writesSegments(provider) {
		return l.formatCap(), errManifestOverFormat
	}
	if _, brokered := snapshotIDIssuerOf(provider); brokered {
		return l.serverCap(), errManifestOverCap
	}
	return 0, nil
}

// choose decides the form of a finished document of size bytes.
func (l manifestLimits) choose(provider providers.BackupProvider, size int64) (segmented bool, err error) {
	if l.logicalSize != nil {
		size = l.logicalSize(size)
	}
	if limit, over := l.ceiling(provider); over != nil && size > limit {
		return false, over
	}
	return writesSegments(provider) && size > limitOr(l.threshold, segmentThreshold), nil
}

// manifestProjection estimates the document from the walk, so that a run
// which cannot be published stops before its first upload.
type manifestProjection struct {
	limit, bytes int64
	over         error
	prefix       string
	seed         bool
}

// projection returns nil (measure nothing) for a destination without a limit
// and for a part of a backup whose file list is not complete.
func (l manifestLimits) projection(provider providers.BackupProvider, journal *snapshotJournal, seed *seedCheckpoint) *manifestProjection {
	limit, over := l.ceiling(provider)
	if over == nil || seed != nil && !seed.coverage.InventoryComplete {
		return nil
	}
	p := &manifestProjection{limit: limit, over: over, seed: seed != nil}
	if journal != nil {
		p.prefix = path.Join(snapshotRootDir, journal.snapshotID)
	} else {
		p.prefix = path.Join(snapshotRootDir, runSnapshotID(provider))
	}
	return p
}

func (p *manifestProjection) add(f backupFile) error {
	if p == nil {
		return nil
	}
	n, err := projectedEntryBytes(p.prefix, f, p.seed)
	p.bytes += n
	return err
}

// Leave estimates up to 10% above the limit to the closed spool. This is
// a tolerance, not a guaranteed bound: references, case twins and churn can
// shorten paths, and the envelope and distinct descriptor table add bytes.
func (p *manifestProjection) check() error {
	if p != nil && p.bytes > p.limit+p.limit/10 {
		return p.over
	}
	return nil
}

func (p *manifestProjection) measure(files []backupFile) error {
	if p == nil {
		return nil
	}
	for _, f := range files {
		if err := p.add(f); err != nil {
			return err
		}
	}
	return p.check()
}

// Measure every row of the fidelity walk, including already covered paths
// and contentless entries absent from pending inventory. JSON escaping,
// shadow paths and file metadata contribute their actual encoded lengths.
func projectedEntryBytes(prefix string, f backupFile, seed bool) (int64, error) {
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
	if seed {
		stampSeedEntry(&e, f)
	}
	data, err := json.Marshal(&e)
	return int64(len(data) + 1), err // include the array separator
}

// manifestLimitOf returns the limit err reports, or nil.
func manifestLimitOf(err error) error {
	for _, limit := range []error{errManifestOverCap, errManifestOverFormat} {
		if errors.Is(err, limit) {
			return limit
		}
	}
	return nil
}

// The server reads the last line first. Even on one line, paths in the
// logged scan or source errors can contain staging_volume_low or disk_full:
// and outrank the limit. Keep those errors available only through Unwrap.
type manifestLimitError struct{ limit, causes error }

func (e manifestLimitError) Error() string { return e.limit.Error() }
func (e manifestLimitError) Unwrap() error { return e.causes }

func joinManifestError(detail, publish error) error {
	if limit := manifestLimitOf(publish); limit != nil {
		return manifestLimitError{limit, errors.Join(publish, detail)}
	}
	return errors.Join(detail, publish)
}

func failedPartialManifest(snapshot *Snapshot, detail, publish error) (*Snapshot, error) {
	if manifestLimitOf(publish) != nil {
		snapshot = nil
	}
	return snapshot, joinManifestError(detail, publish)
}

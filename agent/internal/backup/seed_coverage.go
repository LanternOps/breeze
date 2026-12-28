package backup

import (
	"context"
	"errors"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// Reuse the server-selected ManifestSource preflight. Ordinary incremental
// fallback (including a legacy latest snapshot) cannot establish coverage.
func (m *BackupManager) seedBaseCoverage(ctx context.Context, b *SeedBlock, stream *streamRun) (seedinventory.Coverage, error) {
	if b.BaseSnapshotID == nil {
		return nil, nil
	}
	id := *b.BaseSnapshotID
	att := m.config.BaseAttestation
	if stream == nil || stream.base == nil || stream.base.id != id || m.config.BaseSnapshotID == nil || *m.config.BaseSnapshotID != id || att == nil || b.BaseManifestSHA256 == nil || att.ManifestSHA256 != *b.BaseManifestSHA256 {
		return nil, errors.New("base_unavailable: seed requires its attested base snapshot")
	}
	return seedCoverage(ctx, stream.workspace.Dir, stream.budget, stream.base), nil
}

// Sort only the live key and its physical inventory ordinal. Drain leaves
// the base replayable for the checkpoint and holds duplicate walk matches.
func seedCoverage(ctx context.Context, dir *extsort.Dir, budget int, base *baseSpool) seedinventory.Coverage {
	return func(done []byte, scan func(func(string, int) error) error) (err error) {
		sorted := dir.New(joinSortBudget(budget), walkLess)
		defer func() { err = errors.Join(err, sorted.Close()) }()
		if err := scan(func(key string, index int) error {
			record := make([]byte, 0, 12+len(key))
			record = walkOrder.AppendUint32(record, uint32(len(key)))
			record = append(record, key...)
			return sorted.Add(walkOrder.AppendUint64(record, uint64(index)))
		}); err != nil {
			return err
		}
		match, stop := orderedMatch(ctx, base.Drain, journalEntryKey)
		defer stop(&err)
		return sorted.Drain(func(record []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			key := walkKey(record)
			if key == nil || len(record) != 12+len(key) {
				return errInvalidWalkRecord
			}
			i := walkOrder.Uint64(record[4+len(key):])
			if i/8 >= uint64(len(done)) {
				return errInvalidWalkRecord
			}
			entry, err := match(string(key))
			if err != nil {
				return err
			}
			if entry != nil {
				done[i/8] |= 1 << (i % 8)
			}
			return nil
		})
	}
}

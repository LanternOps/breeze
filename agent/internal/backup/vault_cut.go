package backup

import (
	"log/slog"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// vaultCutLength is where local stores of earlier versions stopped unpacking,
// without an error: a vault synced from a local primary holds a copy of that
// length of every larger file. A test seam.
var vaultCutLength int64 = 2 << 30

// canBeCut reports whether an earlier version can have cut the vault copy of f.
func canBeCut(f *SnapshotFile) bool {
	return f.Size > vaultCutLength && strings.HasSuffix(f.BackupPath, ".gz")
}

type gzipTrailerReader interface {
	GzipTrailer(key string) (providers.GzipTrailer, error)
}

// replaceCutCopies copies those of keys again whose copy in the vault an
// earlier version cut. The vault held them before this sync and the snapshot
// is already visible, so a failure is a warning: the old copy stays, and the
// next sync tries again.
func (v *VaultManager) replaceCutCopies(primary providers.BackupProvider, snapshotID string, keys []string) {
	for _, key := range keys {
		cut, err := v.isCutCopy(primary, key)
		if err == nil && cut {
			err = v.copyFromPrimary(primary, key)
		}
		if err != nil {
			slog.Warn("vault sync: incomplete copy of a large file not replaced", "snapshotId", snapshotID, "key", key, "error", err.Error())
		} else if cut {
			slog.Info("vault sync: replaced an incomplete copy of a large file", "snapshotId", snapshotID, "key", key)
		}
	}
}

// isCutCopy reports whether the vault's copy of key has the length of a cut
// one and differs from the primary object. The length alone does not tell: it
// is known modulo 2^32, so a right copy of a 6 GiB file has it too, and the
// manifest size of a file that was changing need not match. A copy equal to
// the primary object is never made again. Only local stores cut objects, so
// any other primary has nothing to compare.
func (v *VaultManager) isCutCopy(primary providers.BackupProvider, key string) (bool, error) {
	source, ok := primary.(gzipTrailerReader)
	if !ok {
		return false, nil
	}
	vault, ok := v.vault.(gzipTrailerReader)
	if !ok {
		return false, nil
	}
	held, err := vault.GzipTrailer(key)
	if err != nil || held.Length != uint32(vaultCutLength) {
		return false, err
	}
	want, err := source.GzipTrailer(key)
	return err == nil && want != held, err
}

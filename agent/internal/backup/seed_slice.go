package backup

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// SeedConfig is present only on capable helpers. A nil block withdraws a
// previous seed for this file selection.
type SeedConfig struct {
	ConfigID string
	Block    *SeedBlock
}

type SeedBlock struct {
	ProtocolVersion    int        `json:"protocolVersion"`
	SeriesID           *string    `json:"seriesId"`
	BaseEpoch          int        `json:"baseEpoch"`
	Ordinal            int        `json:"ordinal"`
	SliceKind          string     `json:"sliceKind"`
	BaseSnapshotID     *string    `json:"baseSnapshotId"`
	BaseManifestSHA256 *string    `json:"baseManifestSha256"`
	LayoutFingerprint  string     `json:"layoutFingerprint"`
	FilterFingerprint  string     `json:"filterFingerprint"`
	SliceMaxSeconds    int        `json:"sliceMaxSeconds"`
	WindowClosesAt     *time.Time `json:"windowClosesAt"`
	StopPublishSeconds int        `json:"stopPublishSeconds"`
	ReserveSeconds     int        `json:"reserveSeconds"`
	LowWaterFraction   float64    `json:"lowWaterFraction"`
}

type SeedDecline struct {
	SeedDeclinedReason string  `json:"seedDeclinedReason"`
	SeedSeriesID       *string `json:"seedSeriesId"`
}

func seedStateDir(journal, configID string) string {
	return filepath.Join(journal, "seed", fmt.Sprintf("%x", sha256.Sum256([]byte(configID))))
}

// The next dispatch may contain neither the old layout nor a series ID.
// Keep just enough state to retire that layout, scoped to this config on
// this device. A null series can acquire its ID at first promotion.
type inventoryOwner struct {
	Layout   string
	SeriesID *string
}

func (o inventoryOwner) matches(b *SeedBlock) bool {
	if b == nil || o.Layout != b.LayoutFingerprint {
		return false
	}
	if o.SeriesID == nil {
		// Promotion assigns the ID of a later run for ordinal two. A
		// non-null ID at ordinal one instead starts a new first backup.
		return b.SeriesID == nil || b.Ordinal > 1
	}
	return b.SeriesID != nil && *o.SeriesID == *b.SeriesID
}

// finishSeedInventory is the reconciliation publisher's cleanup hook.
// A delayed completion must leave a superseding series alone.
func finishSeedInventory(dir string, seed *SeedBlock) error {
	return updateSeedInventory(dir, nil, seed)
}

// With no next block, retire the active inventory. With a block, record its
// ownership before the first walk, so even an interrupted walk can be retired.
func updateSeedInventory(dir string, next, finishing *SeedBlock) error {
	if next == nil {
		if _, err := os.Lstat(dir); errors.Is(err, os.ErrNotExist) {
			return nil
		} else if err != nil {
			return err
		}
	}
	if _, err := TrustedStateDir(dir); err != nil {
		return err
	}
	unlock, err := AcquireFileLock(filepath.Join(dir, "series.lock"))
	if err != nil {
		return err
	}
	defer unlock()
	marker := filepath.Join(dir, "active.json")
	found, err := LstatRegularOrMissing(marker)
	if err != nil {
		return err
	}
	if found {
		data, err := os.ReadFile(marker)
		if err != nil {
			return err
		}
		var prior inventoryOwner
		if err := json.Unmarshal(data, &prior); err != nil {
			return err
		}
		if finishing != nil && !prior.matches(finishing) {
			return nil
		}
		if !prior.matches(next) {
			if err := RemoveInventory(dir, prior.Layout); err != nil {
				return err
			}
			if err := os.Remove(marker); err != nil {
				return err
			}
		} else if prior.SeriesID != nil || next.SeriesID == nil {
			return nil
		}
	}
	if next == nil {
		return nil
	}
	tmp := marker + ".tmp"
	if _, err := LstatRegularOrMissing(tmp); err != nil {
		return err
	}
	data, err := json.Marshal(inventoryOwner{next.LayoutFingerprint, next.SeriesID})
	if err != nil {
		return err
	}
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, marker)
}

type seedBudgetController interface {
	EnableSeedBudget(float64) error
	DisableSeedBudget()
}

// Start accounting before streaming preflight downloads the base or
// journal binding attempts to resume a reservation.
func (m *BackupManager) beginSeedRun(cfg *SeedConfig) (string, error) {
	journalDir, ok := resolveJournalDir(m.GetStagingDir())
	if !ok {
		if cfg.Block == nil {
			return "", nil
		}
		return "", errors.New("seed inventory requires a private state directory")
	}
	dir := seedStateDir(journalDir, cfg.ConfigID)
	if cfg.Block == nil {
		if err := updateSeedInventory(dir, nil, nil); err != nil {
			log.Warn("failed to retire withdrawn seed inventory", "error", err)
		}
		return "", nil
	}
	if budget, ok := unwrapProvider(m.config.Provider).(seedBudgetController); ok {
		if err := budget.EnableSeedBudget(cfg.Block.LowWaterFraction); err != nil {
			return "", err
		}
	}
	return dir, nil
}

func (m *BackupManager) prepareSeed(ctx context.Context, job *BackupJob, dir string) (*SeedBlock, error) {
	block := m.config.Seed.Block
	// Share the probe across configs using the same storage identity,
	// while keeping their inventory ownership independent.
	probeDir := filepath.Dir(dir)
	if _, err := TrustedStateDir(probeDir); err != nil {
		return nil, err
	}
	reason, err := prepareSeedDigests(ctx, m.config.Provider, probeDir, time.Now())
	if err != nil {
		return nil, err
	}
	if reason != "" {
		if budget, ok := unwrapProvider(m.config.Provider).(seedBudgetController); ok {
			budget.DisableSeedBudget()
		}
		job.SeedDecline = &SeedDecline{SeedDeclinedReason: reason, SeedSeriesID: block.SeriesID}
		block = nil
	}
	if err := updateSeedInventory(dir, block, nil); err != nil {
		if block != nil {
			return nil, err
		}
		log.Warn("failed to retire declined seed inventory", "error", err)
	}
	return block, nil
}

func (m *BackupManager) inventorySeed(ctx context.Context, dir string, b *SeedBlock, excludes []string, shadows map[string]string, progress ProgressFn) error {
	return m.collectInventory(&inventoryRequest{
		ctx: ctx, stateDir: dir, layout: b.LayoutFingerprint, filter: b.FilterFingerprint, excludes: excludes, shadows: shadows,
		progress: func(p seedinventory.Progress) {
			if progress != nil {
				progress(RunProgress{
					SeedPhase:             p.SeedPhase,
					SeedFilesInventoried:  p.SeedFilesInventoried,
					SeedBytesInventoried:  p.SeedBytesInventoried,
					SeedInventoryComplete: p.SeedInventoryComplete,
				})
			}
		},
		// Task 2 will consume these records in the exact coverage merge.
		visit: func(seedinventory.Record) error { return nil },
	})
}

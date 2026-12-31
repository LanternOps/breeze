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

// A nil block only checks for stale state. A manual job may interrupt an open series,
// even on helpers that cannot start a seed.
type SeedConfig struct {
	ConfigID string
	Block    *SeedBlock
}

// SeedAutoSliceEnabled gates dispatch and the helper capability together.
const SeedAutoSliceEnabled = false

type SeedBlock struct {
	AutoSlice          bool       `json:"autoSlice,omitempty"`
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

// Why a run with a seed block ended as an ordinary backup. An unsupported
// destination cannot take slices at all, and holds the series. An ordinary run
// is an auto-slice job that could not be sliced this time (disk space, work
// folder, base): the server accepts it like any other backup.
const (
	SeedDeclineUnsupportedDestination = "unsupported_destination"
	SeedDeclineOrdinaryRun            = "ordinary_run"
)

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

// finishSeedInventory retires a matching series or checks ordinary-job expiry.
// A delayed completion must leave a superseding series alone.
func finishSeedInventory(dir string, seed *SeedBlock, cutoff *time.Time) error {
	if cutoff != nil {
		// Ordinary jobs normally have no seed state. This lookup by name only
		// decides to skip the work. Everything else uses the verified folder.
		if _, err := os.Lstat(filepath.Join(dir, "active.json")); errors.Is(err, os.ErrNotExist) {
			return nil
		}
	}
	state, err := openSeedState(dir, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer state.close()
	// Avoid creating a lock on an ordinary run with no active marker.
	// Only inspect the marker through the verified, pinned config directory.
	if cutoff != nil {
		if exists, err := stateFileExists(state.config, "active.json"); err != nil || !exists {
			return err
		}
	}
	return updateSeedInventory(state.config, nil, seed, cutoff)
}

// Refresh active.json on every dispatch, even if the walk never writes a cursor.
func updateSeedInventory(dir *os.Root, next, finishing *SeedBlock, cutoff *time.Time) error {
	unlock, err := lockSeedFile(dir, "series.lock")
	if err != nil {
		return err
	}
	defer unlock()
	marker := "active.json"
	info, err := dir.Lstat(marker)
	found, err := regularOrMissing(filepath.Join(dir.Name(), marker), info, err)
	if err != nil {
		return err
	}
	if found && cutoff != nil && info.ModTime().After(*cutoff) {
		return nil
	}
	var prior inventoryOwner
	err = readSeedRecord(dir, marker, func(data []byte) error {
		var o inventoryOwner
		if err := json.Unmarshal(data, &o); err != nil {
			return err
		}
		if o.Layout == "" {
			return errors.New("no owner")
		}
		prior = o
		return nil
	})
	known := err == nil
	if !known && !errors.Is(err, errDamagedRecord) && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if finishing != nil && !prior.matches(finishing) {
		return nil
	}
	if !known || !prior.matches(next) {
		// A saved list proves its selection, but not its series. Without the
		// owner, make the list again: files that are only in the selection of
		// another series would be missing from the backup without a word.
		removed := true
		switch {
		case known:
			removed, err = removeInventoryBefore(dir, inventoryDir("", prior.Layout), cutoff)
		case next != nil:
			err = removeInventory(dir, next.LayoutFingerprint)
		case found:
			removed, err = removeOtherInventories(dir, "", cutoff)
		default:
			return nil
		}
		if err != nil || !removed {
			return err
		}
		if found {
			if err := dir.Remove(marker); err != nil {
				return err
			}
		}
	}
	if next == nil {
		return nil
	}
	if _, err := removeOtherInventories(dir, inventoryDir("", next.LayoutFingerprint), nil); err != nil {
		return err
	}
	tmp := marker + ".tmp"
	if stale, err := stateFileExists(dir, tmp); err != nil {
		return err
	} else if stale {
		if err := dir.Remove(tmp); err != nil {
			return err
		}
	}
	return writeSeedRecord(dir, tmp, marker, inventoryOwner{next.LayoutFingerprint, next.SeriesID}, true)
}

type seedBudgetController interface {
	EnableSeedBudget(float64) error
	DisableSeedBudget()
}

type autoSliceBudget interface{ EnableAutoSliceBudget(float64) error }

// Start accounting before streaming preflight downloads the base or
// journal binding attempts to resume a reservation.
func (m *BackupManager) beginSeedRun(cfg *SeedConfig, stream *streamRun) (*seedState, error) {
	journalDir, ok := m.protectedJournalDir()
	if !ok {
		if cfg.Block == nil {
			return nil, nil
		}
		return nil, errors.New("seed inventory requires a private state directory")
	}
	dir := seedStateDir(journalDir, cfg.ConfigID)
	if cfg.Block == nil {
		now := time.Now
		if stream != nil && stream.seedNow != nil {
			now = stream.seedNow
		}
		cutoff := now().Add(-30 * 24 * time.Hour)
		if err := finishSeedInventory(dir, nil, &cutoff); err != nil {
			log.Warn("failed to retire stale seed inventory", "error", err)
		}
		return nil, nil
	}
	if budget, ok := unwrapProvider(m.config.Provider).(seedBudgetController); ok {
		enable := budget.EnableSeedBudget
		if b, ok := budget.(autoSliceBudget); cfg.Block.AutoSlice && ok {
			enable = b.EnableAutoSliceBudget
		}
		if err := enable(cfg.Block.LowWaterFraction); err != nil {
			return nil, err
		}
	}
	return openSeedState(dir, true)
}

func (m *BackupManager) declineSeed(state *seedState) error {
	if budget, ok := unwrapProvider(m.config.Provider).(seedBudgetController); ok {
		budget.DisableSeedBudget()
	}
	if err := updateSeedInventory(state.config, m.config.Seed.Block, nil, nil); err != nil {
		if errors.Is(err, seedinventory.ErrDiskFull) {
			return err
		}
		log.Warn("failed to update declined seed ownership", "error", err)
	}
	return nil
}

func (m *BackupManager) prepareSeed(ctx context.Context, job *BackupJob, state *seedState) (*SeedBlock, error) {
	block := m.config.Seed.Block
	// Share the probe across configs using the same storage identity,
	// while keeping their inventory ownership independent.
	var reason string
	if block.AutoSlice {
		// A probe writes objects and enabling digest receipts changes the
		// journal. Leave both to the first continuation if a series opens.
		if dest, ok := unwrapProvider(m.config.Provider).(digestDestination); !ok || !dest.DigestCapable() {
			reason = "unsupported_destination"
		}
	} else {
		var err error
		reason, err = prepareSeedDigests(ctx, m.config.Provider, state.probe, time.Now())
		if err != nil {
			return nil, err
		}
	}
	if reason != "" {
		if err := m.declineSeed(state); err != nil {
			return nil, err
		}
		job.SeedDecline = &SeedDecline{SeedDeclinedReason: reason, SeedSeriesID: block.SeriesID}
		return nil, nil
	}
	return block, updateSeedInventory(state.config, block, nil, nil)
}

func (m *BackupManager) inventorySeed(ctx context.Context, state *seedState, b *SeedBlock, excludes []string, shadows map[string]string, progress ProgressFn, stream *streamRun, live sourceLivenessFn) error {
	coverage, err := m.seedBaseCoverage(ctx, b, stream)
	if err != nil {
		return err
	}
	if progress != nil && stream != nil && stream.base != nil {
		if err := reportSeedBase(ctx, stream.base, stream.seed, progress); err != nil {
			return err
		}
	}
	// Coverage marks done records before visiting the pending ones.
	// Slice selection and upload do not consume pending records yet.
	// Spool their order for the file pass after the fidelity walk.
	visit := func(seedinventory.Record) error { return nil }
	if stream != nil && stream.seedVisit != nil {
		visit = stream.seedVisit
	}
	var checkpoint *seedCheckpoint
	if stream != nil {
		checkpoint = stream.seed
		if checkpoint != nil && checkpoint.dispatch != nil && stream.source == nil {
			order := &seedOrder{labels: stream.workspace.New(joinSortBudget(stream.budget), walkLess)}
			checkpoint.dispatch.order = order
			observer := visit
			visit = func(r seedinventory.Record) error {
				if err := observer(r); err != nil {
					return err
				}
				return order.visit(r)
			}
		}
	}
	return m.collectInventory(&inventoryRequest{checkpoint: checkpoint, sourceLiveness: live,
		coverage: coverage, ctx: ctx, stateDir: state.config.Name(), stateRoot: state.config, layout: b.LayoutFingerprint, filter: b.FilterFingerprint, excludes: excludes, shadows: shadows,
		progress: func(p seedinventory.Progress) {
			if checkpoint != nil {
				checkpoint.coverage.InventoryComplete = p.SeedInventoryComplete
				checkpoint.inventoried, checkpoint.inventoryBytes, checkpoint.unknownCount = p.SeedFilesInventoried, p.SeedBytesInventoried, p.UnknownSubtrees
			}
			if progress != nil {
				progress(RunProgress{
					SeedPhase:             p.SeedPhase,
					SeedFilesInventoried:  p.SeedFilesInventoried,
					SeedBytesInventoried:  p.SeedBytesInventoried,
					SeedInventoryComplete: p.SeedInventoryComplete,
				})
			}
		},
		visit: visit,
	})
}

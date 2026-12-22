package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"sync"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/objectkey"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/google/uuid"
)

var errAutoSliceUnsupported = errors.New("this backup cannot use automatic slicing. No files were uploaded. Retry with an ordinary backup")

// Legacy routes ignore seed blocks. An automatic request must never
// silently become a different kind of backup on those routes.
func (p backupRunPayload) rejectAutoSlice() error {
	var block struct {
		AutoSlice json.RawMessage `json:"autoSlice"`
	}
	if len(p.Seed) != 0 && json.Unmarshal(p.Seed, &block) == nil && block.AutoSlice != nil {
		return errAutoSliceUnsupported
	}
	return nil
}

func (p backupRunPayload) seedConfig(version int) (*backup.SeedConfig, error) {
	return p.seedConfigFor(version, backup.SeedAutoSliceEnabled)
}

func (p backupRunPayload) seedConfigFor(version int, autoEnabled bool) (*backup.SeedConfig, error) {
	hasSeed := len(p.Seed) != 0 && string(p.Seed) != "null"
	// Ordinary jobs check for stale state even after a helper downgrade.
	// Ignore explicit seed blocks on unsupported helpers.
	if p.SystemImage || (hasSeed && version != 1) {
		return nil, p.rejectAutoSlice()
	}
	var configID string
	if json.Unmarshal(p.ConfigID, &configID) != nil || strings.TrimSpace(configID) == "" {
		if !hasSeed {
			return nil, nil
		}
		return nil, errors.New("invalid backup_run seed: missing configId")
	}
	cfg := &backup.SeedConfig{ConfigID: configID}
	if !hasSeed {
		return cfg, nil
	}

	// Nullable members must still be explicit. In particular, an absent
	// seriesId must not silently turn a continuation into a later first slice.
	var fields map[string]json.RawMessage
	var b backup.SeedBlock
	invalid := errors.New("invalid backup_run seed block")
	if json.Unmarshal(p.Seed, &fields) != nil || json.Unmarshal(p.Seed, &b) != nil {
		return nil, invalid
	}
	for _, key := range []string{"seriesId", "baseSnapshotId", "baseManifestSha256", "windowClosesAt", "baseEpoch"} {
		if fields[key] == nil {
			return nil, invalid
		}
	}
	if b.AutoSlice || fields["autoSlice"] != nil {
		if !autoEnabled {
			return nil, errAutoSliceUnsupported
		}
		if string(fields["autoSlice"]) != "true" || !b.AutoSlice || b.SeriesID != nil || b.Ordinal != 1 || b.SliceKind != "reconcile" {
			return nil, invalid
		}
	} else if b.Ordinal == 1 && (b.SliceKind != "seed" || b.SliceMaxSeconds > 3600) {
		return nil, invalid
	}
	if string(fields["baseEpoch"]) == "null" || b.ProtocolVersion != 1 || b.Ordinal < 1 || b.BaseEpoch != b.Ordinal-1 ||
		(b.SliceKind != "seed" && b.SliceKind != "reconcile") ||
		!seedHash(b.LayoutFingerprint) || !seedHash(b.FilterFingerprint) ||
		b.SliceMaxSeconds < 1 || b.SliceMaxSeconds > 28800 ||
		b.StopPublishSeconds != 900 || b.ReserveSeconds != 7200 || b.LowWaterFraction != 0.1 ||
		(b.WindowClosesAt != nil && b.WindowClosesAt.IsZero()) || p.BaseSnapshotID == nil {
		return nil, invalid
	}
	if b.SeriesID == nil {
		if b.Ordinal != 1 || b.BaseSnapshotID == nil {
			return nil, invalid
		}
	} else if len(*b.SeriesID) != 36 || uuid.Validate(*b.SeriesID) != nil {
		return nil, invalid
	}
	if b.BaseSnapshotID == nil {
		if b.Ordinal != 1 || b.BaseManifestSHA256 != nil || *p.BaseSnapshotID != "" || p.BaseAttestation != nil {
			return nil, invalid
		}
	} else if key, ok := objectkey.Parse("snapshots/" + *b.BaseSnapshotID + "/manifest.json"); !ok || key.SnapshotID != *b.BaseSnapshotID ||
		*b.BaseSnapshotID != *p.BaseSnapshotID ||
		b.BaseManifestSHA256 == nil || !seedHash(*b.BaseManifestSHA256) ||
		p.BaseAttestation == nil || *b.BaseManifestSHA256 != p.BaseAttestation.ManifestSHA256 {
		return nil, invalid
	}
	cfg.Block = &b
	return cfg, nil
}

func seedHash(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// Bind the request to the tracked lifetime, shared by the IPC reader and
// the per-run delivery wrapper. A repeated pause cannot restart the timer.
func (c *activeCommandCanceller) registerSeedStop(req backupipc.BackupCommandRequest, request func()) func() {
	if req.SeedStopGrace() == 0 {
		// Leave the command on the ordinary cancellation and drain path.
		return func() {}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	done := c.done[req.CommandID]
	if done == nil {
		return func() {}
	}
	if c.seedStops == nil {
		c.seedStops = make(map[chan struct{}]func())
	}
	c.seedStops[done] = sync.OnceFunc(request)
	return func() {
		c.mu.Lock()
		delete(c.seedStops, done)
		c.mu.Unlock()
	}
}

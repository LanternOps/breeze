package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"sync"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/objectkey"
	"github.com/google/uuid"
)

// W04c will advertise version 1 on supported helpers once reconciliation
// ships. Broker digest capabilities alone never opt a helper into seeding.
const backupSeedProtocolVersion = 0

func (p backupRunPayload) seedConfig(version int) (*backup.SeedConfig, error) {
	hasSeed := len(p.Seed) != 0 && string(p.Seed) != "null"
	// Even after a helper downgrade, an ordinary file job withdraws the
	// retained inventory. Ignore explicit seed blocks on unsupported helpers.
	if p.SystemImage || (hasSeed && version != 1) {
		return nil, nil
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
	if string(fields["baseEpoch"]) == "null" || b.ProtocolVersion != 1 || b.Ordinal < 1 || b.BaseEpoch != b.Ordinal-1 ||
		(b.SliceKind != "seed" && b.SliceKind != "reconcile") || (b.Ordinal == 1 && b.SliceKind != "seed") ||
		!seedHash(b.LayoutFingerprint) || !seedHash(b.FilterFingerprint) ||
		b.SliceMaxSeconds < 1 || b.SliceMaxSeconds > 28800 || (b.Ordinal == 1 && b.SliceMaxSeconds > 3600) ||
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
func (c *activeCommandCanceller) registerSeedStop(id string, request func()) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	done := c.done[id]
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

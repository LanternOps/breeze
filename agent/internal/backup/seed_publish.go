package backup

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// The journal fixes snapshot ID and start time. Bind the end time to the
// actual manifest inputs so rebuilding the same publish after a crash
// yields the same attested bytes. A changed slice gets a new end time.
type seedPublishTime struct {
	Inputs string
	Ended  time.Time
	// The manifest has capped samples. Keep exact counts with its stable
	// timestamp for same-job adoption after a lost publish acknowledgement.
	SnapshotID                                        string
	StopReason                                        string
	Remaining                                         int64
	ErrorCount                                        int
	Partial                                           bool
	Kept                                              []string `json:",omitempty"`
	FilesCoveredOnly                                  *int64   `json:",omitempty"`
	Outcomes                                          seedOutcomes
	Inventoried, InventoryBytes, Unknown, Outstanding int64
}

func (c *seedCheckpoint) seal(s *Snapshot, prefixDigest []byte, ended time.Time, jobID string) (err error) {
	if (s.CoverageKind != checkpointKind && (s.CoverageKind != selectionComplete || c.reconcile == nil)) || s.Coverage != &c.coverage {
		return errors.New("unmarked seed checkpoint")
	}
	if c.autoSlice() {
		if err := c.crashes.replaceBytes("directories", c.reconcile.volumes); err != nil {
			return err
		}
	}
	if ended.Before(c.coverage.CaptureStartedAt) {
		ended = c.coverage.CaptureStartedAt
	}
	_, tail, err := manifestEnvelope(*s)
	if err != nil {
		return err
	}
	// A takeover can produce the same files under the same snapshot ID.
	// Only a retry of this job may reuse its end time and saved counts.
	inputs := fmt.Sprintf("%x:%x:%s", prefixDigest, sha256.Sum256(tail), jobID)
	const name = "publish-time.json"
	dir := c.state
	unlock, err := lockSeedFile(dir, "series.lock")
	if err != nil {
		return err
	}
	defer unlock()
	var prior seedPublishTime
	err = readSeedRecord(dir, name, func(data []byte) error { return json.Unmarshal(data, &prior) })
	if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, errDamagedRecord) {
		return err
	}
	if err == nil && prior.Inputs == inputs && !prior.Ended.Before(c.coverage.CaptureStartedAt) {
		c.coverage.CaptureEndedAt = prior.Ended
		return nil
	}
	const tmp = name + ".tmp"
	if stale, err := stateFileExists(dir, tmp); err != nil {
		return err
	} else if stale {
		if err := dir.Remove(tmp); err != nil {
			return err
		}
	}
	record := seedPublishTime{FilesCoveredOnly: &c.filesCoveredOnly, Inputs: inputs, Ended: ended, SnapshotID: s.ID, Outcomes: c.outcomes,
		Inventoried: c.inventoried, InventoryBytes: c.inventoryBytes, Unknown: c.unknownCount, Outstanding: c.outstandingCount}
	if c.reconcile != nil {
		record.Remaining = c.reconcile.remaining
		record.ErrorCount = c.reconcile.scanErrors + int(c.outstandingCount)
		if s.CoverageKind == selectionComplete {
			record.Kept = c.reconcile.keptWarnings()
		}
		record.Partial = len(record.Kept) > 0 || classifyCompletionStatus(c.reconcile.protected, c.inventoryBytes, record.ErrorCount, c.reconcile.entries+c.reconcile.scanErrors) == jobStatusPartial
	}
	if c.dispatch != nil {
		record.StopReason = c.dispatch.reason
	}
	if err := writeSeedRecord(dir, tmp, name, record, true); err != nil {
		return err
	}
	c.coverage.CaptureEndedAt = ended
	return nil
}

// Read the bounded skip sample while the layout lock and its pinned
// directory are held. Only paths belong in the attested manifest.
func (c *seedCheckpoint) unknown(dir *os.Root) (err error) {
	f, err := securefs.OpenRegularInRoot(dir, "skipped", false)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	d := json.NewDecoder(f)
	for len(c.coverage.UnknownSubtrees) < coverageSampleLimit {
		var item struct{ Path string }
		if err := d.Decode(&item); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			return err
		}
		live := c.liveDirectory(item.Path)
		if live == "" {
			// The list is final, so an error here would come back in every
			// later run. Name the selected folder that holds the entry.
			label, _, _ := strings.Cut(item.Path, "/")
			live = c.liveRoots[label]
		}
		if live == "" {
			return fmt.Errorf("invalid skipped inventory path %q", item.Path)
		}
		c.coverage.UnknownSubtrees = append(c.coverage.UnknownSubtrees, live)
	}
	return nil
}

// A mismatched local record cannot vouch for a checkpoint's base balance.
// Fail before retiring the journal instead of returning an ordinary success.
func (r *SeedResult) adopt(state *seedState, s *Snapshot, count int) error {
	reconcile := r.Block.SliceKind == "reconcile"
	validKind := s.CoverageKind == checkpointKind || reconcile && s.CoverageKind == selectionComplete
	if state == nil || s.Coverage == nil || !validKind || reconcile != (s.Coverage.CutoffAt != nil) ||
		s.Coverage.Ordinal != r.Block.Ordinal ||
		!sameSeedSeries(s.Coverage.SeriesID, r.Block.SeriesID) {
		return errors.New("seed checkpoint does not match dispatch")
	}
	// A damaged record ends this job only. The next one makes the slice again.
	var record seedPublishTime
	if err := readSeedRecord(state.config, "publish-time.json", func(data []byte) error { return json.Unmarshal(data, &record) }); errors.Is(err, errDamagedRecord) {
		return errors.New("missing seed checkpoint counts")
	} else if err != nil {
		return err
	}
	if record.SnapshotID != s.ID || !record.Ended.Equal(s.Coverage.CaptureEndedAt) || record.StopReason == "" {
		return errors.New("missing seed checkpoint counts")
	}
	r.BytesRemaining, r.adoptErrors, r.adoptPartial = record.Remaining, record.ErrorCount, record.Partial
	r.adoptKept = record.Kept
	r.StopReason = record.StopReason
	r.FilesInventoried, r.BytesInventoried = record.Inventoried, record.InventoryBytes
	r.UnknownSubtrees, r.OutstandingFiles = record.Unknown, record.Outstanding
	r.FilesCoveredOnly = record.FilesCoveredOnly
	r.published(s, count, record.Outcomes)
	return nil
}

func sameSeedSeries(a, b *string) bool { return a == b || a != nil && b != nil && *a == *b }

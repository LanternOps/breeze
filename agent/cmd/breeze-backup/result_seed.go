package main

import (
	"errors"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// A null series is an explicit echo. Zero counts and false inventory
// completion are required at publication, but absent before publication.
type sliceSummary struct {
	*backup.BackupJob
	SeriesID   *string `json:"seedSeriesId"`
	Ordinal    int     `json:"seedOrdinal"`
	BaseEpoch  int     `json:"seedBaseEpoch"`
	StopReason string  `json:"seedStopReason,omitempty"`
	Fit        bool    `json:"seedFit,omitempty"`
	*inventorySummary
	*checkpointSummary
}

func (sliceSummary) CarryResultOnFailure() bool { return true }

type inventorySummary struct {
	FilesInventoried int64 `json:"seedFilesInventoried"`
	BytesInventoried int64 `json:"seedBytesInventoried"`
	UnknownSubtrees  int64 `json:"seedUnknownSubtrees"`
	OutstandingFiles int64 `json:"seedOutstandingFiles"`
}

type checkpointSummary struct {
	CutoffAt               *time.Time `json:"seedCutoffAt,omitempty"`
	BytesRemaining         *int64     `json:"seedBytesRemaining,omitempty"`
	CoverageKind           string     `json:"seedCoverageKind"`
	CaptureStartedAt       time.Time  `json:"seedCaptureStartedAt"`
	CaptureEndedAt         time.Time  `json:"seedCaptureEndedAt"`
	FilesCoveredOnly       *int64     `json:"seedFilesCoveredOnly,omitempty"`
	FilesCovered           int64      `json:"seedFilesCovered"`
	BytesCovered           int64      `json:"seedBytesCovered"`
	BytesCoveredCumulative bool       `json:"seedBytesCoveredCumulative"`
	FilesCarried           int64      `json:"seedFilesCarried"`
	FilesReplaced          int64      `json:"seedFilesReplaced"`
	FilesDroppedByFilter   int64      `json:"seedFilesDroppedByFilter"`
	FilesDroppedDeleted    int64      `json:"seedFilesDroppedDeleted"`
	InventoryComplete      bool       `json:"seedInventoryComplete"`
	LiveRoots              int64      `json:"seedLiveRoots"`
}

func marshalSliceSummary(job *backup.BackupJob, err error) backupipc.BackupCommandResult {
	if job == nil || job.SeedResult == nil {
		return marshalRunSummary(job, err)
	}
	r := job.SeedResult
	// Success without coverage is rejected as seed_result_missing. Preserve
	// the ordinary skipped status and give the retry a visible cause.
	if err == nil && (!r.Block.AutoSlice || job.SeedDecline == nil) && job.Status == "skipped" && job.Snapshot == nil && r.Block.SliceKind == "reconcile" {
		err = errors.New("empty selection after reconcile filters; no snapshot published")
	}
	s := sliceSummary{
		BackupJob: withoutSecurityDescriptorTable(job),
		SeriesID:  r.Block.SeriesID, Ordinal: r.Block.Ordinal,
		BaseEpoch: r.Block.BaseEpoch, StopReason: r.StopReason,
	}
	// A fitting run carries only its dispatch echoes alongside the ordinary
	// result. In particular, do not send the transient inventory counters.
	if r.Fit && err == nil && job.Snapshot != nil && job.Snapshot.CoverageKind == "" && r.Coverage == nil {
		s.Fit, s.StopReason = true, ""
		return marshalResult(s, nil)
	}
	if r.Coverage != nil || r.FilesInventoried != 0 || r.BytesInventoried != 0 || r.UnknownSubtrees != 0 || r.OutstandingFiles != 0 {
		s.inventorySummary = &inventorySummary{
			FilesInventoried: r.FilesInventoried, BytesInventoried: r.BytesInventoried,
			UnknownSubtrees: r.UnknownSubtrees, OutstandingFiles: r.OutstandingFiles,
		}
	}
	if err != nil {
		switch {
		case errors.Is(err, extsort.ErrDiskFull), strings.HasPrefix(err.Error(), "disk_full:"):
			s.StopReason = "disk_full"
		case strings.HasPrefix(err.Error(), "base_unavailable:"):
			s.StopReason = "base_unavailable"
		case errors.Is(err, providers.ErrSeedCallsLimit):
			s.StopReason = "calls"
		case errors.Is(err, providers.ErrSeedObjectsLimit):
			s.StopReason = "objects"
		case job.Status == "stopped" && s.StopReason == "":
			s.StopReason = "stop_requested"
		}
	}
	if job.Snapshot != nil && (job.Snapshot.CoverageKind != "" || r.Coverage != nil) {
		kind := job.Snapshot.CoverageKind
		reconcile := r.Block.SliceKind == "reconcile"
		if r.Coverage == nil || (reconcile && r.Coverage.CutoffAt == nil) ||
			(kind != "seed_checkpoint" && (!reconcile || kind != "selection_complete")) {
			s.BackupJob = nil
			return marshalResult(s, errors.New("invalid seed checkpoint coverage"))
		}
		if kind == "seed_checkpoint" {
			// Seed-aware persistence derives checkpointed from the coverage kind.
			// Older servers only recognize partial as an incomplete success.
			wireJob := *s.BackupJob
			wireJob.Status = "partial"
			s.BackupJob = &wireJob
		}
		s.checkpointSummary = &checkpointSummary{
			CoverageKind:     kind,
			CaptureStartedAt: r.Coverage.CaptureStartedAt, CaptureEndedAt: r.Coverage.CaptureEndedAt,
			FilesCovered: r.FilesCovered, FilesCoveredOnly: r.FilesCoveredOnly, BytesCovered: r.BytesCovered, BytesCoveredCumulative: true,
			FilesCarried: r.Outcomes.Carried, FilesReplaced: r.Outcomes.Replaced,
			FilesDroppedByFilter: r.Outcomes.DroppedByFilter, FilesDroppedDeleted: r.Outcomes.DroppedDeleted,
			InventoryComplete: r.Coverage.InventoryComplete, LiveRoots: r.LiveRoots,
		}
		if reconcile {
			s.CutoffAt, s.BytesRemaining = r.Coverage.CutoffAt, &r.BytesRemaining
		}
	}
	return marshalResult(s, err)
}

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
	CoverageKind         string    `json:"seedCoverageKind"`
	CaptureStartedAt     time.Time `json:"seedCaptureStartedAt"`
	CaptureEndedAt       time.Time `json:"seedCaptureEndedAt"`
	FilesCovered         int64     `json:"seedFilesCovered"`
	BytesCovered         int64     `json:"seedBytesCovered"`
	FilesCarried         int64     `json:"seedFilesCarried"`
	FilesReplaced        int64     `json:"seedFilesReplaced"`
	FilesDroppedByFilter int64     `json:"seedFilesDroppedByFilter"`
	FilesDroppedDeleted  int64     `json:"seedFilesDroppedDeleted"`
	InventoryComplete    bool      `json:"seedInventoryComplete"`
	LiveRoots            int64     `json:"seedLiveRoots"`
}

func marshalSliceSummary(job *backup.BackupJob, err error) backupipc.BackupCommandResult {
	if job == nil || job.SeedResult == nil {
		return marshalRunSummary(job, err)
	}
	r := job.SeedResult
	s := sliceSummary{
		BackupJob: withoutSecurityDescriptorTable(job),
		SeriesID:  r.Block.SeriesID, Ordinal: r.Block.Ordinal,
		BaseEpoch: r.Block.BaseEpoch, StopReason: r.StopReason,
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
		if job.Snapshot.CoverageKind != "seed_checkpoint" || r.Coverage == nil {
			s.BackupJob = nil
			return marshalResult(s, errors.New("invalid seed checkpoint coverage"))
		}
		// Seed-aware persistence derives checkpointed from the coverage kind.
		// Older servers only recognize partial as an incomplete success.
		wireJob := *s.BackupJob
		wireJob.Status = "partial"
		s.BackupJob = &wireJob
		s.checkpointSummary = &checkpointSummary{
			CoverageKind:     "seed_checkpoint",
			CaptureStartedAt: r.Coverage.CaptureStartedAt, CaptureEndedAt: r.Coverage.CaptureEndedAt,
			FilesCovered: r.FilesCovered, BytesCovered: r.BytesCovered,
			FilesCarried: r.Outcomes.Carried, FilesReplaced: r.Outcomes.Replaced,
			FilesDroppedByFilter: r.Outcomes.DroppedByFilter, FilesDroppedDeleted: r.Outcomes.DroppedDeleted,
			InventoryComplete: r.Coverage.InventoryComplete, LiveRoots: r.LiveRoots,
		}
	}
	return marshalResult(s, err)
}
